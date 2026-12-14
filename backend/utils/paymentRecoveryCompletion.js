"use strict";

// ==================================================
// THE PLANT PARK
// Payment Recovery Completion Safeguard
// ==================================================

const {
    PaymentError
} = require("./paymentValidation");

const {
    validateRecoveryAttemptId
} = require("./paymentRecoveryState");

const {
    lockOrder
} = require("./orderLifecycle");

const {
    findRecoveryMapping,
    loadRecoveryTransactions,
    hasStoredFinancialEvidence
} = require("./paymentRecoveryContext");

const {
    findVerificationAttempt,
    assertVerificationAttempt
} = require("./paymentVerificationContext");

const {
    findFulfillmentMarker,
    evaluateFinancialReplay
} = require("./paymentReplayState");


// ==================================================
// 1. COMPLETION OUTCOMES
// ==================================================

const COMPLETION_OUTCOMES = Object.freeze({

    COMPLETED: "completed",

    NOT_COMPLETED: "not_completed",

    REVIEW_REQUIRED: "review_required"

});


// ==================================================
// 2. BUILD IMMUTABLE RESULT
// ==================================================

function buildCompletionResult({

    attemptId,

    orderId = null,

    transactionId = null,

    outcome,

    reason

}) {

    return Object.freeze({

        attemptId,

        orderId,

        transactionId,

        outcome,

        reason,

        completed:
            outcome ===
                COMPLETION_OUTCOMES.COMPLETED,

        requiresReview:
            outcome ===
                COMPLETION_OUTCOMES.REVIEW_REQUIRED

    });

}


// ==================================================
// 3. CLASSIFY COMPLETION EVIDENCE
// ==================================================

function classifyCompletionEvidence({

    attemptId,

    order,

    attempt,

    transactions,

    marker

}) {

    const details = {

        attemptId,

        orderId: order.id

    };

    const financialPayments =
        transactions.filter(
            hasStoredFinancialEvidence
        );


    // ----------------------------------------------
    // A. COMPETING FINANCIAL PAYMENTS
    // ----------------------------------------------

    if (financialPayments.length > 1) {

        return buildCompletionResult({

            ...details,

            outcome:
                COMPLETION_OUTCOMES.REVIEW_REQUIRED,

            reason:
                "COMPETING_PAYMENT"

        });

    }


    // ----------------------------------------------
    // B. PRESERVE EXISTING REVIEW DECISIONS
    // ----------------------------------------------

    if (

        attempt.state === "review_required" ||

        transactions.some(payment =>

            [
                "review_required",
                "refund_pending",
                "refunded"
            ].includes(payment.processing_status) ||

            payment.provider_status === "refunded"

        )

    ) {

        return buildCompletionResult({

            ...details,

            outcome:
                COMPLETION_OUTCOMES.REVIEW_REQUIRED,

            reason:
                "RECOVERY_FINANCIAL_REVIEW_REQUIRED"

        });

    }


    // ----------------------------------------------
    // C. IDENTIFY FINANCIAL PAYMENT
    // ----------------------------------------------

    const payment =
        financialPayments[0] ?? null;


    // ----------------------------------------------
    // D. PROTECT REFUND EVIDENCE
    // ----------------------------------------------

    if (

        payment &&

        ![0, "0"].includes(
            payment.amount_refunded_paise
        )

    ) {

        return buildCompletionResult({

            ...details,

            transactionId: String(payment.id),

            outcome:
                COMPLETION_OUTCOMES.REVIEW_REQUIRED,

            reason:
                "PAYMENT_REFUND_REVIEW_REQUIRED"

        });

    }


    // ----------------------------------------------
    // E. USE SHARED FINANCIAL REPLAY EVALUATOR
    // ----------------------------------------------

    const replay = evaluateFinancialReplay({

        order,

        attempt,

        payment,

        marker

    });


    // ----------------------------------------------
    // F. VERIFIED COMPLETED FULFILLMENT
    // ----------------------------------------------

    if (replay.alreadyCompleted === true) {

        return buildCompletionResult({

            ...details,

            transactionId: String(payment.id),

            outcome:
                COMPLETION_OUTCOMES.COMPLETED,

            reason:
                "ALREADY_FULFILLED"

        });

    }


    // ----------------------------------------------
    // G. CONFLICTING COMPLETION EVIDENCE
    // ----------------------------------------------

    if (replay.reviewRequired === true) {

        return buildCompletionResult({

            ...details,

            outcome:
                COMPLETION_OUTCOMES.REVIEW_REQUIRED,

            reason:
                replay.reason ??
                    "FULFILLMENT_STATE_CONFLICT"

        });

    }


    // ----------------------------------------------
    // H. NO COMPLETED FULFILLMENT
    // ----------------------------------------------

    return buildCompletionResult({

        ...details,

        outcome:
            COMPLETION_OUTCOMES.NOT_COMPLETED,

        reason:
            "NO_COMPLETED_FULFILLMENT"

    });

}


