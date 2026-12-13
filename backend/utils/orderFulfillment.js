"use strict";

// THE PLANT PARK
// Atomic order fulfillment service
// Internal service only. Do not expose directly as an API.

const {
    isValidBigIntId
} = require("./inputValidation");

const {
    acquireCheckoutLock
} = require("./checkoutIdempotency");

const {
    runTransaction,
    lockOrder,
    serializeOrder
} = require("./orderLifecycle");

const {
    aggregateItems,
    lockInventory,
    consumeReservation,
    assertReservationConsistency
} = require("./inventoryReservation");

const {
    PaymentError,
    validateCustomerId,
    validateOrderId,
    isValidRazorpayOrderId,
    isValidRazorpayPaymentId,
    normalizeStoredAmountPaise,
    rupeesToPaise
} = require("./paymentValidation");

function reject(code, message) {
    throw new PaymentError(code, message, 409);
}

function requireOne(result, code) {
    if (result.rows.length !== 1) {
        reject(code, "Fulfillment requires reconciliation.");
    }

    return result.rows[0];
}

function validateInternalReference(reference) {

    if (
        !reference ||
        typeof reference !== "object" ||
        !isValidBigIntId(reference.attemptId) ||
        !isValidBigIntId(reference.transactionId) ||
        !isValidRazorpayPaymentId(
            reference.providerPaymentId
        )
    ) {
        reject(
            "INVALID_FULFILLMENT_REFERENCE",
            "Invalid internal payment reference."
        );
    }

    return {
        orderId: validateOrderId(reference.orderId),
        attemptId: reference.attemptId,
        transactionId: reference.transactionId,
        providerPaymentId: reference.providerPaymentId
    };
}

// Lock the payment attempt after locking its order.

async function lockAttempt(client, orderId, attemptId) {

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

    return requireOne(result, "PAYMENT_ATTEMPT_NOT_FOUND");
}

// Lock the persisted payment transaction.

async function lockPayment(
    client,
    attemptId,
    transactionId
) {

    const result = await client.query(
        `
        SELECT *
        FROM public.payment_transactions
        WHERE id = $1
          AND payment_attempt_id = $2
        FOR UPDATE
        `,
        [transactionId, attemptId]
    );

    return requireOne(
        result,
        "PAYMENT_TRANSACTION_NOT_FOUND"
    );
}

async function findFulfillment(client, orderId) {

    const result = await client.query(
        `
        SELECT *
        FROM public.order_fulfillments
        WHERE order_id = $1
        `,
        [orderId]
    );

    return result.rows[0] || null;
}

// Validate monetary and provider identity.

function assertPaymentBinding(
    order,
    attempt,
    payment,
    reference
) {

    const expectedAmount =
        rupeesToPaise(order.total_amount);

    if (
        normalizeStoredAmountPaise(
            attempt.amount_paise
        ) !== expectedAmount ||

        normalizeStoredAmountPaise(
            payment.amount_paise
        ) !== expectedAmount ||

        attempt.currency !== "INR" ||

        payment.currency !== "INR" ||

        !isValidRazorpayOrderId(
            attempt.razorpay_order_id
        ) ||

        payment.razorpay_payment_id !==
            reference.providerPaymentId ||

        (
            order.razorpay_order_id !== null &&
            order.razorpay_order_id !==
                attempt.razorpay_order_id
        ) ||

        (
            order.razorpay_payment_id !== null &&
            order.razorpay_payment_id !==
                payment.razorpay_payment_id
        )
    ) {
        reject(
            "PAYMENT_BINDING_MISMATCH",
            "Payment requires reconciliation."
        );
    }

    return expectedAmount;
}

// Prevent fulfillment when another financial
// payment exists for the same order.

async function assertNoCompetingPayment(
    client,
    orderId,
    transactionId
) {

    const result = await client.query(
        `
        SELECT EXISTS (
            SELECT 1
            FROM public.payment_transactions pt
            JOIN public.payment_attempts pa
              ON pa.id = pt.payment_attempt_id
            WHERE pa.order_id = $1
              AND pt.id <> $2
              AND (
                  pt.provider_status IN (
                      'captured', 'refunded'
                  )
                  OR pt.amount_refunded_paise > 0
                  OR pt.processing_status IN (
                      'completed',
                      'refund_pending',
                      'refunded'
                  )
              )
        ) AS found
        `,
        [orderId, transactionId]
    );

    if (result.rows[0]?.found !== false) {
        reject(
            "COMPETING_PAYMENT",
            "Multiple payments require reconciliation."
        );
    }
}

