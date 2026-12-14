
"use strict";

// ==================================================
// THE PLANT PARK
// SHARED PAYMENT FULFILLMENT SERVICE
// ==================================================

const {
    PaymentError,
    validateCustomerId,
    validateOrderId,
    isValidRazorpayPaymentId
} = require("../utils/paymentValidation");

const {
    isPlainObject,
    isValidBigIntId
} = require("../utils/inputValidation");

const {
    fulfillOrder
} = require("../utils/orderFulfillment");

const {
    validateFinancialFence
} = require("../utils/paymentFinancialFence");


// ==================================================
// 1. UNIFIED FULFILLMENT OUTCOMES
// ==================================================

const {
    PAYMENT_OUTCOMES: FULFILLMENT_OUTCOMES,
    getPaymentOutcomeFlags,
    assertPaymentOutcomeConsistency,
    normalizePaymentOutcomeReason
} = require("../utils/paymentOutcomes");


const PROVIDER_STATUSES = Object.freeze([

    "created",
    "authorized",
    "captured",
    "failed",
    "refunded"

]);


const PROCESSING_STATUSES = Object.freeze([

    "observed",
    "completed",
    "review_required",
    "refund_pending",
    "refunded"

]);


// ==================================================
// 2. VALIDATE TRUSTED PAYMENT EVIDENCE
// ==================================================

function validatePaymentEvidence(evidence) {

    if (

        !isPlainObject(evidence) ||

        !isValidBigIntId(
            evidence.attemptId
        ) ||

        !isValidBigIntId(
            evidence.transactionId
        ) ||

        !isValidRazorpayPaymentId(
            evidence.providerPaymentId
        ) ||

        !PROVIDER_STATUSES.includes(
            evidence.providerStatus
        ) ||

        !PROCESSING_STATUSES.includes(
            evidence.processingStatus
        ) ||

        typeof evidence.fulfillmentCandidate !==
            "boolean" ||

        typeof evidence.reviewRequired !==
            "boolean" ||

        typeof evidence.alreadyCompleted !==
            "boolean"

    ) {

        throw new PaymentError(

            "INVALID_FULFILLMENT_EVIDENCE",

            "Invalid internal payment evidence.",

            500

        );

    }


    const orderId =
        validateOrderId(evidence.orderId);


    return Object.freeze({

        orderId,

        attemptId:
            evidence.attemptId,

        transactionId:
            evidence.transactionId,

        providerPaymentId:
            evidence.providerPaymentId,

        providerStatus:
            evidence.providerStatus,

        processingStatus:
            evidence.processingStatus,

        fulfillmentCandidate:
            evidence.fulfillmentCandidate,

        reviewRequired:
            evidence.reviewRequired,

        alreadyCompleted:
            evidence.alreadyCompleted,

        reason:
            typeof evidence.reason === "string" &&

            /^[A-Z][A-Z0-9_]{0,99}$/.test(
                evidence.reason
            )

                ? evidence.reason

                : null

    });

}


// ==================================================
// 3. BUILD UNIFIED PAYMENT RESULT
// ==================================================

function buildResult(
    evidence,
    outcome,
    details = {}
) {

    const flags = getPaymentOutcomeFlags(outcome);

    const result = Object.freeze({

        outcome,

        orderId: evidence.orderId,

        attemptId: evidence.attemptId,

        transactionId: evidence.transactionId,

        providerPaymentId:
            evidence.providerPaymentId,

        providerStatus:
            evidence.providerStatus,

        processingStatus:
            details.processingStatus ??
            evidence.processingStatus,

        fulfilled: flags.fulfilled,

        replayed: flags.replayed,

        reviewRequired: flags.reviewRequired,

        reason: normalizePaymentOutcomeReason(
            details.reason,
            evidence.reason
        ),

        order: details.order ?? null

    });

    return assertPaymentOutcomeConsistency(result);

}


// ==================================================
// 4. CREATE SHARED FULFILLMENT SERVICE
// ==================================================

