
"use strict";

// ==================================================
// THE PLANT PARK
// DURABLE PAYMENT WEBHOOK PROCESSOR
// ==================================================

const {
    PaymentError,
    PAYMENT_CURRENCY,
    validateCustomerId,
    validateOrderId,
    isValidRazorpayOrderId,
    isValidRazorpayPaymentId
} = require("../utils/paymentValidation");

const {
    validateAttemptId
} = require("../utils/paymentAttempts");

const {
    runTransaction,
    lockOrder
} = require("../utils/orderLifecycle");

const {
    findVerificationAttempt,
    assertVerificationAttempt
} = require("../utils/paymentVerificationContext");

const {
    createRazorpayPaymentAdapter
} = require("../utils/razorpayPaymentAdapter");

const {
    recordPaymentObservation
} = require("../utils/paymentTransactions");

const {
    fulfillOrder
} = require("../utils/orderFulfillment");

const {
    getPaymentWebhookQueue
} = require("../utils/paymentWebhookQueue");


// ==================================================
// 1. SUPPORTED PROCESSING EVENTS
// ==================================================

const PROCESSABLE_EVENTS = Object.freeze([

    "payment.captured",

    "payment.authorized",

    "payment.failed",

    "order.paid"

]);


// ==================================================
// 2. VALIDATE PROCESSOR DEPENDENCIES
// ==================================================

function validateDependencies(
    pool,
    queue,
    adapter
) {

    if (
        !pool ||
        typeof pool.connect !== "function" ||

        !queue ||
        typeof queue.renewClaim !== "function" ||

        !adapter ||
        typeof adapter.fetchPayment !== "function"
    ) {

        throw new PaymentError(

            "INVALID_WEBHOOK_PROCESSOR_CONFIG",

            "Webhook processor is unavailable.",

            500

        );

    }

}


// ==================================================
// 3. VALIDATE CLAIM REFERENCE
// ==================================================

function validateClaimReference(claim) {

    if (
        !claim ||
        typeof claim !== "object" ||

        typeof claim.eventId !== "string" ||

        !/^[1-9][0-9]{0,18}$/.test(
            claim.eventId
        ) ||

        BigInt(claim.eventId) >
            9223372036854775807n ||

        typeof claim.claimToken !== "string" ||

        !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(
            claim.claimToken
        )
    ) {

        throw new PaymentError(

            "INVALID_WEBHOOK_PROCESSING_CLAIM",

            "Invalid webhook processing claim.",

            400

        );

    }

    return Object.freeze({

        eventId: claim.eventId,

        claimToken: claim.claimToken

    });

}


// ==================================================
// 4. LOAD TRUSTED WEBHOOK PAYMENT CONTEXT
// ==================================================

async function loadWebhookContext(
    pool,
    claim
) {

    return runTransaction(

        pool,

        async client => {

            // Read the authenticated event from
            // PostgreSQL, not caller-supplied IDs.

            const eventResult = await client.query(`

                SELECT
                    id::text AS id,
                    event_type,
                    provider_order_id,
                    provider_payment_id,
                    provider_refund_id

                FROM public.payment_webhook_events

                WHERE id = $1::bigint

                  AND claim_token = $2::uuid

                  AND processing_status = 'processing'

                  AND recovery_ready = TRUE

                  AND lease_expires_at >
                      clock_timestamp()

            `, [

                claim.eventId,

                claim.claimToken

            ]);


            if (eventResult.rows.length !== 1) {

                throw new PaymentError(

                    "WEBHOOK_CLAIM_LOST",

                    "Webhook claim is no longer active.",

                    409

                );

            }


            const event = eventResult.rows[0];


            // Only payment events are processed
            // automatically at this stage.

            if (
                !PROCESSABLE_EVENTS.includes(
                    event.event_type
                ) ||

                event.provider_refund_id !== null ||

                !isValidRazorpayOrderId(
                    event.provider_order_id
                ) ||

                !isValidRazorpayPaymentId(
                    event.provider_payment_id
                )
            ) {

                throw new PaymentError(

                    "WEBHOOK_IDENTITY_REQUIRES_REVIEW",

                    "Webhook identity requires review.",

                    409

                );

            }


            // Resolve ownership using persisted
            // payment attempt and order records.

            const mapping = await client.query(`

                SELECT

                    pa.id::text AS attempt_id,

                    pa.order_id,

                    o.user_id AS customer_id

                FROM public.payment_attempts pa

                INNER JOIN public.orders o

                    ON o.id = pa.order_id

                WHERE pa.razorpay_order_id = $1

            `, [

                event.provider_order_id

            ]);


            if (mapping.rows.length === 0) {

                throw new PaymentError(

                    "WEBHOOK_PAYMENT_ATTEMPT_NOT_FOUND",

                    "Payment attempt is not yet linked.",

                    503

                );

            }


            if (mapping.rows.length !== 1) {

                throw new PaymentError(

                    "WEBHOOK_PAYMENT_MAPPING_CONFLICT",

                    "Payment mapping requires review.",

                    409

                );

            }


            const reference = mapping.rows[0];


            const customerId = validateCustomerId(
                reference.customer_id
            );

            const orderId = validateOrderId(
                reference.order_id
            );

            const attemptId = validateAttemptId(
                reference.attempt_id
            );


            // Maintain existing lock ordering:
            // order first, payment attempt second.

            const order = await lockOrder(

                client,

                customerId,

                orderId

            );


            const attempt =
                await findVerificationAttempt(

                    client,

                    orderId,

                    event.provider_order_id

                );


            if (
                String(attempt.id) !==
                String(attemptId)
            ) {

                throw new PaymentError(

                    "WEBHOOK_ATTEMPT_ID_CONFLICT",

                    "Payment attempt requires review.",

                    409

                );

            }


            const expectedAmountPaise =
                assertVerificationAttempt(

                    order,

                    attempt

                );


            // This is a trusted internal context.
            // Never expose it through a public API.

            return Object.freeze({

                eventType:
                    event.event_type,

                customerId,

                orderId,

                attemptId:
                    attempt.id,

                providerOrderId:
                    attempt.razorpay_order_id,

                providerPaymentId:
                    event.provider_payment_id,

                expectedAmountPaise,

                currency:
                    PAYMENT_CURRENCY

            });

        }

    );

}


