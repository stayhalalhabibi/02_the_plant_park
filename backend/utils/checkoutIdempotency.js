
"use strict";

// ======================================================
// THE PLANT PARK
// CHECKOUT IDEMPOTENCY UTILITY
// ======================================================

const {
    createHash,
    timingSafeEqual
} = require("node:crypto");

const {
    isValidIntId,
    isPlainObject
} = require("./inputValidation");

// ======================================================
// 1. CONSTANTS
// ======================================================

const MIN_KEY_LENGTH = 16;
const MAX_KEY_LENGTH = 100;

const MAX_SHIPPING_ADDRESS_LENGTH = 2000;

const FINGERPRINT_VERSION = 1;

const KEY_PATTERN = /^[A-Za-z0-9_-]{16,100}$/;

const FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/;

// ======================================================
// 2. CUSTOM ERROR
// ======================================================

class CheckoutError extends Error {

    constructor(code, message, status = 400) {

        super(message);

        this.name = "CheckoutError";
        this.code = code;
        this.status = status;
    }
}

// ======================================================
// 3. VALIDATE IDEMPOTENCY KEY
// ======================================================

function isValidIdempotencyKey(value) {

    return (
        typeof value === "string" &&
        value.length >= MIN_KEY_LENGTH &&
        value.length <= MAX_KEY_LENGTH &&
        KEY_PATTERN.test(value) &&
        !/[^A-Za-z0-9_-]/.test(value)
    );
}

function validateIdempotencyKey(value) {

    if (!isValidIdempotencyKey(value)) {

        throw new CheckoutError(
            "INVALID_IDEMPOTENCY_KEY",
            "A valid checkout idempotency key is required."
        );
    }

    return value;
}

// ======================================================
// 4. VALIDATE CHECKOUT FINGERPRINT
// ======================================================

function isValidFingerprint(value) {

    return (
        typeof value === "string" &&
        value.length === 64 &&
        FINGERPRINT_PATTERN.test(value)
    );
}

// ======================================================
// 5. NORMALIZE SHIPPING ADDRESS
// ======================================================

function normalizeShippingAddress(value) {

    if (typeof value !== "string") {

        throw new CheckoutError(
            "INVALID_SHIPPING_ADDRESS",
            "Shipping address must be a string."
        );
    }

    if (value.length > MAX_SHIPPING_ADDRESS_LENGTH) {

        throw new CheckoutError(
            "INVALID_SHIPPING_ADDRESS",
            "Shipping address exceeds the allowed length."
        );
    }

    // Normalize line endings and Unicode representation.
    // Preserve meaningful internal spaces and line breaks.

    const address = value
        .replace(/\r\n?/g, "\n")
        .normalize("NFC")
        .trim();

    if (
        address.length === 0 ||
        address.length > MAX_SHIPPING_ADDRESS_LENGTH ||
        /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(address)
    ) {

        throw new CheckoutError(
            "INVALID_SHIPPING_ADDRESS",
            "A valid shipping address is required."
        );
    }

    return address;
}

// ======================================================
// 6. VALIDATE CHECKOUT REQUEST
// ======================================================

function normalizeCheckoutRequest(body) {

    if (!isPlainObject(body)) {

        throw new CheckoutError(
            "INVALID_CHECKOUT_REQUEST",
            "Checkout request must be a JSON object."
        );
    }

    const allowedFields = new Set([
        "shipping_address"
    ]);

    for (const field of Object.keys(body)) {

        if (!allowedFields.has(field)) {

            throw new CheckoutError(
                "UNSUPPORTED_CHECKOUT_FIELD",
                "Checkout request contains unsupported fields."
            );
        }
    }

    if (!Object.hasOwn(body, "shipping_address")) {

        throw new CheckoutError(
            "INVALID_SHIPPING_ADDRESS",
            "Shipping address is required."
        );
    }

    return {
        shipping_address:
            normalizeShippingAddress(
                body.shipping_address
            )
    };
}

// ======================================================
// 7. GENERATE DETERMINISTIC FINGERPRINT
// ======================================================

function createCheckoutFingerprint(
    customerId,
    body
) {

    if (!isValidIntId(customerId)) {

        throw new CheckoutError(
            "INVALID_CUSTOMER_ID",
            "Invalid customer identity."
        );
    }

    const normalized =
        normalizeCheckoutRequest(body);

    // Explicit field ordering ensures deterministic JSON.
    // Mutable cart contents are deliberately excluded.

    const canonicalRequest = JSON.stringify({
        version: FINGERPRINT_VERSION,
        operation: "create_order",
        customer_id: Number(customerId),
        shipping_address:
            normalized.shipping_address
    });

    return createHash("sha256")
        .update(canonicalRequest, "utf8")
        .digest("hex");
}

// ======================================================
// 8. COMPARE FINGERPRINTS
// ======================================================

function fingerprintsMatch(first, second) {

    if (
        !isValidFingerprint(first) ||
        !isValidFingerprint(second)
    ) {
        return false;
    }

    return timingSafeEqual(
        Buffer.from(first, "hex"),
        Buffer.from(second, "hex")
    );
}