// Check existing fulfillment for idempotent replay.

function assertCompletedReplay(
    marker,
    order,
    attempt,
    payment,
    amount
) {

    // A historical fulfillment marker does not prove
    // that the payment remains captured and unrefunded.
    if (
        payment.provider_status !== "captured" ||
        (
            payment.amount_refunded_paise !== "0" &&
            payment.amount_refunded_paise !== 0
        )
    ) {
        reject(
            "FULFILLMENT_REFUND_REVIEW_REQUIRED",
            "Payment requires reconciliation before fulfillment replay."
        );
    }


    if (
        String(marker.payment_attempt_id) !==
            String(attempt.id) ||

        String(marker.payment_transaction_id) !==
            String(payment.id) ||

        normalizeStoredAmountPaise(
            marker.amount_paise
        ) !== amount ||

        marker.currency !== "INR" ||

        order.inventory_deducted !== true ||

        order.payment_status !== "paid" ||

        order.reservation_status !== "consumed" ||

        attempt.state !== "completed" ||

        payment.processing_status !== "completed"
    ) {
        reject(
            "FULFILLMENT_STATE_CONFLICT",
            "Existing fulfillment requires reconciliation."
        );
    }
}

// Require captured and unrefunded payment evidence.

function assertCaptureEligible(
    order,
    attempt,
    payment
) {

    if (
        order.status !== "pending" ||

        order.payment_status !== "pending" ||

        order.inventory_deducted !== false ||

        order.reservation_status !== "active" ||

        attempt.state !== "captured" ||

        payment.provider_status !== "captured" ||

        payment.processing_status !== "observed" ||

        ![0, "0"].includes(
            payment.amount_refunded_paise
        )
    ) {
        reject(
            "PAYMENT_NOT_FULFILLABLE",
            "Payment requires reconciliation."
        );
    }
}

async function assertLiveReservation(client, orderId) {

    const result = await client.query(
        `
        SELECT EXISTS (
            SELECT 1
            FROM public.orders
            WHERE id = $1
              AND reservation_status = 'active'
              AND reservation_expires_at >
                  clock_timestamp()
        ) AS valid
        `,
        [orderId]
    );

    if (result.rows[0]?.valid !== true) {
        reject(
            "RESERVATION_EXPIRED",
            "Payment requires reservation reconciliation."
        );
    }
}

// Load quantities only from persisted order items.

async function loadFulfillmentItems(client, orderId) {

    const result = await client.query(
        `
        SELECT id, plant_id, quantity
        FROM public.order_items
        WHERE order_id = $1
        ORDER BY plant_id ASC, id ASC
        FOR UPDATE
        `,
        [orderId]
    );

    return aggregateItems(result.rows);
}

// Insert immutable fulfillment marker.

async function insertFulfillment(
    client,
    order,
    attempt,
    payment,
    amount
) {

    const result = await client.query(
        `
        INSERT INTO public.order_fulfillments (
            order_id,
            payment_attempt_id,
            payment_transaction_id,
            amount_paise,
            currency
        )
        VALUES ($1, $2, $3, $4, 'INR')
        RETURNING *
        `,
        [
            order.id,
            attempt.id,
            payment.id,
            amount
        ]
    );

    return requireOne(
        result,
        "FULFILLMENT_INSERT_FAILED"
    );
}

// Complete the payment transaction.

async function completePayment(client, paymentId) {

    const result = await client.query(
        `
        UPDATE public.payment_transactions
        SET processing_status = 'completed',
            processed_at = clock_timestamp(),
            updated_at = clock_timestamp()
        WHERE id = $1
          AND provider_status = 'captured'
          AND processing_status = 'observed'
          AND amount_refunded_paise = 0
        RETURNING id
        `,
        [paymentId]
    );

    requireOne(result, "PAYMENT_COMPLETION_FAILED");
}

// Complete the associated payment attempt.

async function completeAttempt(client, attemptId) {

    const result = await client.query(
        `
        UPDATE public.payment_attempts
        SET state = 'completed',
            last_error_code = NULL,
            updated_at = clock_timestamp()
        WHERE id = $1
          AND state = 'captured'
        RETURNING id
        `,
        [attemptId]
    );

    requireOne(result, "ATTEMPT_COMPLETION_FAILED");
}

// Confirm the order and consume its reservation.