// ==================================================
// 5. BUILD INTERNAL PROCESSING RESULT
// ==================================================

function buildResult(
    claim,
    outcome,
    reason = null,
    details = {}
) {

    return Object.freeze({

        eventId:
            claim.eventId,

        claimToken:
            claim.claimToken,

        outcome,

        reason,

        ...details

    });

}


// ==================================================
// 6. CLASSIFY PROCESSING ERRORS
// ==================================================

function classifyProcessingError(error) {

    if (error?.code === "WEBHOOK_CLAIM_LOST") {

        return {
            outcome: "claim_lost",
            reason: "WEBHOOK_CLAIM_LOST"
        };

    }


    // Known identity conflicts require review.

    const reviewCodes = [

        "WEBHOOK_IDENTITY_REQUIRES_REVIEW",

        "WEBHOOK_PAYMENT_MAPPING_CONFLICT",

        "WEBHOOK_ATTEMPT_ID_CONFLICT",

        "PAYMENT_IDENTITY_MISMATCH",

        "PAYMENT_TRANSACTION_CONFLICT",

        "PAYMENT_CONTEXT_CHANGED",

        "PAYMENT_ATTEMPT_ORDER_MISMATCH",

        "INVALID_STORED_PROVIDER_ORDER",

        "INVALID_VERIFICATION_ATTEMPT_STATE",

        "PAYMENT_BINDING_MISMATCH",

        "COMPETING_PAYMENT",

        "FULFILLMENT_STATE_CONFLICT",

        "FULFILLMENT_REFUND_REVIEW_REQUIRED",

        "PAYMENT_NOT_FULFILLABLE",

        "RESERVATION_EXPIRED"

    ];


    if (reviewCodes.includes(error?.code)) {

        return {

            outcome: "review_required",

            reason: error.code

        };

    }


    // Unknown or temporary failures must not
    // silently discard a financial event.

    return {

        outcome: "retry_required",

        reason:

            error?.code ===
                "WEBHOOK_PAYMENT_ATTEMPT_NOT_FOUND"

                ? "WEBHOOK_PAYMENT_ATTEMPT_NOT_FOUND"

                : "WEBHOOK_PROCESSING_RETRY"

    };

}


// ==================================================
// 7. CREATE WEBHOOK PROCESSOR
// ==================================================