// ======================================================
// 9. ASSERT IDENTICAL CHECKOUT REQUEST
// ======================================================

function assertMatchingFingerprint(
    storedFingerprint,
    incomingFingerprint
) {

    if (
        !isValidFingerprint(storedFingerprint) ||
        !isValidFingerprint(incomingFingerprint)
    ) {

        throw new CheckoutError(
            "INVALID_CHECKOUT_FINGERPRINT",
            "Checkout identity could not be verified.",
            500
        );
    }

    if (
        !fingerprintsMatch(
            storedFingerprint,
            incomingFingerprint
        )
    ) {

        throw new CheckoutError(
            "IDEMPOTENCY_CONFLICT",
            "This checkout key was already used for a different request.",
            409
        );
    }

    return true;
}

// ======================================================
// 10. VALIDATE TRANSACTION CLIENT
// ======================================================

function validateClient(client) {

    if (
        !client ||
        typeof client.query !== "function" ||
        typeof client.release !== "function"
    ) {

        throw new CheckoutError(
            "INVALID_TRANSACTION_CLIENT",
            "A dedicated transaction client is required.",
            500
        );
    }
}

// ======================================================
// 11. ACQUIRE CUSTOMER CHECKOUT LOCK
// ======================================================

// Transaction-level advisory lock.
//
// Serializes cooperating checkout operations for
// the same customer.
//
// Caller MUST begin a database transaction first.

async function acquireCheckoutLock(
    client,
    customerId
) {

    validateClient(client);

    if (!isValidIntId(customerId)) {

        throw new CheckoutError(
            "INVALID_CUSTOMER_ID",
            "Invalid customer identity."
        );
    }

    const CHECKOUT_LOCK_NAMESPACE = 90211;

    await client.query(
        `
        SELECT pg_advisory_xact_lock(
            $1::integer,
            $2::integer
        )
        `,
        [
            CHECKOUT_LOCK_NAMESPACE,
            Number(customerId)
        ]
    );
}

// ======================================================
// 12. FIND EXISTING CHECKOUT
// ======================================================

// Caller MUST acquire the checkout advisory lock
// before calling this function.

async function findExistingCheckout(
    client,
    customerId,
    idempotencyKey
) {

    validateClient(client);

    if (!isValidIntId(customerId)) {

        throw new CheckoutError(
            "INVALID_CUSTOMER_ID",
            "Invalid customer identity."
        );
    }

    const key =
        validateIdempotencyKey(idempotencyKey);

    const result = await client.query(
        `
        SELECT
            id,
            user_id,
            total_amount,
            subtotal_amount,
            bundle_discount,
            percentage_discount,
            shipping_fee,
            shipping_address,
            status,
            payment_status,
            inventory_deducted,
            idempotency_key,
            checkout_fingerprint,
            reservation_status,
            reserved_at,
            reservation_expires_at,
            reservation_released_at,
            razorpay_order_id,
            created_at
        FROM public.orders
        WHERE user_id = $1
          AND idempotency_key = $2
        FOR UPDATE
        `,
        [
            Number(customerId),
            key
        ]
    );

    if (result.rows.length > 1) {

        throw new CheckoutError(
            "DUPLICATE_CHECKOUT_IDENTITY",
            "Duplicate checkout identity detected.",
            500
        );
    }

    return result.rows[0] || null;
}

// ======================================================
// 13. PREPARE IDEMPOTENT CHECKOUT
// ======================================================

// Does not create orders or modify inventory.
//
// Caller owns BEGIN, COMMIT, ROLLBACK and release.

async function prepareCheckout(
    client,
    customerId,
    idempotencyKey,
    body
) {

    validateClient(client);

    const key =
        validateIdempotencyKey(idempotencyKey);

    const normalized =
        normalizeCheckoutRequest(body);

    const fingerprint =
        createCheckoutFingerprint(
            customerId,
            normalized
        );

    await acquireCheckoutLock(
        client,
        customerId
    );

    const existingOrder =
        await findExistingCheckout(
            client,
            customerId,
            key
        );

    if (existingOrder) {

        assertMatchingFingerprint(
            existingOrder.checkout_fingerprint,
            fingerprint
        );

        return {
            replayed: true,
            idempotency_key: key,
            checkout_fingerprint: fingerprint,
            shipping_address:
                normalized.shipping_address,
            existing_order: existingOrder
        };
    }

    return {
        replayed: false,
        idempotency_key: key,
        checkout_fingerprint: fingerprint,
        shipping_address:
            normalized.shipping_address,
        existing_order: null
    };
}

// ======================================================
// 14. EXPORTS
// ======================================================

module.exports = {
    MIN_KEY_LENGTH,
    MAX_KEY_LENGTH,
    MAX_SHIPPING_ADDRESS_LENGTH,
    FINGERPRINT_VERSION,
    CheckoutError,
    isValidIdempotencyKey,
    validateIdempotencyKey,
    isValidFingerprint,
    normalizeShippingAddress,
    normalizeCheckoutRequest,
    createCheckoutFingerprint,
    fingerprintsMatch,
    assertMatchingFingerprint,
    acquireCheckoutLock,
    findExistingCheckout,
    prepareCheckout
};
