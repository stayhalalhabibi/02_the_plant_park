
// ==================================================
// THE PLANT PARK
// Trusted Payment Recovery Context
// ==================================================
//
// Responsibilities:
//
// 1. Validate active recovery claim.
// 2. Resolve trusted customer and order identity.
// 3. Lock the exact payment attempt.
// 4. Validate stored payment amount and currency.
// 5. Inspect existing financial evidence.
// 6. Build an immutable recovery context.
//
// Does not create charges, update payment states,
// deduct inventory or fulfill orders.
// ==================================================

"use strict";

const {
    PaymentError,
    PAYMENT_CURRENCY,
    validateCustomerId,
    validateOrderId,
    isValidRazorpayOrderId,
    isValidRazorpayPaymentId
} = require("./paymentValidation");

const {
    runTransaction,
    lockOrder
} = require("./orderLifecycle");

const {
    findVerificationAttempt,
    assertVerificationAttempt
} = require("./paymentVerificationContext");

const {
    validateRecoveryClaim
} = require("./paymentRecoveryState");

const {
    lockRecoveryFence,
    assertRecoveryFenceActive
} = require("./paymentRecoveryFence");

const {
    findFulfillmentMarker,
    evaluateFinancialReplay
} = require("./paymentReplayState");


// ==================================================
// 1. RECOVERY CONTEXT OUTCOMES
// ==================================================

const CONTEXT_OUTCOMES = Object.freeze({

    DISCOVERY_REQUIRED:
        "discovery_required",

    ALREADY_FULFILLED:
        "already_fulfilled",

    REVIEW_REQUIRED:
        "review_required"

});


// ==================================================
// 2. SAFE ERROR CONSTRUCTION
// ==================================================

function reject(code, message, status = 409) {

    throw new PaymentError(
        code,
        message,
        status
    );

}


// ==================================================
// 3. VALIDATE DATABASE POOL
// ==================================================

function validateRecoveryContextPool(pool) {

    if (
        !pool ||
        typeof pool.connect !== "function"
    ) {

        reject(

            "INVALID_RECOVERY_DATABASE",

            "Payment recovery database is unavailable.",

            500

        );

    }

    return pool;

}


// ==================================================
// 4. RESOLVE TRUSTED PAYMENT ATTEMPT MAPPING
// ==================================================

async function findRecoveryMapping(
    client,
    attemptId
) {

    const result = await client.query(

        `
        SELECT

            attempt.id::text AS attempt_id,

            attempt.order_id,

            attempt.razorpay_order_id,

            orders.user_id AS customer_id

        FROM public.payment_attempts AS attempt

        INNER JOIN public.orders AS orders

            ON orders.id = attempt.order_id

        WHERE attempt.id = $1

        `,

        [attemptId]

    );


    if (result.rowCount !== 1) {

        reject(

            "RECOVERY_PAYMENT_MAPPING_CONFLICT",

            "Payment recovery mapping requires review."

        );

    }


    const row = result.rows[0];


    if (
        row.attempt_id !== attemptId
    ) {

        reject(

            "RECOVERY_ATTEMPT_ID_MISMATCH",

            "Recovery attempt identity mismatch."

        );

    }


    if (
        !isValidRazorpayOrderId(
            row.razorpay_order_id
        )
    ) {

        reject(

            "INVALID_STORED_PROVIDER_ORDER",

            "Recovery provider order is invalid."

        );

    }


    return Object.freeze({

        attemptId,

        customerId: validateCustomerId(
            row.customer_id
        ),

        orderId: validateOrderId(
            row.order_id
        ),

        providerOrderId:
            row.razorpay_order_id

    });

}


// ==================================================
// 5. LOAD EXISTING PAYMENT TRANSACTIONS
// ==================================================
//
// The caller must already hold the order and
// payment attempt locks.
//
// No provider requests are made here.
// ==================================================

