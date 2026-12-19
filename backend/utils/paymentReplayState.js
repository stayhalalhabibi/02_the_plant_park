
"use strict";

// ==================================================
// THE PLANT PARK
// SHARED FINANCIAL REPLAY STATE PROTECTION
// ==================================================

const {
    PaymentError,
    PAYMENT_CURRENCY,
    normalizeStoredAmountPaise,
    isValidRazorpayOrderId,
    isValidRazorpayPaymentId,
    rupeesToPaise
} = require("./paymentValidation");


// ==================================================
// 1. SUPPORTED POST-PAYMENT ORDER STATES
// ==================================================

// Extend deliberately when the shipping lifecycle
// is formally implemented.

const COMPLETED_ORDER_STATES = Object.freeze([
    "confirmed",
    "processing",
    "shipped",
    "delivered"
]);


// ==================================================
// 2. REPLAY OUTCOMES
// ==================================================

const REPLAY_OUTCOMES = Object.freeze({

    NOT_COMPLETED: "not_completed",

    ALREADY_COMPLETED: "already_completed",

    REVIEW_REQUIRED: "review_required"

});


// ==================================================
// 3. BUILD IMMUTABLE RESULT
// ==================================================

function buildResult(outcome, reason) {

    return Object.freeze({

        outcome,

        reason,

        alreadyCompleted:
            outcome ===
            REPLAY_OUTCOMES.ALREADY_COMPLETED,

        reviewRequired:
            outcome ===
            REPLAY_OUTCOMES.REVIEW_REQUIRED

    });

}


// ==================================================
// 4. LOAD EXISTING FULFILLMENT MARKER
// ==================================================

// Caller must already hold the order lock.
// The fulfillment ledger is append-only.

async function findFulfillmentMarker(
    client,
    orderId
) {

    if (
        !client ||
        typeof client.query !== "function" ||
        !Number.isInteger(orderId) ||
        orderId <= 0 ||
        orderId > 2147483647
    ) {

        throw new PaymentError(
            "INVALID_REPLAY_CONTEXT",
            "Invalid financial replay context.",
            500
        );

    }

    const result = await client.query(
        `
        SELECT
            id,
            order_id,
            payment_attempt_id,
            payment_transaction_id,
            amount_paise,
            currency,
            fulfilled_at
        FROM public.order_fulfillments
        WHERE order_id = $1
        `,
        [orderId]
    );

    if (result.rows.length > 1) {

        throw new PaymentError(
            "DUPLICATE_FULFILLMENT_MARKERS",
            "Fulfillment requires reconciliation.",
            500
        );

    }

    return result.rows[0] || null;

}


// ==================================================
// 5. DETECT COMPLETION EVIDENCE
// ==================================================

function hasCompletionEvidence(
    order,
    attempt,
    payment,
    marker
) {

    return Boolean(

        marker ||

        order?.inventory_deducted === true ||

        order?.payment_status === "paid" ||

        order?.reservation_status === "consumed" ||

        attempt?.state === "completed" ||

        payment?.processing_status === "completed"

    );

}


// ==================================================
// 6. VALIDATE COMPLETED FINANCIAL REPLAY
// ==================================================

