
"use strict";

const {
    isValidIntId,
    isValidQuantity
} = require("./inputValidation");

const {
    prepareCheckout
} = require("./checkoutIdempotency");

const {
    calculatePricing
} = require("./pricing");

const {
    DEFAULT_RESERVATION_MINUTES,
    lockInventory,
    reserveInventory
} = require("./inventoryReservation");

// ======================================================
// 1. CUSTOM ORDER ERROR
// ======================================================

class OrderError extends Error {

    constructor(code, message, status = 500) {

        super(message);

        this.name = "OrderError";
        this.code = code;
        this.status = status;
    }
}

// ======================================================
// 2. VALIDATION
// ======================================================

function validateId(value, fieldName) {

    if (!isValidIntId(value)) {

        throw new OrderError(
            "INVALID_ID",
            `Invalid ${fieldName}.`,
            400
        );
    }

    return Number(value);
}

// ======================================================
// 3. TRANSACTION MANAGEMENT
// ======================================================


// ==================================================
// UNCERTAIN DATABASE COMMIT ERROR
// ==================================================

class UncertainCommitError extends Error {

    constructor(cause) {

        super(

            "The database transaction outcome could not be confirmed.",

            { cause }

        );

        this.name = "UncertainCommitError";

        this.code = "DATABASE_COMMIT_UNCERTAIN";

        this.status = 503;

        this.commitOutcome = "unknown";

        this.recoveryRequired = true;

        this.safeToRetryAutomatically = false;

    }

}


// ==================================================
// UNCERTAIN COMMIT CLASSIFICATION
// ==================================================

function isUncertainCommitError(error) {

    return error instanceof UncertainCommitError;

}


async function runTransaction(pool, operation) {

    if (
        !pool ||
        typeof pool.connect !== "function" ||
        typeof operation !== "function"
    ) {

        throw new OrderError(
            "INVALID_TRANSACTION",
            "Invalid transaction configuration."
        );
    }

    const client = await pool.connect();

    let started = false;
    let discard = false;
    let commitAttempted = false;

    try {

        await client.query(
            "BEGIN ISOLATION LEVEL READ COMMITTED"
        );

        started = true;

        await client.query(
            "SET LOCAL lock_timeout = '5s'"
        );

        await client.query(
            "SET LOCAL statement_timeout = '15s'"
        );

        const result = await operation(client);

        // Track the uncertain COMMIT window.

        commitAttempted = true;

        const commitResult = await client.query("COMMIT");

        if (!commitResult || commitResult.command !== "COMMIT") {

            throw new Error(
                "Database COMMIT was not confirmed."
            );

        }

        commitAttempted = false;
        started = false;

        return result;

    } catch (error) {

        // COMMIT may have succeeded before its
        // acknowledgment was lost.
        // Never reuse an uncertain connection.

        if (commitAttempted) {

            discard = true;

            // Recovery must inspect durable evidence
            // using a fresh database connection.

            throw new UncertainCommitError(error);
        }

        if (started) {

            try {

                await client.query("ROLLBACK");

                started = false;

            } catch {

                discard = true;
            }

        } else {

            // BEGIN failed or its acknowledgment was lost.
            // Do not return a potentially unsafe connection.

            discard = true;
        }

        throw error;

    } finally {

        client.release(discard);
    }
}
// ======================================================
// 4. CUSTOMER-SAFE ORDER RESPONSE
// ======================================================

function serializeOrder(order) {

    if (!order || !isValidIntId(order.id)) {

        throw new OrderError(
            "INVALID_ORDER",
            "Invalid stored order."
        );
    }

    return {

        id: order.id,

        total_amount: order.total_amount,

        subtotal_amount: order.subtotal_amount,

        bundle_discount: order.bundle_discount,

        percentage_discount:
            order.percentage_discount,

        shipping_fee: order.shipping_fee,

        status: order.status,

        payment_status: order.payment_status,

        inventory_deducted:
            order.inventory_deducted,

        shipping_address:
            order.shipping_address,

        reservation_status:
            order.reservation_status,

        reserved_at:
            order.reserved_at,

        reservation_expires_at:
            order.reservation_expires_at,

        reservation_released_at:
            order.reservation_released_at,

        created_at: order.created_at
    };
}

// ======================================================
// 5. LOCK CUSTOMER-OWNED ORDER
// ======================================================

async function lockOrder(
    client,
    customerId,
    orderId
) {

    customerId = validateId(
        customerId,
        "customer ID"
    );

    orderId = validateId(
        orderId,
        "order ID"
    );

    const result = await client.query(
        `
        SELECT *
        FROM public.orders
        WHERE id = $1
          AND user_id = $2
        FOR UPDATE
        `,
        [orderId, customerId]
    );

    if (result.rows.length !== 1) {

        throw new OrderError(
            "ORDER_NOT_FOUND",
            "Order not found.",
            404
        );
    }

    return result.rows[0];
}

