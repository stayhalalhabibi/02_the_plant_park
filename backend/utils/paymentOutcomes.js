
"use strict";

// ==================================================
// THE PLANT PARK
// UNIFIED PAYMENT OUTCOME CONTRACT
// ==================================================

const {
    PaymentError
} = require("./paymentValidation");


// ==================================================
// 1. FINANCIAL OUTCOMES
// ==================================================

const PAYMENT_OUTCOMES = Object.freeze({

    FULFILLED:
        "fulfilled",

    ALREADY_FULFILLED:
        "already_fulfilled",

    PAYMENT_PENDING:
        "payment_pending",

    REVIEW_REQUIRED:
        "review_required"

});


// ==================================================
// 2. OPERATIONAL OUTCOMES
// ==================================================
//
// These describe processing operations,
// not the final financial state.
// ==================================================

const PAYMENT_OPERATION_OUTCOMES = Object.freeze({

    PROCESSED:
        "processed",

    RETRY_REQUIRED:
        "retry_required",

    CLAIM_LOST:
        "claim_lost",

    CLOSED:
        "closed"

});


// ==================================================
// 3. VALIDATE FINANCIAL OUTCOME
// ==================================================

function isValidPaymentOutcome(outcome) {

    return Object.values(
        PAYMENT_OUTCOMES
    ).includes(outcome);

}


function assertPaymentOutcome(outcome) {

    if (!isValidPaymentOutcome(outcome)) {

        throw new PaymentError(

            "INVALID_PAYMENT_OUTCOME",

            "Invalid internal payment outcome.",

            500

        );

    }

    return outcome;

}


// ==================================================
// 4. VALIDATE OPERATIONAL OUTCOME
// ==================================================

function isValidPaymentOperationOutcome(outcome) {

    return Object.values(
        PAYMENT_OPERATION_OUTCOMES
    ).includes(outcome);

}


function assertPaymentOperationOutcome(outcome) {

    if (!isValidPaymentOperationOutcome(outcome)) {

        throw new PaymentError(

            "INVALID_PAYMENT_OPERATION_OUTCOME",

            "Invalid internal payment operation outcome.",

            500

        );

    }

    return outcome;

}


// ==================================================
// 5. DERIVE FINANCIAL OUTCOME FLAGS
// ==================================================

function getPaymentOutcomeFlags(outcome) {

    assertPaymentOutcome(outcome);

    return Object.freeze({

        fulfilled:

            outcome === PAYMENT_OUTCOMES.FULFILLED ||

            outcome === PAYMENT_OUTCOMES.ALREADY_FULFILLED,

        replayed:

            outcome === PAYMENT_OUTCOMES.ALREADY_FULFILLED,

        reviewRequired:

            outcome === PAYMENT_OUTCOMES.REVIEW_REQUIRED

    });

}


// ==================================================
// 6. VALIDATE FINANCIAL OUTCOME CONSISTENCY
// ==================================================

function assertPaymentOutcomeConsistency(result) {

    if (

        !result ||

        typeof result !== "object" ||

        Array.isArray(result)

    ) {

        throw new PaymentError(

            "INVALID_PAYMENT_OUTCOME_RESULT",

            "Invalid internal payment result.",

            500

        );

    }

    const flags = getPaymentOutcomeFlags(
        result.outcome
    );

    if (

        result.fulfilled !== flags.fulfilled ||

        result.replayed !== flags.replayed ||

        result.reviewRequired !== flags.reviewRequired

    ) {

        throw new PaymentError(

            "INCONSISTENT_PAYMENT_OUTCOME",

            "Payment outcome requires reconciliation.",

            500

        );

    }

    return result;

}


// ==================================================
// 7. NORMALIZE INTERNAL REASON CODE
// ==================================================

function normalizePaymentOutcomeReason(

    reason,

    fallback = null

) {

    const isValidReason = value =>

        typeof value === "string" &&

        /^[A-Z][A-Z0-9_]{0,99}$/.test(value);


    if (isValidReason(reason)) {

        return reason;

    }

    if (isValidReason(fallback)) {

        return fallback;

    }

    return null;

}


// ==================================================
// 8. CLASSIFY FINANCIAL OUTCOME
// ==================================================

function isFulfilledPaymentOutcome(outcome) {

    return getPaymentOutcomeFlags(
        outcome
    ).fulfilled;

}


function isPaymentReplayOutcome(outcome) {

    return getPaymentOutcomeFlags(
        outcome
    ).replayed;

}


function requiresPaymentReview(outcome) {

    return getPaymentOutcomeFlags(
        outcome
    ).reviewRequired;

}


// ==================================================
// 9. PUBLIC EXPORTS
// ==================================================

module.exports = Object.freeze({

    PAYMENT_OUTCOMES,

    PAYMENT_OPERATION_OUTCOMES,

    isValidPaymentOutcome,

    assertPaymentOutcome,

    isValidPaymentOperationOutcome,

    assertPaymentOperationOutcome,

    getPaymentOutcomeFlags,

    assertPaymentOutcomeConsistency,

    normalizePaymentOutcomeReason,

    isFulfilledPaymentOutcome,

    isPaymentReplayOutcome,

    requiresPaymentReview

});


// ==================================================
// END OF UNIFIED PAYMENT OUTCOME CONTRACT
// ==================================================