function createPaymentFulfillmentService({

    pool,

    fulfillmentService = fulfillOrder

} = {}) {

    if (

        !pool ||

        typeof pool.connect !== "function" ||

        typeof fulfillmentService !== "function"

    ) {

        throw new PaymentError(

            "INVALID_FULFILLMENT_CONFIGURATION",

            "Payment fulfillment is unavailable.",

            500

        );

    }


    // ==============================================
    // 5. RESOLVE VERIFIED PAYMENT
    // ==============================================
    //
    // Customer calls:
    // resolvePayment(customerId, evidence)
    //
    // Webhook and recovery calls:
    // resolvePayment(customerId, evidence, fence)
    //
    // Never pass public request bodies directly.
    // ==============================================

    async function resolvePayment(

        customerId,

        paymentEvidence,

        financialFence = undefined

    ) {


        // ------------------------------------------
        // A. VALIDATE CUSTOMER AND PAYMENT EVIDENCE
        // ------------------------------------------

        customerId =
            validateCustomerId(customerId);


        const evidence =
            validatePaymentEvidence(
                paymentEvidence
            );


        // ------------------------------------------
        // B. VALIDATE OPTIONAL FINANCIAL FENCE
        // ------------------------------------------
        //
        // Undefined means an unfenced customer-originated
        // verification.
        //
        // Null or malformed references are rejected.
        // ------------------------------------------

        const fence =
            validateFinancialFence(financialFence);


        // ------------------------------------------
        // C. PRESERVE FINANCIAL REVIEW DECISIONS
        // ------------------------------------------

        if (evidence.reviewRequired) {

            return buildResult(

                evidence,

                FULFILLMENT_OUTCOMES.REVIEW_REQUIRED,

                {

                    reason:
                        evidence.reason ||
                        "PAYMENT_REQUIRES_REVIEW"

                }

            );

        }


        // ------------------------------------------
        // D. REJECT CONTRADICTORY EVIDENCE
        // ------------------------------------------

        if (

            evidence.fulfillmentCandidate &&

            evidence.alreadyCompleted

        ) {

            throw new PaymentError(

                "CONFLICTING_FULFILLMENT_EVIDENCE",

                "Payment requires reconciliation.",

                409

            );

        }


        // ------------------------------------------
        // E. PROTECT REFUND AND REVIEW STATES
        // ------------------------------------------

        if (

            evidence.providerStatus === "refunded" ||

            [

                "review_required",

                "refund_pending",

                "refunded"

            ].includes(evidence.processingStatus)

        ) {

            return buildResult(

                evidence,

                FULFILLMENT_OUTCOMES.REVIEW_REQUIRED,

                {

                    reason:
                        evidence.reason ||
                        "PAYMENT_STATE_REQUIRES_REVIEW"

                }

            );

        }


        // ------------------------------------------
        // F. HANDLE NON-FULFILLABLE PAYMENT
        // ------------------------------------------

        if (

            !evidence.fulfillmentCandidate &&

            !evidence.alreadyCompleted

        ) {

            // Captured or completed financial
            // evidence must not silently become
            // an ordinary pending payment.

            if (

                evidence.providerStatus === "captured" ||

                evidence.processingStatus === "completed"

            ) {

                return buildResult(

                    evidence,

                    FULFILLMENT_OUTCOMES.REVIEW_REQUIRED,

                    {

                        reason:
                            evidence.reason ||
                            "CAPTURED_PAYMENT_NOT_FULFILLABLE"

                    }

                );

            }


            return buildResult(

                evidence,

                FULFILLMENT_OUTCOMES.PAYMENT_PENDING,

                {

                    reason:
                        evidence.reason ||
                        "PAYMENT_NOT_CAPTURED"

                }

            );

        }


        // ------------------------------------------
        // G. REQUIRE VALID CAPTURED EVIDENCE
        // ------------------------------------------

        if (

            evidence.providerStatus !== "captured" ||

            (

                evidence.alreadyCompleted &&

                evidence.processingStatus !==
                    "completed"

            ) ||

            (

                evidence.fulfillmentCandidate &&

                evidence.processingStatus !==
                    "observed"

            )

        ) {

            return buildResult(

                evidence,

                FULFILLMENT_OUTCOMES.REVIEW_REQUIRED,

                {

                    reason:
                        "INVALID_FULFILLMENT_STATE"

                }

            );

        }


        // ------------------------------------------
        // H. BUILD TRUSTED INTERNAL REFERENCE
        // ------------------------------------------

        const reference = Object.freeze({

            orderId:
                evidence.orderId,

            attemptId:
                evidence.attemptId,

            transactionId:
                evidence.transactionId,

            providerPaymentId:
                evidence.providerPaymentId

        });


        // ------------------------------------------
        // I. EXECUTE ATOMIC ORDER FULFILLMENT
        // ------------------------------------------
        //
        // Customer operations preserve the
        // existing three-argument interface.
        //
        // Webhook operations forward the validated
        // fence to the actual financial transaction.
        //
        // The fulfillment engine locks and verifies
        // the event inside its database transaction.
        // ------------------------------------------

        const result =

            fence === undefined

                ? await fulfillmentService(

                    pool,

                    customerId,

                    reference

                )

                : await fulfillmentService(

                    pool,

                    customerId,

                    reference,

                    fence

                );


        // ------------------------------------------
        // J. VALIDATE FULFILLMENT RESPONSE
        // ------------------------------------------

        if (

            !isPlainObject(result) ||

            result.fulfilled !== true ||

            typeof result.replayed !== "boolean" ||

            !isPlainObject(result.order) ||

            Number(result.order.id) !==
                evidence.orderId

        ) {

            throw new PaymentError(

                "INVALID_FULFILLMENT_RESULT",

                "Payment requires reconciliation.",

                500

            );

        }


        // Previously completed payments must
        // resolve through the replay path.

        if (

            evidence.alreadyCompleted &&

            result.replayed !== true

        ) {

            throw new PaymentError(

                "FULFILLMENT_STATE_CONFLICT",

                "Existing fulfillment requires reconciliation.",

                409

            );

        }


        // ------------------------------------------
        // K. RETURN VERIFIED FULFILLMENT REPLAY
        // ------------------------------------------

        if (result.replayed) {

            return buildResult(

                evidence,

                FULFILLMENT_OUTCOMES.ALREADY_FULFILLED,

                {

                    fulfilled: true,

                    replayed: true,

                    processingStatus:
                        "completed",

                    reason:
                        "ALREADY_FULFILLED",

                    order:
                        result.order

                }

            );

        }


        // ------------------------------------------
        // L. RETURN NEWLY FULFILLED ORDER
        // ------------------------------------------

        return buildResult(

            evidence,

            FULFILLMENT_OUTCOMES.FULFILLED,

            {

                fulfilled: true,

                replayed: false,

                processingStatus:
                    "completed",

                reason:
                    "ORDER_FULFILLED",

                order:
                    result.order

            }

        );

    }


    // ==============================================
    // 6. PUBLIC SERVICE INTERFACE
    // ==============================================

    return Object.freeze({

        resolvePayment

    });

}


// ==================================================
// 7. LAZY RUNTIME INITIALIZATION
// ==================================================

let paymentFulfillmentServiceInstance = null;


function getPaymentFulfillmentService() {

    if (

        paymentFulfillmentServiceInstance !== null

    ) {

        return paymentFulfillmentServiceInstance;

    }


    const pool =
        require("../config/db");


    paymentFulfillmentServiceInstance =

        createPaymentFulfillmentService({

            pool

        });


    return paymentFulfillmentServiceInstance;

}


// ==================================================
// 8. PUBLIC EXPORTS
// ==================================================

module.exports = Object.freeze({

    FULFILLMENT_OUTCOMES,

    validatePaymentEvidence,

    createPaymentFulfillmentService,

    getPaymentFulfillmentService

});