// ======================================================
// 6. LOAD PERSISTED ORDER ITEMS
// ======================================================

// Internal helper.
// Caller must first verify order ownership.

async function getOrderItems(client, orderId) {

    orderId = validateId(
        orderId,
        "order ID"
    );

    const result = await client.query(
        `
        SELECT
            oi.id,
            oi.plant_id,
            p.name,
            oi.quantity,
            oi.price,
            (oi.quantity * oi.price) AS subtotal
        FROM public.order_items oi
        JOIN public.plants p
            ON p.id = oi.plant_id
        WHERE oi.order_id = $1
        ORDER BY oi.plant_id ASC, oi.id ASC
        `,
        [orderId]
    );

    return result.rows;
}

// ======================================================
// 7. READ CART SNAPSHOT
// ======================================================

async function readCart(
    client,
    customerId,
    lock = false
) {

    const result = await client.query(
        `
        SELECT id, plant_id, quantity
        FROM public.cart_items
        WHERE user_id = $1
        ORDER BY plant_id ASC, id ASC
        ${lock ? "FOR UPDATE" : ""}
        `,
        [customerId]
    );

    return result.rows;
}

// ======================================================
// 8. VALIDATE CART SNAPSHOT
// ======================================================

function validateCart(items) {

    if (!Array.isArray(items) || !items.length) {

        throw new OrderError(
            "EMPTY_CART",
            "Cart is empty.",
            400
        );
    }

    const seen = new Set();

    for (const item of items) {

        if (
            !isValidIntId(item.id) ||
            !isValidIntId(item.plant_id) ||
            !isValidQuantity(item.quantity)
        ) {

            throw new OrderError(
                "INVALID_CART",
                "Invalid stored cart item."
            );
        }

        const plantId = Number(item.plant_id);

        if (seen.has(plantId)) {

            throw new OrderError(
                "DUPLICATE_CART_ITEM",
                "Duplicate cart item detected."
            );
        }

        seen.add(plantId);
    }

    return items;
}

// ======================================================
// 9. COMPARE CART SNAPSHOTS
// ======================================================

function sameCart(first, second) {

    if (first.length !== second.length) {
        return false;
    }

    return first.every((item, index) => {

        const other = second[index];

        return (
            Number(item.id) ===
                Number(other.id) &&

            Number(item.plant_id) ===
                Number(other.plant_id) &&

            Number(item.quantity) ===
                Number(other.quantity)
        );
    });
}

// ======================================================
// 10. BLOCK UNRESOLVED CHECKOUTS
// ======================================================

async function assertNoPendingCheckout(
    client,
    customerId
) {

    const result = await client.query(
        `
        SELECT id
        FROM public.orders
        WHERE user_id = $1
          AND (
              reservation_status = 'active'
              OR (
                  reservation_status = 'none'
                  AND (
                      status IS NOT DISTINCT FROM
                          'pending'
                      OR payment_status IS NOT
                          DISTINCT FROM 'pending'
                  )
              )
              OR status = 'inventory_issue'
          )
        LIMIT 1
        `,
        [customerId]
    );

    if (result.rows.length > 0) {

        throw new OrderError(
            "PENDING_CHECKOUT_EXISTS",
            "Resolve your existing checkout before creating another order.",
            409
        );
    }
}

// ======================================================
// 11. LOAD TRUSTED DATABASE PRICES
// ======================================================

async function loadPricedItems(client, cart) {

    const plantIds = cart.map(
        item => Number(item.plant_id)
    );

    // The caller already holds plant row locks.

    const result = await client.query(
        `
        SELECT id, price
        FROM public.plants
        WHERE id = ANY($1::integer[])
        ORDER BY id ASC
        `,
        [plantIds]
    );

    const prices = new Map(
        result.rows.map(
            plant => [
                Number(plant.id),
                plant.price
            ]
        )
    );

    return cart.map(item => {

        const plantId = Number(item.plant_id);

        if (!prices.has(plantId)) {

            throw new OrderError(
                "PLANT_NOT_FOUND",
                "A cart plant is unavailable.",
                409
            );
        }

        return {

            plant_id: plantId,

            quantity: Number(item.quantity),

            price: prices.get(plantId)
        };
    });
}

// ======================================================
// 12. CREATE RESERVED ORDER
// ======================================================

