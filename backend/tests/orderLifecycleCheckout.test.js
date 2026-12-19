
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");

const {
    createOrder
} = require("../utils/orderLifecycle");

const {
    createCheckoutFingerprint
} = require("../utils/checkoutIdempotency");

// ======================================================
// 1. TEST CONFIGURATION
// ======================================================

const CUSTOMER_ID = 10;
const CHECKOUT_KEY = "synthetic_checkout_key";

const BODY = {
    shipping_address: "Synthetic test address"
};

const FINGERPRINT = createCheckoutFingerprint(
    CUSTOMER_ID,
    BODY
);

// ======================================================
// 2. MOCK DATABASE
// ======================================================

function createDatabase(options = {}) {

    const queries = [];
    const releases = [];

    let cartReads = 0;

    const cart = options.cart ?? [
        {
            id: 1,
            plant_id: 1,
            quantity: 4
        }
    ];

    const plant = {
        id: 1,
        name: "Test Monstera",
        price: "499.00",
        stock: 10,
        reserved_stock: 0,
        is_active: true,
        ...options.plant
    };

    const order = {
        id: 100,
        user_id: CUSTOMER_ID,
        total_amount: "1199.00",
        subtotal_amount: "1996.00",
        bundle_discount: "797.00",
        percentage_discount: "0.00",
        shipping_fee: "0.00",
        shipping_address: BODY.shipping_address,
        status: "pending",
        payment_status: "pending",
        inventory_deducted: false,
        reservation_status: "active",
        idempotency_key: CHECKOUT_KEY,
        checkout_fingerprint: FINGERPRINT,
        razorpay_order_id: null,
        razorpay_payment_id: null,
        razorpay_signature: null,
        reserved_at: new Date(),
        reservation_expires_at: new Date(
            Date.now() + 900000
        ),
        reservation_released_at: null,
        created_at: new Date(),
        ...options.order
    };

    const items = [
        {
            id: 1,
            plant_id: 1,
            name: "Test Monstera",
            quantity: 4,
            price: "499.00",
            subtotal: "1996.00"
        }
    ];

    function response(rows = []) {

        return {
            rows,
            rowCount: rows.length
        };
    }

    const client = {

        async query(sql, params = []) {

            const normalized = sql
                .replace(/\s+/g, " ")
                .trim();

            queries.push({
                sql: normalized,
                params
            });

            // Optional failure injection.

            if (
                options.failAt &&
                normalized.includes(options.failAt)
            ) {
                throw new Error(
                    "Injected database failure"
                );
            }

            // Transaction commands.
        // Transaction commands.
            // Transaction commands.

            if (normalized === "COMMIT") {

                return {
                    ...response(),
                    command: "COMMIT"
                };
            }

            if (
                normalized.startsWith("BEGIN") ||
                normalized.startsWith("SET LOCAL") ||
                normalized === "ROLLBACK"
            ) {
                return response();
            }

            // Customer advisory lock.

            if (
                normalized.includes(
                    "pg_advisory_xact_lock"
                )
            ) {
                return response();
            }

            // Existing checkout lookup.

            if (
                normalized.includes("FROM public.orders") &&
                normalized.includes("idempotency_key =")
            ) {
                return response(
                    options.existing ? [order] : []
                );
            }

            // Customer-owned order lock.

            if (
                normalized.includes("FROM public.orders") &&
                normalized.includes("WHERE id = $1")
            ) {
                return response([order]);
            }

            // Unresolved checkout check.

            if (
                normalized.includes("FROM public.orders") &&
                normalized.includes("LIMIT 1")
            ) {
                return response(
                    options.pending ? [{ id: 99 }] : []
                );
            }

            // Cart snapshot.

            if (
                normalized.includes(
                    "FROM public.cart_items"
                )
            ) {

                cartReads++;

                if (
                    cartReads > 1 &&
                    options.changedCart
                ) {
                    return response(
                        options.changedCart
                    );
                }

                return response(cart);
            }

            // Inventory row locking.

            if (
                normalized.includes("FROM public.plants") &&
                normalized.includes("FOR UPDATE")
            ) {
                return response(
                    options.missingPlant
                        ? []
                        : [plant]
                );
            }

            // Trusted pricing.

            if (
                normalized.includes(
                    "SELECT id, price"
                ) &&
                normalized.includes("FROM public.plants")
            ) {
                return response([
                    {
                        id: plant.id,
                        price: plant.price
                    }
                ]);
            }

            // Reserve inventory.

            if (
                normalized.startsWith(
                    "UPDATE public.plants"
                )
            ) {

                if (options.reservationFailure) {
                    return response();
                }

                return response([
                    {
                        id: plant.id,
                        stock: plant.stock,
                        reserved_stock:
                            plant.reserved_stock +
                            Number(params[0])
                    }
                ]);
            }

            // Insert order.

            if (
                normalized.startsWith(
                    "INSERT INTO public.orders"
                )
            ) {
                return response(
                    options.orderInsertFailure
                        ? []
                        : [order]
                );
            }

            // Insert order items.

            if (
                normalized.startsWith(
                    "INSERT INTO public.order_items"
                )
            ) {
                return {
                    rows: [],
                    rowCount:
                        options.itemInsertFailure
                            ? 0
                            : 1
                };
            }

            // Retrieve persisted order items.

            if (
                normalized.includes(
                    "FROM public.order_items"
                )
            ) {
                return response(items);
            }

            throw new Error(
                `Unexpected SQL: ${normalized}`
            );
        },

        release(discard) {
            releases.push(discard);
        }
    };

    return {
        queries,
        releases,

        pool: {
            async connect() {
                return client;
            }
        }
    };
}