async function loadRecoveryTransactions(
    client,
    attemptId
) {

    const result = await client.query(

        `
        SELECT

            id::text AS id,

            payment_attempt_id::text
                AS payment_attempt_id,

            razorpay_payment_id,

            amount_paise,

            currency,

            provider_status,

            processing_status,

            amount_refunded_paise

        FROM public.payment_transactions

        WHERE payment_attempt_id = $1

        ORDER BY id

        FOR UPDATE

        `,

        [attemptId]

    );


    return result.rows;

}


// ==================================================
// 6. IDENTIFY EXISTING FINANCIAL EVIDENCE
// ==================================================

function hasStoredFinancialEvidence(payment) {

    return (

        payment.provider_status === "captured" ||

        payment.provider_status === "refunded" ||

        payment.processing_status === "completed" ||

        payment.processing_status === "refund_pending" ||

        payment.processing_status === "refunded" ||

        (

            payment.amount_refunded_paise !== 0 &&

            payment.amount_refunded_paise !== "0"

        )

    );

}


// ==================================================
// 7. SERIALIZE STORED PAYMENT EVIDENCE
// ==================================================

function serializeStoredPayment(payment) {

    if (
        !isValidRazorpayPaymentId(
            payment.razorpay_payment_id
        )
    ) {

        reject(

            "PAYMENT_IDENTITY_MISMATCH",

            "Stored payment identity requires review."

        );

    }


    return Object.freeze({

        transactionId: String(
            payment.id
        ),

        attemptId: String(
            payment.payment_attempt_id
        ),

        providerPaymentId:
            payment.razorpay_payment_id,

        amountPaise: String(
            payment.amount_paise
        ),

        currency:
            payment.currency,

        providerStatus:
            payment.provider_status,

        processingStatus:
            payment.processing_status,

        amountRefundedPaise: String(
            payment.amount_refunded_paise
        )

    });

}


// ==================================================
// 8. BUILD TRUSTED RECOVERY CONTEXT
// ==================================================

function buildRecoveryContext({

    mapping,

    order,

    attempt,

    expectedAmountPaise,

    transactions,

    marker,

    outcome,

    reason

}) {

    return Object.freeze({

        outcome,

        reason,

        customerId:
            mapping.customerId,

        orderId:
            mapping.orderId,

        attemptId:
            mapping.attemptId,

        providerOrderId:
            mapping.providerOrderId,

        expectedAmountPaise,

        currency:
            PAYMENT_CURRENCY,

        attemptState:
            attempt.state,

        orderStatus:
            order.status,

        paymentStatus:
            order.payment_status,

        reservationStatus:
            order.reservation_status,

        reservationExpiresAt:

            order.reservation_expires_at == null

                ? null

                : new Date(
                    order.reservation_expires_at
                ).toISOString(),

        inventoryDeducted:
            order.inventory_deducted,

        hasFulfillmentMarker:
            marker !== null,

        storedPayments: Object.freeze(

            transactions.map(
                serializeStoredPayment
            )

        )

    });

}


// ==================================================
// 9. CLASSIFY EXISTING FINANCIAL STATE
// ==================================================

