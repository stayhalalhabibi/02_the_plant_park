"use strict";

const { randomBytes } = require("node:crypto");

const {
    PaymentError,
    PAYMENT_CURRENCY,
    validateCustomerId,
    validateOrderId,
    rupeesToPaise,
    normalizeStoredAmountPaise,
    isValidReceipt,
    isValidRazorpayOrderId,
    validateProviderOrder
} = require("./paymentValidation");

const {
    runTransaction,
    lockOrder
} = require("./orderLifecycle");


// ==================================================
// 1. PAYMENT ATTEMPT IDENTIFIER
// ==================================================

function validateAttemptId(value) {

    if (
        typeof value !== "string" ||
        !/^[1-9][0-9]{0,18}$/.test(value) ||
        /[\r\n]/.test(value) ||
        BigInt(value) > 9223372036854775807n
    ) {
        throw new PaymentError(
            "INVALID_ATTEMPT_ID",
            "Invalid payment attempt.",
            500
        );
    }

    return value;
}


// ==================================================
// 2. GENERATE UNIQUE RECEIPT
// ==================================================

function generateReceipt() {

    return `tpp_${randomBytes(16).toString("hex")}`;
}


// ==================================================
// 3. VALIDATE ORDER ELIGIBILITY
// ==================================================

async function assertPayableOrder(client, order) {

    if (
        order.status !== "pending" ||
        order.payment_status !== "pending" ||
        order.inventory_deducted !== false ||
        order.reservation_status !== "active"
    ) {
        throw new PaymentError(
            "ORDER_NOT_PAYABLE",
            "Order is not available for payment.",
            409
        );
    }

    const result = await client.query(
        `
        SELECT
            reservation_expires_at >
                clock_timestamp() AS valid
        FROM public.orders
        WHERE id = $1
        `,
        [order.id]
    );

    if (result.rows[0]?.valid !== true) {

        throw new PaymentError(
            "RESERVATION_EXPIRED",
            "Your checkout reservation has expired.",
            409
        );
    }

    return rupeesToPaise(order.total_amount);
}


// ==================================================
// 4. LOCK EXISTING OPEN ATTEMPT
// ==================================================

async function findOpenAttempt(client, orderId) {

    orderId = validateOrderId(orderId);

    const result = await client.query(
        `
        SELECT *
        FROM public.payment_attempts
        WHERE order_id = $1
          AND state <> 'closed'
        FOR UPDATE
        `,
        [orderId]
    );

    if (result.rows.length > 1) {

        throw new PaymentError(
            "DUPLICATE_OPEN_ATTEMPTS",
            "Payment requires reconciliation.",
            500
        );
    }

    return result.rows[0] || null;
}


// ==================================================
// 5. VALIDATE STORED ATTEMPT
// ==================================================

function assertAttemptMatchesOrder(attempt, amount) {

    if (
        normalizeStoredAmountPaise(
            attempt.amount_paise
        ) !== amount ||

        attempt.currency !== PAYMENT_CURRENCY ||

        !isValidReceipt(attempt.receipt)
    ) {

        throw new PaymentError(
            "STORED_ATTEMPT_MISMATCH",
            "Payment requires reconciliation.",
            409
        );
    }

    validateAttemptId(attempt.id);

    return true;
}


// ==================================================
// 6. PREPARE DURABLE PAYMENT ATTEMPT
// ==================================================

async function preparePaymentAttempt(
    pool,
    customerId,
    orderId
) {

    customerId = validateCustomerId(customerId);
    orderId = validateOrderId(orderId);

    return runTransaction(pool, async client => {

        // Always lock the order before the attempt.

        const order = await lockOrder(
            client,
            customerId,
            orderId
        );

        const amount = await assertPayableOrder(
            client,
            order
        );

        const existing = await findOpenAttempt(
            client,
            orderId
        );

        if (existing) {

            assertAttemptMatchesOrder(
                existing,
                amount
            );

            if (
                existing.state === "awaiting_payment" &&
                isValidRazorpayOrderId(
                    existing.razorpay_order_id
                )
            ) {

                return {
                    action: "reuse",
                    attempt: existing
                };
            }

            throw new PaymentError(
                "PAYMENT_ATTEMPT_UNRESOLVED",
                "Existing payment requires resolution.",
                409
            );
        }

        // Do not create another attempt after a
        // previous attempt was closed until the
        // reconciliation policy is implemented.

        const history = await client.query(
            `
            SELECT id
            FROM public.payment_attempts
            WHERE order_id = $1
            LIMIT 1
            `,
            [orderId]
        );

        if (history.rows.length > 0) {

            throw new PaymentError(
                "PAYMENT_HISTORY_EXISTS",
                "Previous payment requires review.",
                409
            );
        }

        // Reject orders already linked by legacy code.

        if (
            order.razorpay_order_id !== null ||
            order.razorpay_payment_id !== null
        ) {

            throw new PaymentError(
                "LEGACY_PAYMENT_EXISTS",
                "Existing payment requires review.",
                409
            );
        }

        const result = await client.query(
            `
            INSERT INTO public.payment_attempts (
                order_id,
                receipt,
                amount_paise,
                currency,
                state
            )
            VALUES ($1, $2, $3, $4, 'creating')
            RETURNING *
            `,
            [
                orderId,
                generateReceipt(),
                amount,
                PAYMENT_CURRENCY
            ]
        );

        if (result.rows.length !== 1) {

            throw new PaymentError(
                "ATTEMPT_CREATION_FAILED",
                "Unable to prepare payment.",
                500
            );
        }

        assertAttemptMatchesOrder(
            result.rows[0],
            amount
        );

        return {
            action: "create",
            attempt: result.rows[0]
        };
    });
}