async function confirmOrder(
    client,
    orderId,
    attempt,
    payment
) {

    const result = await client.query(
        `
        UPDATE public.orders
        SET status = 'confirmed',
            payment_status = 'paid',
            inventory_deducted = TRUE,
            reservation_status = 'consumed',
            razorpay_order_id = $2,
            razorpay_payment_id = $3
        WHERE id = $1
          AND status = 'pending'
          AND payment_status = 'pending'
          AND inventory_deducted = FALSE
          AND reservation_status = 'active'
          AND reservation_expires_at >
              clock_timestamp()
        RETURNING *
        `,
        [
            orderId,
            attempt.razorpay_order_id,
            payment.razorpay_payment_id
        ]
    );

    return requireOne(
        result,
        "ORDER_CONFIRMATION_FAILED"
    );
}

// Provisional cart policy:
// Subtract purchased quantities from current cart.
// Preserve unrelated plants and excess quantities.

async function adjustCart(client, customerId, items) {

    for (const item of items) {

        await client.query(
            `
            DELETE FROM public.cart_items
            WHERE user_id = $1
              AND plant_id = $2
              AND quantity <= $3
            `,
            [
                customerId,
                item.plant_id,
                item.quantity
            ]
        );

        await client.query(
            `
            UPDATE public.cart_items
            SET quantity = quantity - $3
            WHERE user_id = $1
              AND plant_id = $2
              AND quantity > $3
            `,
            [
                customerId,
                item.plant_id,
                item.quantity
            ]
        );
    }
}

// ==================================================
// MAIN ATOMIC FULFILLMENT SERVICE
// ==================================================
//
// reference must originate from our trusted internal
// payment verification service, never req.body.
//
// No external Razorpay calls inside this transaction.

async function fulfillOrder(
    pool,
    customerId,
    reference
) {

    customerId = validateCustomerId(customerId);

    const paymentReference =
        validateInternalReference(reference);

    return runTransaction(
        pool,
        async client => {

            // 1. Serialize customer operations.

            await acquireCheckoutLock(
                client,
                customerId
            );

            // 2. Lock customer-owned order.

            const order = await lockOrder(
                client,
                customerId,
                paymentReference.orderId
            );

            // 3. Lock payment attempt.

            const attempt = await lockAttempt(
                client,
                order.id,
                paymentReference.attemptId
            );

            // 4. Lock payment transaction.

            const payment = await lockPayment(
                client,
                attempt.id,
                paymentReference.transactionId
            );

            // 5. Validate payment identity and amount.

            const amount = assertPaymentBinding(
                order,
                attempt,
                payment,
                paymentReference
            );

            // 6. Check competing financial payments.

            await assertNoCompetingPayment(
                client,
                order.id,
                payment.id
            );

            // 7. Handle duplicate fulfillment.

            const existing = await findFulfillment(
                client,
                order.id
            );

            if (existing) {

                assertCompletedReplay(
                    existing,
                    order,
                    attempt,
                    payment,
                    amount
                );

                return {
                    fulfilled: true,
                    replayed: true,
                    order: serializeOrder(order)
                };
            }

            // 8. Revalidate captured evidence.

            assertCaptureEligible(
                order,
                attempt,
                payment
            );

            // 9. Verify reservation expiry.

            await assertLiveReservation(
                client,
                order.id
            );

            // 10. Load trusted order quantities.

            const items =
                await loadFulfillmentItems(
                    client,
                    order.id
                );

            // 11. Lock inventory in ascending order.

            await lockInventory(client, items);

            // 12. Verify inventory consistency.

            await assertReservationConsistency(
                client
            );

            // 13. Consume reserved inventory.

            await consumeReservation(
                client,
                items
            );

            // 14. Insert immutable marker.

            await insertFulfillment(
                client,
                order,
                attempt,
                payment,
                amount
            );

            // 15. Complete payment records.

            await completePayment(
                client,
                payment.id
            );

            await completeAttempt(
                client,
                attempt.id
            );

            // 16. Confirm order.

            const confirmed = await confirmOrder(
                client,
                order.id,
                attempt,
                payment
            );

            // 17. Adjust shopping cart.

            await adjustCart(
                client,
                customerId,
                items
            );

            // 18. Verify final inventory consistency.

            await assertReservationConsistency(
                client
            );

            // runTransaction commits all changes.
            // Any thrown error rolls back everything.

            return {
                fulfilled: true,
                replayed: false,
                order: serializeOrder(confirmed)
            };
        }
    );
}

module.exports = {
    fulfillOrder
};