function classifyRecoveryContext({

    order,

    attempt,

    transactions,

    marker

}) {

    const financialPayments = transactions.filter(

        hasStoredFinancialEvidence

    );


    // Multiple financial payments must never
    // trigger automatic fulfillment.

    if (financialPayments.length > 1) {

        return {

            outcome:
                CONTEXT_OUTCOMES.REVIEW_REQUIRED,

            reason:
                "COMPETING_PAYMENT"

        };

    }


    // Preserve explicit review decisions.

    if (

        attempt.state === "review_required" ||

        transactions.some(

            payment =>

                payment.processing_status ===
                    "review_required" ||

                payment.processing_status ===
                    "refund_pending" ||

                payment.processing_status ===
                    "refunded" ||

                payment.provider_status ===
                    "refunded"

        )

    ) {

        return {

            outcome:
                CONTEXT_OUTCOMES.REVIEW_REQUIRED,

            reason:
                "RECOVERY_FINANCIAL_REVIEW_REQUIRED"

        };

    }


    const payment = financialPayments[0] ?? null;


    // Use the existing shared replay evaluator
    // whenever completed fulfillment evidence exists.

    const completionEvidence = Boolean(

        marker ||

        order.inventory_deducted === true ||

        order.payment_status === "paid" ||

        order.reservation_status === "consumed" ||

        attempt.state === "completed" ||

        payment?.processing_status === "completed"

    );


    if (completionEvidence) {

        if (!payment || !marker) {

            return {

                outcome:
                    CONTEXT_OUTCOMES.REVIEW_REQUIRED,

                reason:
                    "FULFILLMENT_STATE_CONFLICT"

            };

        }


        const replay = evaluateFinancialReplay({

            order,

            attempt,

            payment,

            marker

        });


        if (replay.alreadyCompleted) {

            return {

                outcome:
                    CONTEXT_OUTCOMES.ALREADY_FULFILLED,

                reason:
                    "ALREADY_FULFILLED"

            };

        }


        return {

            outcome:
                CONTEXT_OUTCOMES.REVIEW_REQUIRED,

            reason:
                replay.reason ??
                    "FULFILLMENT_STATE_CONFLICT"

        };

    }


    // Refund evidence blocks automatic fulfillment.

    if (

        payment &&

        (

            payment.provider_status === "refunded" ||

            (

                payment.amount_refunded_paise !== 0 &&

                payment.amount_refunded_paise !== "0"

            )

        )

    ) {

        return {

            outcome:
                CONTEXT_OUTCOMES.REVIEW_REQUIRED,

            reason:
                "PAYMENT_REFUND_REVIEW_REQUIRED"

        };

    }


    // Closed or unsupported attempts must not
    // automatically resume financial operations.

    if (

        ![

            "awaiting_payment",

            "captured"

        ].includes(attempt.state)

    ) {

        return {

            outcome:
                CONTEXT_OUTCOMES.REVIEW_REQUIRED,

            reason:
                "INVALID_RECOVERY_ATTEMPT_STATE"

        };

    }


    // Existing captured state without a corresponding
    // financial transaction is inconsistent.

    if (

        attempt.state === "captured" &&

        !payment

    ) {

        return {

            outcome:
                CONTEXT_OUTCOMES.REVIEW_REQUIRED,

            reason:
                "RECOVERY_CAPTURE_EVIDENCE_MISSING"

        };

    }


    // Provider discovery is still required even
    // when a stored captured payment exists.

    return {

        outcome:
            CONTEXT_OUTCOMES.DISCOVERY_REQUIRED,

        reason:
            "PROVIDER_VERIFICATION_REQUIRED"

    };

}


// ==================================================
// 10. PREPARE TRUSTED RECOVERY CONTEXT
// ==================================================

async function preparePaymentRecoveryContext(
    pool,
    claim
) {

    validateRecoveryContextPool(pool);


    const reference =
        validateRecoveryClaim(claim);


    return runTransaction(

        pool,

        async client => {

            // ======================================
            // A. Lock active recovery job
            // ======================================

            const fence = await lockRecoveryFence(

                client,

                reference

            );


            // ======================================
            // B. Resolve trusted database identity
            // ======================================

            const mapping = await findRecoveryMapping(

                client,

                fence.attemptId

            );


            // ======================================
            // C. Lock order
            // ======================================

            const order = await lockOrder(

                client,

                mapping.customerId,

                mapping.orderId

            );


            // ======================================
            // D. Lock exact payment attempt
            // ======================================

            const attempt =

                await findVerificationAttempt(

                    client,

                    mapping.orderId,

                    mapping.providerOrderId

                );


            if (

                String(attempt.id) !==
                    mapping.attemptId ||

                String(attempt.order_id) !==
                    String(mapping.orderId)

            ) {

                reject(

                    "RECOVERY_ATTEMPT_ID_MISMATCH",

                    "Recovery attempt identity mismatch."

                );

            }


            // ======================================
            // E. Validate stored payment binding
            // ======================================

            const expectedAmountPaise =

                assertVerificationAttempt(

                    order,

                    attempt

                );


            // ======================================
            // F. Load existing financial evidence
            // ======================================

            const transactions =

                await loadRecoveryTransactions(

                    client,

                    mapping.attemptId

                );


            const marker =

                await findFulfillmentMarker(

                    client,

                    mapping.orderId

                );


            // ======================================
            // G. Classify recovery context
            // ======================================

            const decision =

                classifyRecoveryContext({

                    order,

                    attempt,

                    transactions,

                    marker

                });


            const context = buildRecoveryContext({

                mapping,

                order,

                attempt,

                expectedAmountPaise,

                transactions,

                marker,

                outcome: decision.outcome,

                reason: decision.reason

            });


            // ======================================
            // H. Recheck recovery claim
            // ======================================

            await assertRecoveryFenceActive(

                client,

                fence

            );


            return context;

        }

    );

}