function evaluateFinancialReplay({
    order,
    attempt,
    payment,
    marker
} = {}) {

    if (!order || !attempt) {

        throw new PaymentError(
            "INVALID_REPLAY_CONTEXT",
            "Invalid financial replay context.",
            500
        );

    }

    // No evidence of historical completion.
    // Continue through normal payment processing.

    if (
        !hasCompletionEvidence(
            order,
            attempt,
            payment,
            marker
        )
    ) {

        return buildResult(
            REPLAY_OUTCOMES.NOT_COMPLETED,
            "NO_COMPLETED_FULFILLMENT"
        );

    }

    // ==================================================
    // F122: DURABLE POST-FULFILLMENT REVIEW PROTECTION
    // ==================================================

    // Financial completion and financial review are
    // independent concerns.

    if (
        attempt.state === "completed" &&
        typeof attempt.last_error_code === "string" &&
        attempt.last_error_code.startsWith(
            "POST_FULFILLMENT_REVIEW_"
        )
    ) {

        return buildResult(
            REPLAY_OUTCOMES.REVIEW_REQUIRED,
            "POST_FULFILLMENT_REVIEW_REQUIRED"
        );

    }

    // Partial completion evidence must never
    // authorize another fulfillment.

    if (!payment || !marker) {

        return buildResult(
            REPLAY_OUTCOMES.REVIEW_REQUIRED,
            "FULFILLMENT_STATE_CONFLICT"
        );

    }


    // ==============================================
    // A. PROTECT REFUNDED PAYMENTS
    // ==============================================

    if (
        payment.provider_status !== "captured" ||

        ![0, "0"].includes(
            payment.amount_refunded_paise
        )
    ) {

        return buildResult(
            REPLAY_OUTCOMES.REVIEW_REQUIRED,
            "FULFILLMENT_REFUND_REVIEW_REQUIRED"
        );

    }


    // ==============================================
    // B. VALIDATE ORDER LIFECYCLE
    // ==============================================

    if (
        !COMPLETED_ORDER_STATES.includes(
            order.status
        )
    ) {

        return buildResult(
            REPLAY_OUTCOMES.REVIEW_REQUIRED,
            "FULFILLMENT_STATE_CONFLICT"
        );

    }


    // ==============================================
    // C. VALIDATE COMPLETED FINANCIAL STATE
    // ==============================================

    if (
        order.payment_status !== "paid" ||

        order.inventory_deducted !== true ||

        order.reservation_status !== "consumed" ||

        attempt.state !== "completed" ||

        payment.processing_status !== "completed"
    ) {

        return buildResult(
            REPLAY_OUTCOMES.REVIEW_REQUIRED,
            "FULFILLMENT_STATE_CONFLICT"
        );

    }


    // ==============================================
    // D. VALIDATE INTERNAL RECORD RELATIONSHIPS
    // ==============================================

    if (
        String(attempt.order_id) !==
            String(order.id) ||

        String(payment.payment_attempt_id) !==
            String(attempt.id) ||

        String(marker.order_id) !==
            String(order.id) ||

        String(marker.payment_attempt_id) !==
            String(attempt.id) ||

        String(marker.payment_transaction_id) !==
            String(payment.id)
    ) {

        return buildResult(
            REPLAY_OUTCOMES.REVIEW_REQUIRED,
            "FULFILLMENT_STATE_CONFLICT"
        );

    }


    // ==============================================
    // E. VALIDATE RAZORPAY IDENTITY
    // ==============================================

    if (
        !isValidRazorpayOrderId(
            attempt.razorpay_order_id
        ) ||

        !isValidRazorpayPaymentId(
            payment.razorpay_payment_id
        ) ||

        order.razorpay_order_id !==
            attempt.razorpay_order_id ||

        order.razorpay_payment_id !==
            payment.razorpay_payment_id
    ) {

        return buildResult(
            REPLAY_OUTCOMES.REVIEW_REQUIRED,
            "PAYMENT_BINDING_MISMATCH"
        );

    }


    // ==============================================
    // F. VALIDATE CURRENCY
    // ==============================================

    if (
        attempt.currency !== PAYMENT_CURRENCY ||

        payment.currency !== PAYMENT_CURRENCY ||

        marker.currency !== PAYMENT_CURRENCY
    ) {

        return buildResult(
            REPLAY_OUTCOMES.REVIEW_REQUIRED,
            "PAYMENT_CURRENCY_MISMATCH"
        );

    }


    // ==============================================
    // G. VALIDATE MONETARY CONSISTENCY
    // ==============================================

    const expectedAmount =
        rupeesToPaise(order.total_amount);

    if (
        normalizeStoredAmountPaise(
            attempt.amount_paise
        ) !== expectedAmount ||

        normalizeStoredAmountPaise(
            payment.amount_paise
        ) !== expectedAmount ||

        normalizeStoredAmountPaise(
            marker.amount_paise
        ) !== expectedAmount
    ) {

        return buildResult(
            REPLAY_OUTCOMES.REVIEW_REQUIRED,
            "PAYMENT_AMOUNT_MISMATCH"
        );

    }


    // ==============================================
    // H. VALID COMPLETED PAYMENT REPLAY
    // ==============================================

    return buildResult(
        REPLAY_OUTCOMES.ALREADY_COMPLETED,
        "ALREADY_COMPLETED"
    );

}


// ==================================================
// 7. STRICT FULFILLMENT REPLAY ASSERTION
// ==================================================

function assertCompletedFinancialReplay(context) {

    const result =
        evaluateFinancialReplay(context);

    if (!result.alreadyCompleted) {

        throw new PaymentError(
            result.reviewRequired
                ? result.reason
                : "FULFILLMENT_STATE_CONFLICT",

            "Existing fulfillment requires reconciliation.",

            409
        );

    }

    return result;

}


// ==================================================
// 8. PUBLIC EXPORTS
// ==================================================

module.exports = Object.freeze({

    COMPLETED_ORDER_STATES,

    REPLAY_OUTCOMES,

    findFulfillmentMarker,

    hasCompletionEvidence,

    evaluateFinancialReplay,

    assertCompletedFinancialReplay

});