// ==================================================
// 7. LOCK EXACT PAYMENT ATTEMPT
// ==================================================

async function lockPaymentAttempt(
    client,
    orderId,
    attemptId
) {

    orderId = validateOrderId(orderId);
    attemptId = validateAttemptId(attemptId);

    const result = await client.query(
        `
        SELECT *
        FROM public.payment_attempts
        WHERE id = $1
          AND order_id = $2
        FOR UPDATE
        `,
        [attemptId, orderId]
    );

    if (result.rows.length !== 1) {

        throw new PaymentError(
            "PAYMENT_ATTEMPT_NOT_FOUND",
            "Payment attempt not found.",
            404
        );
    }

    return result.rows[0];
}


// ==================================================
// 8. LINK VERIFIED PROVIDER ORDER
// ==================================================

async function linkProviderOrder(
    pool,
    customerId,
    orderId,
    attemptId,
    providerResponse
) {

    customerId = validateCustomerId(customerId);
    orderId = validateOrderId(orderId);
    attemptId = validateAttemptId(attemptId);

    return runTransaction(pool, async client => {

        const order = await lockOrder(
            client,
            customerId,
            orderId
        );

        const attempt = await lockPaymentAttempt(
            client,
            orderId,
            attemptId
        );

        const amount = rupeesToPaise(
            order.total_amount
        );

        assertAttemptMatchesOrder(attempt, amount);

        const provider = validateProviderOrder(
            providerResponse,
            {
                amount,
                receipt: attempt.receipt
            }
        );

        // Idempotent linking of the same provider ID.

        if (
            attempt.state === "awaiting_payment" &&
            attempt.razorpay_order_id === provider.id
        ) {

            await assertPayableOrder(client, order);

            return attempt;
        }

        if (
            attempt.state !== "creating" &&
            attempt.state !== "creation_unknown"
        ) {

            throw new PaymentError(
                "INVALID_ATTEMPT_TRANSITION",
                "Payment requires reconciliation.",
                409
            );
        }

        const expiry = await client.query(
            `
            SELECT
                reservation_expires_at >
                    clock_timestamp() AS valid
            FROM public.orders
            WHERE id = $1
            `,
            [orderId]
        );

        const canOpenCheckout = (
            order.status === "pending" &&
            order.payment_status === "pending" &&
            order.inventory_deducted === false &&
            order.reservation_status === "active" &&
            expiry.rows[0]?.valid === true &&
            provider.status === "created" &&
            order.razorpay_order_id === null &&
            order.razorpay_payment_id === null
        );

        const nextState = canOpenCheckout
            ? "awaiting_payment"
            : "review_required";

        // Preserve the provider ID even if the
        // reservation expired during the API call.

        const result = await client.query(
            `
            UPDATE public.payment_attempts
            SET razorpay_order_id = $1,
                provider_linked_at = clock_timestamp(),
                state = $2,
                last_error_code = $3,
                updated_at = clock_timestamp()
            WHERE id = $4
              AND order_id = $5
              AND state IN (
                  'creating',
                  'creation_unknown'
              )
            RETURNING *
            `,
            [
                provider.id,
                nextState,
                canOpenCheckout
                    ? null
                    : "PROVIDER_ORDER_REVIEW_REQUIRED",
                attemptId,
                orderId
            ]
        );

        if (result.rows.length !== 1) {

            throw new PaymentError(
                "PROVIDER_LINK_FAILED",
                "Payment requires reconciliation.",
                409
            );
        }

        return result.rows[0];
    });
}


// ==================================================
// 9. RECORD UNCERTAIN PROVIDER CREATION
// ==================================================

async function markCreationUnknown(
    pool,
    customerId,
    orderId,
    attemptId
) {

    customerId = validateCustomerId(customerId);
    orderId = validateOrderId(orderId);
    attemptId = validateAttemptId(attemptId);

    return runTransaction(pool, async client => {

        await lockOrder(
            client,
            customerId,
            orderId
        );

        const attempt = await lockPaymentAttempt(
            client,
            orderId,
            attemptId
        );

        // Never downgrade an already-linked attempt.

        if (attempt.state !== "creating") {
            return attempt;
        }

        const result = await client.query(
            `
            UPDATE public.payment_attempts
            SET state = 'creation_unknown',
                last_error_code =
                    'PROVIDER_CREATION_UNCERTAIN',
                updated_at = clock_timestamp()
            WHERE id = $1
              AND order_id = $2
              AND state = 'creating'
            RETURNING *
            `,
            [attemptId, orderId]
        );

        if (result.rows.length !== 1) {

            throw new PaymentError(
                "ATTEMPT_UPDATE_FAILED",
                "Payment requires reconciliation.",
                500
            );
        }

        return result.rows[0];
    });
}


// ==================================================
// 10. PUBLIC EXPORTS
// ==================================================

module.exports = {
    validateAttemptId,
    generateReceipt,
    assertPayableOrder,
    findOpenAttempt,
    assertAttemptMatchesOrder,
    preparePaymentAttempt,
    lockPaymentAttempt,
    linkProviderOrder,
    markCreationUnknown
};