// ======================================================
// 3. SHARED ASSERTIONS
// ======================================================

function countQueries(db, pattern) {

    return db.queries.filter(query => {

        if (
            pattern === "COMMIT" ||
            pattern === "ROLLBACK"
        ) {
            return query.sql === pattern;
        }

        return query.sql.includes(pattern);

    }).length;
}

function assertCommitted(db) {

    assert.equal(
        db.queries.at(-1).sql,
        "COMMIT"
    );

    assert.equal(
        countQueries(db, "ROLLBACK"),
        0
    );

    assert.deepEqual(db.releases, [false]);
}

function assertRolledBack(db) {

    assert.equal(
        db.queries.at(-1).sql,
        "ROLLBACK"
    );

    assert.equal(
        countQueries(db, "COMMIT"),
        0
    );

    assert.deepEqual(db.releases, [false]);
}

function checkout(db, body = BODY) {

    return createOrder(
        db.pool,
        CUSTOMER_ID,
        CHECKOUT_KEY,
        body
    );
}

// ======================================================
// 4. SUCCESSFUL CHECKOUT
// ======================================================

test("OC01: creates a reserved order", async () => {

    const db = createDatabase();

    const result = await checkout(db);

    assert.equal(result.replayed, false);
    assert.equal(result.order.id, 100);
    assert.equal(
        result.order.reservation_status,
        "active"
    );

    assert.equal(
        result.order.payment_status,
        "pending"
    );

    assert.equal(result.items.length, 1);

    assertCommitted(db);
});

test("OC02: calculates trusted bundle pricing", async () => {

    const db = createDatabase();

    await checkout(db);

    const insert = db.queries.find(
        q => q.sql.startsWith(
            "INSERT INTO public.orders"
        )
    );

    assert.deepEqual(
        insert.params.slice(0, 7),
        [
            CUSTOMER_ID,
            "1199.00",
            "1996.00",
            "797.00",
            "0.00",
            "0.00",
            BODY.shipping_address
        ]
    );
});

test("OC03: persists checkout identity", async () => {

    const db = createDatabase();

    await checkout(db);

    const insert = db.queries.find(
        q => q.sql.startsWith(
            "INSERT INTO public.orders"
        )
    );

    assert.equal(insert.params[7], CHECKOUT_KEY);
    assert.equal(insert.params[8], FINGERPRINT);
    assert.equal(insert.params[9], 15);
});

test("OC04: reserves correct plant quantity", async () => {

    const db = createDatabase();

    await checkout(db);

    const update = db.queries.find(
        q => q.sql.startsWith(
            "UPDATE public.plants"
        )
    );

    assert.deepEqual(update.params, [4, 1]);
});

test("OC05: persists original item price", async () => {

    const db = createDatabase();

    await checkout(db);

    const insert = db.queries.find(
        q => q.sql.startsWith(
            "INSERT INTO public.order_items"
        )
    );

    assert.deepEqual(
        insert.params,
        [100, 1, 4, "499.00"]
    );
});

test("OC06: does not delete cart during checkout", async () => {

    const db = createDatabase();

    await checkout(db);

    assert.equal(
        countQueries(
            db,
            "DELETE FROM public.cart_items"
        ),
        0
    );
});

test("OC07: locks inventory before cart rows", async () => {

    const db = createDatabase();

    await checkout(db);

    const plantLock = db.queries.findIndex(
        q =>
            q.sql.includes("FROM public.plants") &&
            q.sql.includes("FOR UPDATE")
    );

    const cartLock = db.queries.findIndex(
        q =>
            q.sql.includes("FROM public.cart_items") &&
            q.sql.includes("FOR UPDATE")
    );

    assert.ok(plantLock >= 0);
    assert.ok(cartLock > plantLock);
});