function createPaymentWebhookProcessor({

    pool,

    queue,

    adapter

} = {}) {

    validateDependencies(

        pool,

        queue,

        adapter

    );


    // ==============================================
    // 8. RENEW AND VERIFY PROCESSING CLAIM
    // ==============================================

    async function requireActiveClaim(claim) {

        const renewed = await queue.renewClaim(

            claim.eventId,

            claim.claimToken

        );


        if (!renewed) {

            throw new PaymentError(

                "WEBHOOK_CLAIM_LOST",

                "Webhook claim is no longer active.",

                409

            );

        }

    }


    // ==============================================
    // 9. PROCESS ONE AUTHENTICATED WEBHOOK
    // ==============================================

    async function processEvent(input) {

        const claim =
            validateClaimReference(input);


        try {

            // A. Verify current claim ownership.

            await requireActiveClaim(claim);


            // B. Load trusted database context.

            const context =
                await loadWebhookContext(

                    pool,

                    claim

                );


            // C. Fetch authoritative Razorpay evidence.
            // No database transaction is held here.

            const observation =
                await adapter.fetchPayment(

                    context.providerPaymentId,

                    context.providerOrderId

                );


            // D. Recheck ownership after network I/O.

            await requireActiveClaim(claim);


            // E. Record financial evidence using
            // the existing transaction ledger.

            const recorded =
                await recordPaymentObservation(

                    pool,

                    context,

                    observation

                );


            // F. Preserve financial review decisions.

            if (recorded.reviewRequired === true) {

                return buildResult(

                    claim,

                    "review_required",

                    recorded.reason,

                    {

                        orderId:
                            recorded.orderId,

                        attemptId:
                            recorded.attemptId,

                        transactionId:
                            recorded.transactionId

                    }

                );

            }


            // G. Verify an already completed payment
            // through the existing fulfillment service.

            if (recorded.alreadyCompleted === true) {

                await requireActiveClaim(claim);

                const fulfillment =
                    await fulfillOrder(

                        pool,

                        context.customerId,

                        {

                            orderId:
                                recorded.orderId,

                            attemptId:
                                recorded.attemptId,

                            transactionId:
                                recorded.transactionId,

                            providerPaymentId:
                                recorded.providerPaymentId

                        }

                    );


                if (
                    fulfillment.fulfilled !== true ||
                    fulfillment.replayed !== true
                ) {

                    throw new PaymentError(

                        "FULFILLMENT_STATE_CONFLICT",

                        "Fulfillment requires review.",

                        409

                    );

                }


                return buildResult(

                    claim,

                    "processed",

                    "ALREADY_FULFILLED",

                    {

                        orderId:
                            recorded.orderId,

                        fulfilled: true,

                        replayed: true

                    }

                );

            }


            // H. Fulfill only eligible captured payments.

            if (
                recorded.fulfillmentCandidate === true
            ) {

                await requireActiveClaim(claim);


                const fulfillment =
                    await fulfillOrder(

                        pool,

                        context.customerId,

                        {

                            orderId:
                                recorded.orderId,

                            attemptId:
                                recorded.attemptId,

                            transactionId:
                                recorded.transactionId,

                            providerPaymentId:
                                recorded.providerPaymentId

                        }

                    );


                if (fulfillment.fulfilled !== true) {

                    throw new PaymentError(

                        "WEBHOOK_FULFILLMENT_INCOMPLETE",

                        "Fulfillment requires retry.",

                        503

                    );

                }


                return buildResult(

                    claim,

                    "processed",

                    "ORDER_FULFILLED",

                    {

                        orderId:
                            recorded.orderId,

                        fulfilled: true,

                        replayed:
                            fulfillment.replayed === true

                    }

                );

            }


            // I. A capture notification with non-captured
            // provider evidence must be retried.

            if (

                [

                    "payment.captured",

                    "order.paid"

                ].includes(context.eventType)

            ) {

                return buildResult(

                    claim,

                    "retry_required",

                    "CAPTURE_NOT_CONFIRMED",

                    {

                        orderId:
                            recorded.orderId,

                        fulfilled: false

                    }

                );

            }


            // J. Authorized or failed observations
            // do not independently fulfill an order.

            return buildResult(

                claim,

                "processed",

                "PAYMENT_OBSERVATION_RECORDED",

                {

                    orderId:
                        recorded.orderId,

                    fulfilled: false,

                    providerStatus:
                        recorded.providerStatus

                }

            );


        } catch (error) {

            const decision =
                classifyProcessingError(error);


            return buildResult(

                claim,

                decision.outcome,

                decision.reason

            );

        }

    }


    // ==============================================
    // 10. PUBLIC PROCESSOR INTERFACE
    // ==============================================

    return Object.freeze({

        processEvent

    });

}


// ==================================================
// 11. RUNTIME INITIALIZATION
// ==================================================

let webhookProcessorInstance = null;


function getPaymentWebhookProcessor() {

    if (webhookProcessorInstance !== null) {

        return webhookProcessorInstance;

    }


    const pool = require("../config/db");

    const providerClient =
        require("../config/razorpay");


    const queue =
        getPaymentWebhookQueue();


    const adapter =
        createRazorpayPaymentAdapter(

            providerClient

        );


    webhookProcessorInstance =
        createPaymentWebhookProcessor({

            pool,

            queue,

            adapter

        });


    return webhookProcessorInstance;

}


// ==================================================
// 12. PUBLIC EXPORTS
// ==================================================

module.exports = {

    PROCESSABLE_EVENTS,

    createPaymentWebhookProcessor,

    getPaymentWebhookProcessor

};