// ==================================================
// 11. BUILD PROVIDER VERIFICATION CONTEXT
// ==================================================
//
// This context must be constructed using a trusted
// recovery snapshot and verified provider payment.
//
// The payment transaction ledger must independently
// revalidate all identity and financial bindings.
// ==================================================

function buildRecoveryVerificationContext(
    context,
    providerPayment
) {

    if (

        !context ||

        context.outcome !==
            CONTEXT_OUTCOMES.DISCOVERY_REQUIRED ||

        !providerPayment ||

        !isValidRazorpayPaymentId(
            providerPayment.id
        )

    ) {

        reject(

            "INVALID_RECOVERY_VERIFICATION_CONTEXT",

            "Recovery verification context is invalid."

        );

    }


    if (

        providerPayment.order_id !==
            context.providerOrderId

    ) {

        reject(

            "PAYMENT_IDENTITY_MISMATCH",

            "Provider payment identity mismatch."

        );

    }


    if (

        providerPayment.amount !==
            context.expectedAmountPaise

    ) {

        reject(

            "PAYMENT_AMOUNT_MISMATCH",

            "Provider payment amount mismatch."

        );

    }


    if (

        providerPayment.currency !==
            context.currency

    ) {

        reject(

            "PAYMENT_CURRENCY_MISMATCH",

            "Provider payment currency mismatch."

        );

    }


    if (

        providerPayment.status !== "captured" ||

        providerPayment.captured !== true ||

        providerPayment.amount_refunded !== 0

    ) {

        reject(

            "PAYMENT_NOT_FULFILLABLE",

            "Provider payment requires review."

        );

    }


    // Do not silently replace previously recorded
    // captured payment evidence with another payment.

    const conflictingPayment =

        context.storedPayments.some(

            payment =>

                (

                    payment.providerStatus ===
                        "captured" ||

                    payment.providerStatus ===
                        "refunded" ||

                    payment.processingStatus ===
                        "completed"

                ) &&

                payment.providerPaymentId !==
                    providerPayment.id

        );


    if (conflictingPayment) {

        reject(

            "COMPETING_PAYMENT",

            "Competing payment requires review."

        );

    }


    return Object.freeze({

        customerId:
            context.customerId,

        orderId:
            context.orderId,

        attemptId:
            context.attemptId,

        providerOrderId:
            context.providerOrderId,

        providerPaymentId:
            providerPayment.id,

        expectedAmountPaise:
            context.expectedAmountPaise,

        currency:
            context.currency

    });

}


// ==================================================
// 12. MODULE EXPORTS
// ==================================================

module.exports = Object.freeze({

    CONTEXT_OUTCOMES,

    validateRecoveryContextPool,

    findRecoveryMapping,

    loadRecoveryTransactions,

    hasStoredFinancialEvidence,

    serializeStoredPayment,

    buildRecoveryContext,

    classifyRecoveryContext,

    preparePaymentRecoveryContext,

    buildRecoveryVerificationContext

});


// ==================================================
// END OF TRUSTED PAYMENT RECOVERY CONTEXT
// ==================================================