test("OC08: acquires customer lock before inventory", async () => {

    const db = createDatabase();

    await checkout(db);

    const customerLock = db.queries.findIndex(
        q => q.sql.includes(
            "pg_advisory_xact_lock"
        )
    );

    const plantLock = db.queries.findIndex(
        q =>
            q.sql.includes("FROM public.plants") &&
            q.sql.includes("FOR UPDATE")
    );

    assert.ok(customerLock >= 0);
    assert.ok(plantLock > customerLock);
});

test("OC09: reserves inventory before order insertion", async () => {

    const db = createDatabase();

    await checkout(db);

    const reservation = db.queries.findIndex(
        q => q.sql.startsWith(
            "UPDATE public.plants"
        )
    );

    const order = db.queries.findIndex(
        q => q.sql.startsWith(
            "INSERT INTO public.orders"
        )
    );

    assert.ok(reservation >= 0);
    assert.ok(order > reservation);
});

test("OC10: excludes internal checkout fields", async () => {

    const db = createDatabase();

    const result = await checkout(db);

    for (const field of [
        "user_id",
        "idempotency_key",
        "checkout_fingerprint",
        "razorpay_order_id",
        "razorpay_payment_id",
        "razorpay_signature"
    ]) {

        assert.equal(
            Object.hasOwn(result.order, field),
            false
        );
    }
});

// ======================================================
// 5. IDEMPOTENT REPLAY
// ======================================================

test("OC11: replays an existing checkout", async () => {

    const db = createDatabase({
        existing: true
    });

    const result = await checkout(db);

    assert.equal(result.replayed, true);
    assert.equal(result.order.id, 100);

    assertCommitted(db);
});

test("OC12: replay does not reserve inventory again", async () => {

    const db = createDatabase({
        existing: true
    });

    await checkout(db);

    assert.equal(
        countQueries(db, "UPDATE public.plants"),
        0
    );

    assert.equal(
        countQueries(db, "INSERT INTO public.orders"),
        0
    );
});

test("OC13: replay does not depend on current cart", async () => {

    const db = createDatabase({
        existing: true,
        cart: []
    });

    const result = await checkout(db);

    assert.equal(result.replayed, true);

    assert.equal(
        countQueries(db, "FROM public.cart_items"),
        0
    );
});

test("OC14: rejects conflicting checkout payload", async () => {

    const db = createDatabase({
        existing: true
    });

    await assert.rejects(
        checkout(db, {
            shipping_address: "Different address"
        }),
        { code: "IDEMPOTENCY_CONFLICT" }
    );

    assertRolledBack(db);
});

test("OC15: replays normalized shipping address", async () => {

    const db = createDatabase({
        existing: true
    });

    const result = await checkout(db, {
        shipping_address:
            "  Synthetic test address  "
    });

    assert.equal(result.replayed, true);
});

test("OC16: replays consumed order without stock changes", async () => {

    const db = createDatabase({
        existing: true,
        order: {
            status: "confirmed",
            payment_status: "paid",
            reservation_status: "consumed",
            inventory_deducted: true
        }
    });

    const result = await checkout(db);

    assert.equal(result.replayed, true);

    assert.equal(
        result.order.reservation_status,
        "consumed"
    );

    assert.equal(
        countQueries(db, "UPDATE public.plants"),
        0
    );
});

test("OC17: replays released order without reserving again", async () => {

    const db = createDatabase({
        existing: true,
        order: {
            status: "cancelled",
            reservation_status: "released"
        }
    });

    const result = await checkout(db);

    assert.equal(result.replayed, true);

    assert.equal(
        result.order.reservation_status,
        "released"
    );

    assert.equal(
        countQueries(db, "UPDATE public.plants"),
        0
    );
});

// ======================================================
// 6. BUSINESS RULE VALIDATION
// ======================================================

test("OC18: blocks unresolved checkout", async () => {

    const db = createDatabase({
        pending: true
    });

    await assert.rejects(
        checkout(db),
        {
            code: "PENDING_CHECKOUT_EXISTS",
            status: 409
        }
    );

    assertRolledBack(db);
});

test("OC19: rejects empty cart", async () => {

    const db = createDatabase({
        cart: []
    });

    await assert.rejects(
        checkout(db),
        { code: "EMPTY_CART" }
    );

    assertRolledBack(db);
});

