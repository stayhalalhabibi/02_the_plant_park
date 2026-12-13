"use strict";

// ==================================================
// THE PLANT PARK
// ORDER CANCELLATION SERVICE
// ==================================================

const {
    isValidIntId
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
    lockInventory,
    releaseReservation,
    assertReservationConsistency
} = require("./inventoryReservation");

// ==================================================
// 1. CANCELLATION ERROR
// ==================================================

class CancellationError extends Error {

    constructor(code, message, status = 409) {

        super(message);

        this.name = "CancellationError";
        this.code = code;
        this.status = status;
    }
}

// ==================================================
// 2. VALIDATE IDENTIFIERS
// ==================================================

function validateIdentifiers(customerId, orderId) {

    if (!isValidIntId(customerId)) {

        throw new CancellationError(
            "INVALID_CUSTOMER_ID",
            "Invalid customer identity.",
            401
        );
    }

    if (!isValidIntId(orderId)) {

        throw new CancellationError(
            "INVALID_ORDER_ID",
            "Invalid order ID.",
            400
        );
    }

    return {
        customerId: Number(customerId),
        orderId: Number(orderId)
    };
}

// ==================================================
// 3. CHECK PAYMENT EVIDENCE
// ==================================================

async function assertNoPaymentEvidence(client, order) {

    if (
        order.razorpay_order_id != null ||
        order.razorpay_payment_id != null
    ) {

        throw new CancellationError(
            "PAYMENT_RECONCILIATION_REQUIRED",
            "Payment evidence requires reconciliation."
        );
    }

    const attempts = await client.query(`
        SELECT id
        FROM public.payment_attempts
        WHERE order_id = $1
        ORDER BY id
        FOR UPDATE
    `, [order.id]);

    if (attempts.rows.length !== 0) {

        throw new CancellationError(
            "PAYMENT_RECONCILIATION_REQUIRED",
            "This order has a payment attempt."
        );
    }

    const fulfillments = await client.query(`
        SELECT id
        FROM public.order_fulfillments
        WHERE order_id = $1
    `, [order.id]);

    if (fulfillments.rows.length !== 0) {

        throw new CancellationError(
            "ORDER_ALREADY_FULFILLED",
            "A fulfilled order cannot be cancelled."
        );
    }
}

// ==================================================
// 4. CHECK CANCELLATION ELIGIBILITY
// ==================================================

function assertCancellable(order) {

    if (
        order.status !== "pending" ||
        order.payment_status !== "pending" ||
        order.inventory_deducted !== false ||
        order.reservation_status !== "active" ||
        order.reservation_released_at != null
    ) {

        throw new CancellationError(
            "ORDER_NOT_CANCELLABLE",
            "This order cannot be cancelled."
        );
    }
}

// ==================================================
// 5. LOAD PERSISTED ORDER ITEMS
// ==================================================

async function loadCancellationItems(client, orderId) {

    const result = await client.query(`
        SELECT
            plant_id,
            quantity
        FROM public.order_items
        WHERE order_id = $1
        ORDER BY plant_id, id
        FOR UPDATE
    `, [orderId]);

    if (result.rows.length === 0) {

        throw new CancellationError(
            "ORDER_ITEMS_MISSING",
            "Order inventory records are missing.",
            500
        );
    }

    return result.rows;
}

// ==================================================
// 6. ATOMIC CANCELLATION
// ==================================================

async function releaseOrder(pool, customerId, orderId, mode) {

    if (!["cancelled", "expired"].includes(mode)) {
        throw new CancellationError(
            "INVALID_RELEASE_MODE",
            "Invalid release mode.",
            400
        );
    }

    const ids = validateIdentifiers(
        customerId,
        orderId
    );

    return runTransaction(
        pool,
        async client => {

            // A. Serialize customer checkout operations.

            await acquireCheckoutLock(
                client,
                ids.customerId
            );

            // B. Lock the customer-owned order.

            const order = await lockOrder(
                client,
                ids.customerId,
                ids.orderId
            );

            // C. Idempotent cancellation replay.

            if (
                order.status === mode &&
                order.payment_status === "pending" &&
                order.reservation_status === "released" &&
                order.inventory_deducted === false &&
                order.reservation_released_at != null
            ) {

                await assertNoPaymentEvidence(
                    client,
                    order
                );

                return {
                    cancelled: true,
                    replayed: true,
                    order: serializeOrder(order)
                };
            }

            // D. Validate the current order state.

            assertCancellable(order);

            // Automatic expiry must be checked after
            // acquiring the customer and order locks.

            if (mode === "expired") {

                const expiry = await client.query(`
                    SELECT
                        reservation_expires_at <=
                        clock_timestamp() AS expired
                    FROM public.orders
                    WHERE id = $1
                `, [ids.orderId]);

                if (expiry.rows[0]?.expired !== true) {

                    throw new CancellationError(
                        "RESERVATION_NOT_EXPIRED",
                        "The reservation is still active."
                    );
                }
            }

            // E. Reject orders with payment evidence.

            await assertNoPaymentEvidence(
                client,
                order
            );

            // F. Load persisted inventory quantities.

            const items = await loadCancellationItems(
                client,
                order.id
            );

            // G. Lock inventory in consistent order.

            await lockInventory(
                client,
                items
            );

            // H. Verify inventory before mutation.

            await assertReservationConsistency(
                client
            );

            // I. Release reserved inventory.
            // Physical stock remains unchanged.

            await releaseReservation(
                client,
                items
            );

            // J. Update order state.

            const result = await client.query(`
                UPDATE public.orders
                SET
                    status = $3,
                    reservation_status = 'released',
                    reservation_released_at =
                        clock_timestamp()
                WHERE id = $1
                  AND user_id = $2
                  AND status = 'pending'
                  AND payment_status = 'pending'
                  AND inventory_deducted = FALSE
                  AND reservation_status = 'active'
                  AND reservation_released_at IS NULL
                  AND razorpay_order_id IS NULL
                  AND razorpay_payment_id IS NULL
                  AND (
                      $3 <> 'expired'
                      OR reservation_expires_at <= clock_timestamp()
                  )
                RETURNING *
            `, [
                ids.orderId,
                ids.customerId,
                mode
            ]);

            if (result.rowCount !== 1) {

                throw new CancellationError(
                    "CANCELLATION_STATE_CONFLICT",
                    "Order cancellation could not be completed."
                );
            }

            // K. Verify final inventory consistency.

            await assertReservationConsistency(
                client
            );

            // L. Return sanitized response.
            // runTransaction commits automatically.

            return {
                cancelled: true,
                replayed: false,
                order: serializeOrder(result.rows[0])
            };
        }
    );
}

// ==================================================
// 7. EXPORTS
// ==================================================

async function cancelOrder(pool, customerId, orderId) {

    return releaseOrder(
        pool,
        customerId,
        orderId,
        "cancelled"
    );
}

async function expireOrder(pool, customerId, orderId) {

    const result = await releaseOrder(
        pool,
        customerId,
        orderId,
        "expired"
    );

    return {
        expired: result.cancelled,
        replayed: result.replayed,
        order: result.order
    };
}

module.exports = {
    expireOrder,
    CancellationError,
    cancelOrder
};