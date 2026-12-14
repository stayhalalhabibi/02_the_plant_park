
"use strict";

// ==================================================
// THE PLANT PARK
// WEBHOOK PROVIDER IDENTITY EXTRACTION
// ==================================================

const {
    isValidRazorpayOrderId,
    isValidRazorpayPaymentId
} = require("./paymentValidation");

const {
    isPlainObject
} = require("./inputValidation");

// ==================================================
// 1. RECOGNIZED EVENT TYPES
// ==================================================

const PAYMENT_EVENTS = Object.freeze([
    "payment.captured",
    "payment.authorized",
    "payment.failed",
    "order.paid"
]);

const REFUND_EVENTS = Object.freeze([
    "refund.created",
    "refund.processed",
    "refund.failed"
]);

// ==================================================
// 2. PROVIDER ENTITY EXTRACTION
// ==================================================

function getEntity(payload, key) {

    const wrapper = payload?.[key];

    if (
        !isPlainObject(wrapper) ||
        !isPlainObject(wrapper.entity) ||
        wrapper.entity.entity !== key
    ) {
        return null;
    }

    return wrapper.entity;
}

// ==================================================
// 3. REFUND ID VALIDATION
// ==================================================

function isValidRefundId(value) {

    return (
        typeof value === "string" &&
        value.length <= 100 &&
        /^rfnd_[A-Za-z0-9]+$/.test(value)
    );
}

// ==================================================
// 4. NORMALIZED RECOVERY RESULT
// ==================================================

function buildResult({
    providerOrderId = null,
    providerPaymentId = null,
    providerRefundId = null,
    recoveryReady = false,
    processingStatus = "review_required",
    errorCode = null
} = {}) {

    return Object.freeze({
        providerOrderId,
        providerPaymentId,
        providerRefundId,
        recoveryReady,
        processingStatus,
        errorCode
    });
}

// ==================================================
// 5. EXTRACT AUTHENTICATED EVENT IDENTITY
// ==================================================

function extractWebhookIdentity(event) {

    if (
        !isPlainObject(event) ||
        !isPlainObject(event.payload)
    ) {
        return buildResult({
            errorCode: "INVALID_EVENT_PAYLOAD"
        });
    }

    const paymentEvent =
        PAYMENT_EVENTS.includes(event.event);

    const refundEvent =
        REFUND_EVENTS.includes(event.event);

    if (!paymentEvent && !refundEvent) {

        return buildResult({
            processingStatus: "ignored"
        });
    }

    const payment = getEntity(
        event.payload,
        "payment"
    );

    const order = getEntity(
        event.payload,
        "order"
    );

    const refund = getEntity(
        event.payload,
        "refund"
    );

    const providerPaymentId =
        isValidRazorpayPaymentId(payment?.id)
            ? payment.id
            : null;

    const providerOrderId =
        isValidRazorpayOrderId(payment?.order_id)
            ? payment.order_id
            : null;

    const providerRefundId =
        refundEvent &&
        isValidRefundId(refund?.id)
            ? refund.id
            : null;

    const identity = {
        providerOrderId,
        providerPaymentId,
        providerRefundId
    };

    // Reject inconsistent order identities.

    if (
        order !== null &&
        (
            !isValidRazorpayOrderId(order.id) ||
            order.id !== providerOrderId
        )
    ) {

        return buildResult({
            ...identity,
            errorCode: "WEBHOOK_ORDER_ID_CONFLICT"
        });
    }

    // Refund events may not contain a payment entity.
    // Preserve a valid refund payment reference.

    if (refundEvent) {

        const refundPaymentId =
            isValidRazorpayPaymentId(
                refund?.payment_id
            )
                ? refund.payment_id
                : null;

        if (
            !providerRefundId ||
            !refundPaymentId
        ) {

            return buildResult({
                ...identity,
                errorCode: "REFUND_IDENTITY_MISSING"
            });
        }

        if (
            providerPaymentId !== null &&
            refundPaymentId !== providerPaymentId
        ) {

            return buildResult({
                ...identity,
                errorCode: "REFUND_PAYMENT_ID_CONFLICT"
            });
        }

        if (
            !providerPaymentId ||
            !providerOrderId
        ) {

            return buildResult({
                ...identity,
                providerPaymentId: refundPaymentId,
                errorCode: "REFUND_RECOVERY_DATA_MISSING"
            });
        }

        // Refund lifecycle processing is not yet
        // implemented. Preserve for manual review.

        return buildResult({
            ...identity,
            errorCode: "REFUND_PROCESSING_PENDING"
        });
    }

    // Payment events require both provider IDs.

    if (
        !providerPaymentId ||
        !providerOrderId
    ) {

        return buildResult({
            ...identity,
            errorCode: "PAYMENT_RECOVERY_DATA_MISSING"
        });
    }

    if (
        event.event === "order.paid" &&
        order === null
    ) {

        return buildResult({
            ...identity,
            errorCode: "ORDER_ENTITY_MISSING"
        });
    }

    return buildResult({
        ...identity,
        recoveryReady: true,
        processingStatus: "received"
    });
}

// ==================================================
// 6. PUBLIC EXPORTS
// ==================================================

module.exports = {
    PAYMENT_EVENTS,
    REFUND_EVENTS,
    isValidRefundId,
    extractWebhookIdentity
};
