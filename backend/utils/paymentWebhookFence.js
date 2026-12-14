
"use strict";

// ==================================================
// THE PLANT PARK
// TRANSACTION-LEVEL WEBHOOK FINANCIAL FENCING
// ==================================================

const {
    PaymentError,
    isValidRazorpayOrderId,
    isValidRazorpayPaymentId
} = require("./paymentValidation");

const {
    isPlainObject
} = require("./inputValidation");


// ==================================================
// 1. CONSTANTS
// ==================================================

const MAX_BIGINT_ID = 9223372036854775807n;

const CLAIM_TOKEN_PATTERN =
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

const FINANCIAL_WEBHOOK_EVENTS = Object.freeze([
    "payment.captured",
    "payment.authorized",
    "payment.failed",
    "order.paid"
]);


// ==================================================
// 2. VALIDATE WEBHOOK FENCE REFERENCE
// ==================================================

function validateWebhookFence(fence) {

    if (
        !isPlainObject(fence) ||

        typeof fence.eventId !== "string" ||

        !/^[1-9][0-9]{0,18}$/.test(
            fence.eventId
        ) ||

        BigInt(fence.eventId) > MAX_BIGINT_ID ||

        typeof fence.claimToken !== "string" ||

        !CLAIM_TOKEN_PATTERN.test(
            fence.claimToken
        )
    ) {

        throw new PaymentError(
            "INVALID_WEBHOOK_FENCE",
            "Invalid financial operation reference.",
            500
        );

    }

    return Object.freeze({
        eventId: fence.eventId,
        claimToken: fence.claimToken
    });

}


// ==================================================
// 3. VALIDATE EXPECTED PAYMENT IDENTITY
// ==================================================

function validateExpectedIdentity(identity) {

    if (
        !isPlainObject(identity) ||

        !isValidRazorpayOrderId(
            identity.providerOrderId
        ) ||

        !isValidRazorpayPaymentId(
            identity.providerPaymentId
        )
    ) {

        throw new PaymentError(
            "INVALID_WEBHOOK_FENCE_IDENTITY",
            "Invalid financial payment identity.",
            500
        );

    }

    return Object.freeze({

        providerOrderId:
            identity.providerOrderId,

        providerPaymentId:
            identity.providerPaymentId

    });

}


// ==================================================
// 4. LOCK WEBHOOK CLAIM
// ==================================================
//
// IMPORTANT:
//
// The caller must already be inside an active
// PostgreSQL transaction.
//
// The same client must perform the subsequent
// financial database operations.
//
// Never call Razorpay while holding this lock.
// ==================================================

async function lockWebhookFence(client, fence) {

    if (
        !client ||
        typeof client.query !== "function"
    ) {

        throw new PaymentError(
            "INVALID_WEBHOOK_FENCE_CLIENT",
            "Financial operation is unavailable.",
            500
        );

    }

    const reference =
        validateWebhookFence(fence);

    // Lock the event row before acquiring
    // existing financial database locks.

    const result = await client.query(
        `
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
          AND lease_expires_at > clock_timestamp()

        FOR UPDATE
        `,
        [
            reference.eventId,
            reference.claimToken
        ]
    );

    if (result.rows.length !== 1) {

        throw new PaymentError(
            "WEBHOOK_CLAIM_LOST",
            "Webhook claim is no longer active.",
            409
        );

    }

    const event = result.rows[0];

    if (
        !FINANCIAL_WEBHOOK_EVENTS.includes(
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
            "Webhook payment identity requires review.",
            409
        );

    }

    return Object.freeze({

        eventId: reference.eventId,

        claimToken: reference.claimToken,

        eventType: event.event_type,

        providerOrderId:
            event.provider_order_id,

        providerPaymentId:
            event.provider_payment_id

    });

}


// ==================================================
// 5. ASSERT WEBHOOK PAYMENT BINDING
// ==================================================

function assertWebhookFenceIdentity(
    lockedFence,
    expectedIdentity
) {

    const expected =
        validateExpectedIdentity(
            expectedIdentity
        );

    if (
        !lockedFence ||

        lockedFence.providerOrderId !==
            expected.providerOrderId ||

        lockedFence.providerPaymentId !==
            expected.providerPaymentId
    ) {

        throw new PaymentError(
            "PAYMENT_IDENTITY_MISMATCH",
            "Webhook payment identity does not match.",
            409
        );

    }

    return true;

}


// ==================================================
// 6. RECHECK CLAIM BEFORE FINANCIAL COMPLETION
// ==================================================
//
// Must use the same transaction client.
//
// This prevents a transaction from knowingly
// continuing after its processing lease expires.
// ==================================================

async function assertWebhookFenceActive(
    client,
    fence
) {

    if (
        !client ||
        typeof client.query !== "function"
    ) {

        throw new PaymentError(
            "INVALID_WEBHOOK_FENCE_CLIENT",
            "Financial operation is unavailable.",
            500
        );

    }

    const reference =
        validateWebhookFence(fence);

    const result = await client.query(
        `
        SELECT id

        FROM public.payment_webhook_events

        WHERE id = $1::bigint
          AND claim_token = $2::uuid
          AND processing_status = 'processing'
          AND recovery_ready = TRUE
          AND lease_expires_at > clock_timestamp()

        FOR UPDATE
        `,
        [
            reference.eventId,
            reference.claimToken
        ]
    );

    if (result.rows.length !== 1) {

        throw new PaymentError(
            "WEBHOOK_CLAIM_LOST",
            "Webhook claim is no longer active.",
            409
        );

    }

    return true;

}


// ==================================================
// 7. PUBLIC EXPORTS
// ==================================================

module.exports = Object.freeze({

    FINANCIAL_WEBHOOK_EVENTS,

    validateWebhookFence,

    validateExpectedIdentity,

    lockWebhookFence,

    assertWebhookFenceIdentity,

    assertWebhookFenceActive

});