test("OC20: rejects invalid stored quantity", async () => {

    const db = createDatabase({
        cart: [
            {
                id: 1,
                plant_id: 1,
                quantity: 0
            }
        ]
    });

    await assert.rejects(
        checkout(db),
        { code: "INVALID_CART" }
    );

    assertRolledBack(db);
});

test("OC21: rejects duplicate cart plant", async () => {

    const db = createDatabase({
        cart: [
            {
                id: 1,
                plant_id: 1,
                quantity: 2
            },
            {
                id: 2,
                plant_id: 1,
                quantity: 2
            }
        ]
    });

    await assert.rejects(
        checkout(db),
        { code: "DUPLICATE_CART_ITEM" }
    );

    assertRolledBack(db);
});

test("OC22: detects changed cart quantity", async () => {

    const db = createDatabase({
        changedCart: [
            {
                id: 1,
                plant_id: 1,
                quantity: 5
            }
        ]
    });

    await assert.rejects(
        checkout(db),
        { code: "CART_CHANGED" }
    );

    assertRolledBack(db);
});

test("OC23: detects removed cart item", async () => {

    const db = createDatabase({
        changedCart: []
    });

    await assert.rejects(
        checkout(db),
        { code: "CART_CHANGED" }
    );

    assertRolledBack(db);
});

test("OC24: rejects archived plant", async () => {

    const db = createDatabase({
        plant: {
            is_active: false
        }
    });

    await assert.rejects(
        checkout(db),
        { code: "PLANT_UNAVAILABLE" }
    );

    assertRolledBack(db);
});

test("OC25: rejects insufficient available inventory", async () => {

    const db = createDatabase({
        plant: {
            stock: 10,
            reserved_stock: 8
        }
    });

    await assert.rejects(
        checkout(db),
        { code: "INSUFFICIENT_STOCK" }
    );

    assertRolledBack(db);
});

test("OC26: rejects missing plant", async () => {

    const db = createDatabase({
        missingPlant: true
    });

    await assert.rejects(
        checkout(db),
        { code: "PLANT_NOT_FOUND" }
    );

    assertRolledBack(db);
});

test("OC27: rejects invalid database price", async () => {

    const db = createDatabase({
        plant: {
            price: "-499.00"
        }
    });

    await assert.rejects(
        checkout(db),
        { code: "PRICING_FAILED" }
    );

    assertRolledBack(db);
});

// ======================================================
// 7. ATOMIC FAILURE HANDLING
// ======================================================

test("OC28: rolls back failed reservation", async () => {

    const db = createDatabase({
        reservationFailure: true
    });

    await assert.rejects(
        checkout(db),
        { code: "RESERVATION_FAILED" }
    );

    assertRolledBack(db);
});

test("OC29: rolls back failed order insertion", async () => {

    const db = createDatabase({
        orderInsertFailure: true
    });

    await assert.rejects(
        checkout(db),
        { code: "ORDER_CREATION_FAILED" }
    );

    assertRolledBack(db);
});

test("OC30: rolls back failed item insertion", async () => {

    const db = createDatabase({
        itemInsertFailure: true
    });

    await assert.rejects(
        checkout(db),
        { code: "ORDER_ITEM_CREATION_FAILED" }
    );

    assertRolledBack(db);
});

test("OC31: rolls back database inventory failure", async () => {

    const db = createDatabase({
        failAt: "UPDATE public.plants"
    });

    await assert.rejects(
        checkout(db),
        /Injected database failure/
    );

    assertRolledBack(db);
});

test("OC32: rolls back database order failure", async () => {

    const db = createDatabase({
        failAt: "INSERT INTO public.orders"
    });

    await assert.rejects(
        checkout(db),
        /Injected database failure/
    );

    assertRolledBack(db);
});

test("OC33: rolls back database order item failure", async () => {

    const db = createDatabase({
        failAt: "INSERT INTO public.order_items"
    });

    await assert.rejects(
        checkout(db),
        /Injected database failure/
    );

    assertRolledBack(db);
});

test("OC34: rolls back failed final item retrieval", async () => {

    const db = createDatabase({
        failAt: "FROM public.order_items"
    });

    await assert.rejects(
        checkout(db),
        /Injected database failure/
    );

    assertRolledBack(db);
});

test("OC35: stops when advisory lock fails", async () => {

    const db = createDatabase({
        failAt: "pg_advisory_xact_lock"
    });

    await assert.rejects(
        checkout(db),
        /Injected database failure/
    );

    assert.equal(
        countQueries(db, "UPDATE public.plants"),
        0
    );

    assertRolledBack(db);
});
