"use strict";

const {
    PaymentError,
    PAYMENT_CURRENCY,
    validateCustomerId,
    validateVerifyPaymentRequest,
    isValidRazorpayOrderId,
    rupeesToPaise,
    normalizeStoredAmountPaise
} = require("./paymentValidation");

const {
    validateSecret,
    assertCheckoutSignature
} = require("./paymentSignature");

const {
    validateAttemptId,
    assertAttemptMatchesOrder
} = require("./paymentAttempts");

const {
    runTransaction,
    lockOrder
} = require("./orderLifecycle");


// ==================================================
// 1. VALID LINKED ATTEMPT STATES
// ==================================================

const LINKED_STATES = Object.freeze([

    "awaiting_payment",

    "captured",

    "completed",

    "review_required",

    "closed"
]);


// ==================================================
// 2. DATABASE DEPENDENCY VALIDATION
// ==================================================

function validateVerificationPool(pool) {

    if (
        !pool ||
        typeof pool.connect !== "function"
    ) {

        throw new PaymentError(
            "INVALID_PAYMENT_DATABASE",
            "Payment verification is unavailable.",
            500
        );
    }

    return pool;
}


// ==================================================
// 3. LOCATE EXACT LINKED PAYMENT ATTEMPT
// ==================================================

async function findVerificationAttempt(
    client,
    orderId,
    providerOrderId
) {

    const result = await client.query(

        `
        SELECT
            id,
            order_id,
            receipt,
            amount_paise,
            currency,
            razorpay_order_id,
            state,
            last_error_code
        FROM public.payment_attempts
        WHERE order_id = $1
          AND razorpay_order_id = $2
        FOR UPDATE
        `,

        [
            orderId,
            providerOrderId
        ]
    );

    if (result.rows.length === 0) {

        throw new PaymentError(
            "PAYMENT_ATTEMPT_NOT_FOUND",
            "Payment attempt could not be verified.",
            404
        );
    }

    if (result.rows.length !== 1) {

        throw new PaymentError(
            "DUPLICATE_PAYMENT_ATTEMPTS",
            "Payment requires reconciliation.",
            500
        );
    }

    return result.rows[0];
}


// ==================================================
// 4. VALIDATE STORED PAYMENT CONTEXT
// ==================================================

function assertVerificationAttempt(
    order,
    attempt
) {

    if (
        !order ||
        !attempt ||
        attempt.order_id !== order.id
    ) {

        throw new PaymentError(
            "PAYMENT_ATTEMPT_ORDER_MISMATCH",
            "Payment requires reconciliation.",
            500
        );
    }

    validateAttemptId(attempt.id);

    if (
        !isValidRazorpayOrderId(
            attempt.razorpay_order_id
        )
    ) {

        throw new PaymentError(
            "INVALID_STORED_PROVIDER_ORDER",
            "Payment requires reconciliation.",
            500
        );
    }

    if (!LINKED_STATES.includes(attempt.state)) {

        throw new PaymentError(
            "INVALID_VERIFICATION_ATTEMPT_STATE",
            "Payment requires reconciliation.",
            409
        );
    }

    const expectedAmount =
        rupeesToPaise(order.total_amount);

    assertAttemptMatchesOrder(
        attempt,
        expectedAmount
    );

    return expectedAmount;
}


// ==================================================
// 5. BUILD TRUSTED VERIFICATION CONTEXT
// ==================================================

function buildVerificationContext(
    customerId,
    order,
    attempt,
    request,
    apiSecret
) {

    customerId = validateCustomerId(customerId);

    request = validateVerifyPaymentRequest(
        request
    );

    if (
        !order ||
        order.id !== request.order_id ||
        order.user_id !== customerId
    ) {

        throw new PaymentError(
            "ORDER_NOT_FOUND",
            "Order not found.",
            404
        );
    }

    const expectedAmount =
        assertVerificationAttempt(
            order,
            attempt
        );

    assertCheckoutSignature({

        storedOrderId:
            attempt.razorpay_order_id,

        receivedOrderId:
            request.razorpay_order_id,

        paymentId:
            request.razorpay_payment_id,

        signature:
            request.razorpay_signature,

        apiSecret
    });

    // This context is internal.
    // Do not return it directly to the browser.
    //
    // A valid signature does not prove capture
    // or authorize inventory fulfillment.

    return Object.freeze({

        customerId,

        orderId: order.id,

        attemptId: attempt.id,

        providerOrderId:
            attempt.razorpay_order_id,

        providerPaymentId:
            request.razorpay_payment_id,

        expectedAmountPaise:
            expectedAmount,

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

        inventoryDeducted:
            order.inventory_deducted
    });
}


// ==================================================
// 6. PREPARE PAYMENT VERIFICATION
// ==================================================

async function preparePaymentVerification(
    pool,
    customerId,
    body,
    apiSecret
) {

    validateVerificationPool(pool);

    customerId =
        validateCustomerId(customerId);

    const request =
        validateVerifyPaymentRequest(body);

    validateSecret(apiSecret);

    return runTransaction(
        pool,
        async client => {

            // Lock order first.
            // Maintain consistent lock ordering.

            const order = await lockOrder(
                client,
                customerId,
                request.order_id
            );

            // Locate the exact linked attempt.
            // Do not assume the newest attempt
            // is the payment being verified.

            const attempt =
                await findVerificationAttempt(
                    client,
                    order.id,
                    request.razorpay_order_id
                );

            return buildVerificationContext(
                customerId,
                order,
                attempt,
                request,
                apiSecret
            );
        }
    );
}


// ==================================================
// 7. EXPORTS
// ==================================================

module.exports = {

    LINKED_STATES,

    validateVerificationPool,

    findVerificationAttempt,

    assertVerificationAttempt,

    buildVerificationContext,

    preparePaymentVerification
};
