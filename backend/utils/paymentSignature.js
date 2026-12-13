"use strict";

const {
    createHmac,
    timingSafeEqual,
    createHash
} = require("node:crypto");

const {
    PaymentError,
    isValidRazorpayOrderId,
    isValidRazorpayPaymentId,
    isValidPaymentSignature
} = require("./paymentValidation");

const MAX_WEBHOOK_BODY_BYTES = 1024 * 1024;
const MAX_SECRET_BYTES = 4096;

// ================================================
// 1. SECRET VALIDATION
// ================================================

function validateSecret(secret) {
    if (
        typeof secret !== "string" ||
        secret.length === 0 ||
        secret.trim() !== secret ||
        Buffer.byteLength(secret, "utf8") >
            MAX_SECRET_BYTES ||
        /[\u0000-\u001f\u007f]/.test(secret)
    ) {
        throw new PaymentError(
            "INVALID_SIGNATURE_SECRET",
            "Payment verification is unavailable.",
            500
        );
    }

    return secret;
}

// ================================================
// 2. TIMING-SAFE SIGNATURE COMPARISON
// ================================================

function signaturesMatch(expected, received) {
    if (
        !isValidPaymentSignature(expected) ||
        !isValidPaymentSignature(received)
    ) {
        return false;
    }

    const expectedBuffer = Buffer.from(
        expected,
        "hex"
    );

    const receivedBuffer = Buffer.from(
        received,
        "hex"
    );

    if (
        expectedBuffer.length !== 32 ||
        receivedBuffer.length !== 32
    ) {
        return false;
    }

    return timingSafeEqual(
        expectedBuffer,
        receivedBuffer
    );
}

// ================================================
// 3. CHECKOUT SIGNATURE GENERATION
// ================================================

function generateCheckoutSignature(
    storedOrderId,
    paymentId,
    apiSecret
) {
    validateSecret(apiSecret);

    if (!isValidRazorpayOrderId(storedOrderId)) {
        throw new PaymentError(
            "INVALID_STORED_PROVIDER_ORDER",
            "Invalid stored payment order.",
            500
        );
    }

    if (!isValidRazorpayPaymentId(paymentId)) {
        throw new PaymentError(
            "INVALID_PROVIDER_PAYMENT_ID",
            "Invalid payment identifier."
        );
    }

    const message = `${storedOrderId}|${paymentId}`;

    return createHmac("sha256", apiSecret)
        .update(message, "utf8")
        .digest("hex");
}

// ================================================
// 4. CHECKOUT SIGNATURE VERIFICATION
// ================================================

function verifyCheckoutSignature({
    storedOrderId,
    receivedOrderId,
    paymentId,
    signature,
    apiSecret
}) {
    validateSecret(apiSecret);

    if (!isValidRazorpayOrderId(storedOrderId)) {
        throw new PaymentError(
            "INVALID_STORED_PROVIDER_ORDER",
            "Invalid stored payment order.",
            500
        );
    }

    if (
        !isValidRazorpayOrderId(receivedOrderId) ||
        !isValidRazorpayPaymentId(paymentId) ||
        !isValidPaymentSignature(signature)
    ) {
        return false;
    }

    // Never trust the browser's order ID as
    // the authoritative signature input.

    if (storedOrderId !== receivedOrderId) {
        return false;
    }

    const expected = generateCheckoutSignature(
        storedOrderId,
        paymentId,
        apiSecret
    );

    return signaturesMatch(expected, signature);
}

// ================================================
// 5. ASSERT CHECKOUT SIGNATURE
// ================================================

function assertCheckoutSignature(input) {
    if (!verifyCheckoutSignature(input)) {
        throw new PaymentError(
            "INVALID_CHECKOUT_SIGNATURE",
            "Payment signature verification failed.",
            400
        );
    }

    return true;
}

// ================================================
// 6. RAW WEBHOOK BODY VALIDATION
// ================================================

function validateRawWebhookBody(rawBody) {
    if (!Buffer.isBuffer(rawBody)) {
        throw new PaymentError(
            "INVALID_RAW_WEBHOOK_BODY",
            "Raw webhook body is required."
        );
    }

    if (rawBody.length === 0) {
        throw new PaymentError(
            "EMPTY_WEBHOOK_BODY",
            "Webhook body is empty."
        );
    }

    if (rawBody.length > MAX_WEBHOOK_BODY_BYTES) {
        throw new PaymentError(
            "WEBHOOK_BODY_TOO_LARGE",
            "Webhook body exceeds permitted size.",
            413
        );
    }

    return rawBody;
}

// ================================================
// 7. WEBHOOK SIGNATURE GENERATION
// ================================================

function generateWebhookSignature(
    rawBody,
    webhookSecret
) {
    validateSecret(webhookSecret);
    validateRawWebhookBody(rawBody);

    return createHmac("sha256", webhookSecret)
        .update(rawBody)
        .digest("hex");
}

// ================================================
// 8. WEBHOOK SIGNATURE VERIFICATION
// ================================================

function verifyWebhookSignature({
    rawBody,
    signature,
    webhookSecret
}) {
    validateSecret(webhookSecret);
    validateRawWebhookBody(rawBody);

    if (!isValidPaymentSignature(signature)) {
        return false;
    }

    const expected = generateWebhookSignature(
        rawBody,
        webhookSecret
    );

    return signaturesMatch(expected, signature);
}

// ================================================
// 9. ASSERT WEBHOOK SIGNATURE
// ================================================

function assertWebhookSignature(input) {
    if (!verifyWebhookSignature(input)) {
        throw new PaymentError(
            "INVALID_WEBHOOK_SIGNATURE",
            "Webhook signature verification failed.",
            400
        );
    }

    return true;
}

// ================================================
// 10. WEBHOOK PAYLOAD FINGERPRINT
// ================================================

function hashWebhookPayload(rawBody) {
    validateRawWebhookBody(rawBody);

    return createHash("sha256")
        .update(rawBody)
        .digest("hex");
}

// ================================================
// 11. WEBHOOK EVENT IDENTIFIER
// ================================================

function isValidWebhookEventId(value) {
    return (
        typeof value === "string" &&
        value.length >= 1 &&
        value.length <= 255 &&
        /^[A-Za-z0-9_-]+$/.test(value) &&
        !/[\r\n]/.test(value)
    );
}

function validateWebhookEventId(value) {
    if (!isValidWebhookEventId(value)) {
        throw new PaymentError(
            "INVALID_WEBHOOK_EVENT_ID",
            "Invalid webhook event identifier."
        );
    }

    return value;
}

// ================================================
// 12. SEPARATE SECRET CONFIGURATION
// ================================================

function validateSeparateSecrets(
    apiSecret,
    webhookSecret
) {
    validateSecret(apiSecret);
    validateSecret(webhookSecret);

    if (apiSecret === webhookSecret) {
        throw new PaymentError(
            "PAYMENT_SECRET_REUSE",
            "Payment verification secrets must differ.",
            500
        );
    }

    return true;
}

// ================================================
// 13. PUBLIC EXPORTS
// ================================================

module.exports = {
    MAX_WEBHOOK_BODY_BYTES,
    MAX_SECRET_BYTES,

    validateSecret,
    signaturesMatch,

    generateCheckoutSignature,
    verifyCheckoutSignature,
    assertCheckoutSignature,

    validateRawWebhookBody,
    generateWebhookSignature,
    verifyWebhookSignature,
    assertWebhookSignature,

    hashWebhookPayload,
    isValidWebhookEventId,
    validateWebhookEventId,
    validateSeparateSecrets
};