// ==================================================
// 4. INSPECT COMMITTED FULFILLMENT
// ==================================================
//
// INTERNAL TRANSACTION CONTRACT:
//
// The caller MUST:
//
// 1. Begin a database transaction.
// 2. Lock the exact payment recovery job.
// 3. Verify that the job is eligible for recovery.
// 4. Call this function using the same client.
// 5. Finalize the job before releasing its lock.
//
// This function does not begin or commit transactions.
// ==================================================

async function inspectRecoveryCompletionInternal(

    client,

    attemptId

) {

    if (

        !client ||

        typeof client.query !== "function"

    ) {

        throw new PaymentError(

            "INVALID_RECOVERY_DATABASE",

            "Recovery database client is invalid.",

            500

        );

    }

    const reference =
        validateRecoveryAttemptId(attemptId);


    // ----------------------------------------------
    // A. RESOLVE TRUSTED PAYMENT MAPPING
    // ----------------------------------------------

    const mapping =
        await findRecoveryMapping(

            client,

            reference

        );


    // ----------------------------------------------
    // B. LOCK CUSTOMER ORDER
    // ----------------------------------------------

    const order = await lockOrder(

        client,

        mapping.customerId,

        mapping.orderId

    );


    // ----------------------------------------------
    // C. LOCK EXACT PAYMENT ATTEMPT
    // ----------------------------------------------

    const attempt =
        await findVerificationAttempt(

            client,

            mapping.orderId,

            mapping.providerOrderId

        );

    if (

        String(attempt.id) !== reference ||

        String(attempt.order_id) !==
            String(mapping.orderId)

    ) {

        throw new PaymentError(

            "RECOVERY_ATTEMPT_ID_MISMATCH",

            "Recovery attempt identity mismatch.",

            409

        );

    }


    // ----------------------------------------------
    // D. VALIDATE STORED FINANCIAL BINDING
    // ----------------------------------------------

    assertVerificationAttempt(

        order,

        attempt

    );


    // ----------------------------------------------
    // E. LOAD EXISTING PAYMENT TRANSACTIONS
    // ----------------------------------------------

    const transactions =
        await loadRecoveryTransactions(

            client,

            reference

        );


    // ----------------------------------------------
    // F. LOAD IMMUTABLE FULFILLMENT MARKER
    // ----------------------------------------------

    const marker =
        await findFulfillmentMarker(

            client,

            mapping.orderId

        );


    // ----------------------------------------------
    // G. CLASSIFY COMMITTED FINANCIAL STATE
    // ----------------------------------------------

    return classifyCompletionEvidence({

        attemptId: reference,

        order,

        attempt,

        transactions,

        marker

    });

}


// ==================================================
// 5. MODULE EXPORTS
// ==================================================


// ==================================================
// PERMANENT COMPLETION INSPECTION ERRORS
// ==================================================

const PERMANENT_COMPLETION_ERRORS = Object.freeze([

    "RECOVERY_PAYMENT_MAPPING_CONFLICT",

    "RECOVERY_ATTEMPT_ID_MISMATCH",

    "PAYMENT_ATTEMPT_ORDER_MISMATCH",

    "INVALID_STORED_PROVIDER_ORDER",

    "INVALID_VERIFICATION_ATTEMPT_STATE"

]);


// ==================================================
// SAFE COMPLETION INSPECTION
// ==================================================

async function inspectRecoveryCompletion(

    client,

    attemptId

) {

    const reference =
        validateRecoveryAttemptId(attemptId);

    try {

        return await inspectRecoveryCompletionInternal(

            client,

            reference

        );

    } catch (error) {

        // Only recognized application-level financial
        // validation errors may become review outcomes.
        //
        // Database errors must propagate so the caller
        // can roll back the transaction.

        if (

            error instanceof PaymentError &&

            PERMANENT_COMPLETION_ERRORS.includes(
                error.code
            )

        ) {

            return buildCompletionResult({

                attemptId: reference,

                outcome:
                    COMPLETION_OUTCOMES.REVIEW_REQUIRED,

                reason: error.code

            });

        }

        throw error;

    }

}


module.exports = Object.freeze({

    COMPLETION_OUTCOMES,

    buildCompletionResult,

    classifyCompletionEvidence,

    inspectRecoveryCompletion

});


// ==================================================
// END OF PAYMENT RECOVERY COMPLETION SAFEGUARD
// ==================================================