async function createOrder(
    pool,
    customerId,
    idempotencyKey,
    body
) {

    customerId = validateId(
        customerId,
        "customer ID"
    );

    return runTransaction(
        pool,
        async client => {

            // ------------------------------------------
            // A. VALIDATE AND SERIALIZE CHECKOUT
            // ------------------------------------------

            const prepared = await prepareCheckout(
                client,
                customerId,
                idempotencyKey,
                body
            );

            // ------------------------------------------
            // B. IDEMPOTENT REPLAY
            // ------------------------------------------

            if (prepared.replayed) {

                const existing = await lockOrder(
                    client,
                    customerId,
                    prepared.existing_order.id
                );

                const items = await getOrderItems(
                    client,
                    existing.id
                );

                return {

                    replayed: true,

                    order: serializeOrder(existing),

                    items
                };
            }

            // ------------------------------------------
            // C. BLOCK UNRESOLVED ORDERS
            // ------------------------------------------

            await assertNoPendingCheckout(
                client,
                customerId
            );

            // ------------------------------------------
            // D. READ INITIAL CART
            // ------------------------------------------

            const initialCart = validateCart(
                await readCart(
                    client,
                    customerId
                )
            );

            // ------------------------------------------
            // E. LOCK PLANTS BEFORE CART ROWS
            // ------------------------------------------

            await lockInventory(
                client,
                initialCart
            );

            // ------------------------------------------
            // F. LOCK AND REVALIDATE CART
            // ------------------------------------------

            const lockedCart = await readCart(
                client,
                customerId,
                true
            );

            if (
                !sameCart(
                    initialCart,
                    lockedCart
                )
            ) {

                throw new OrderError(
                    "CART_CHANGED",
                    "Your cart changed during checkout. Please retry.",
                    409
                );
            }

            validateCart(lockedCart);

            // ------------------------------------------
            // G. TRUSTED PRICING
            // ------------------------------------------

            const items = await loadPricedItems(
                client,
                lockedCart
            );

            let pricing;

            try {

                pricing = calculatePricing(items);

            } catch {

                throw new OrderError(
                    "PRICING_FAILED",
                    "Unable to calculate order pricing."
                );
            }

            // ------------------------------------------
            // H. RESERVE INVENTORY
            // ------------------------------------------

            await reserveInventory(
                client,
                items
            );

            // ------------------------------------------
            // I. INSERT ORDER
            // ------------------------------------------

            const result = await client.query(
                `
                INSERT INTO public.orders (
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
                    reservation_expires_at
                )
                VALUES (
                    $1, $2, $3, $4,
                    $5, $6, $7,
                    'pending',
                    'pending',
                    FALSE,
                    $8,
                    $9,
                    'active',
                    statement_timestamp(),
                    statement_timestamp() +
                        make_interval(mins => $10::integer)
                )
                RETURNING *
                `,
                [
                    customerId,
                    pricing.total_amount,
                    pricing.subtotal_amount,
                    pricing.bundle_discount,
                    pricing.percentage_discount,
                    pricing.shipping_fee,
                    prepared.shipping_address,
                    prepared.idempotency_key,
                    prepared.checkout_fingerprint,
                    DEFAULT_RESERVATION_MINUTES
                ]
            );

            if (result.rows.length !== 1) {

                throw new OrderError(
                    "ORDER_CREATION_FAILED",
                    "Unable to create order."
                );
            }

            const order = result.rows[0];

            // ------------------------------------------
            // J. PERSIST ORDER ITEM SNAPSHOT
            // ------------------------------------------

            for (const item of items) {

                const inserted = await client.query(
                    `
                    INSERT INTO public.order_items (
                        order_id,
                        plant_id,
                        quantity,
                        price
                    )
                    VALUES ($1, $2, $3, $4)
                    `,
                    [
                        order.id,
                        item.plant_id,
                        item.quantity,
                        item.price
                    ]
                );

                if (inserted.rowCount !== 1) {

                    throw new OrderError(
                        "ORDER_ITEM_CREATION_FAILED",
                        "Unable to save order item."
                    );
                }
            }

            // ------------------------------------------
            // K. RETURN SANITIZED RESPONSE
            // ------------------------------------------

            const persistedItems =
                await getOrderItems(
                    client,
                    order.id
                );

            return {

                replayed: false,

                order: serializeOrder(order),

                items: persistedItems
            };

            // runTransaction commits automatically.
            // Any error rolls back the reservation,
            // order and order items together.
        }
    );
}

// ======================================================
// 13. GET CUSTOMER ORDER DETAILS
// ======================================================

async function getOrder(
    pool,
    customerId,
    orderId
) {

    return runTransaction(
        pool,
        async client => {

            const order = await lockOrder(
                client,
                customerId,
                orderId
            );

            const items = await getOrderItems(
                client,
                order.id
            );

            return {

                order: serializeOrder(order),

                items
            };
        }
    );
}

// ======================================================
// 14. EXPORTS
// ======================================================

module.exports = {

    OrderError,

    UncertainCommitError,

    isUncertainCommitError,

    runTransaction,

    serializeOrder,

    lockOrder,

    getOrderItems,

    createOrder,

    getOrder
};
