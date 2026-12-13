
"use strict";

const {
    test,
    before,
    after,
    beforeEach,
    afterEach
} = require("node:test");

const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { Pool } = require("pg");

const {
    validateTestConfig,
    verifyTestDatabase
} = require("../utils/integrationDbSafety");

const {
    createOrder,
    getOrder
} = require("../utils/orderLifecycle");

const {
    assertReservationConsistency
} = require("../utils/inventoryReservation");

// ======================================================
// 1. SAFETY CONFIGURATION
// ======================================================

if (
    process.env.NODE_ENV !== "test" ||
    process.env.RUN_REAL_INTEGRATION !== "yes"
) {
    throw new Error(
        "Explicit integration test authorization required."
    );
}

if (process.env.DATABASE_URL) {
    throw new Error(
        "DATABASE_URL must not be configured."
    );
}

if (!process.env.INTEGRATION_DB_PASSWORD) {
    throw new Error(
        "Integration database password required."
    );
}

const config = {
    host: "127.0.0.1",
    port: 5432,
    database: "plant_park_integration_test",
    user: "postgres",
    password: process.env.INTEGRATION_DB_PASSWORD,
    ssl: false,
    max: 5,
    connectionTimeoutMillis: 5000
};

validateTestConfig(config);

const pool = new Pool(config);

const runPrefix =
    "lifecycle_" +
    randomUUID().replace(/-/g, "") +
    "_";

const BODY = {
    shipping_address:
        "Synthetic lifecycle integration address"
};

let guard;
let ready = false;

let customerA;
let customerB;

let monstera;
let snake;
let archived;

const customerIds = [];

// ======================================================
// 2. GUARDED DATABASE CONNECTIONS
// ======================================================

const safePool = {

    async connect() {

        const client = await pool.connect();

        try {

            await verifyTestDatabase(client);

            return client;

        } catch (error) {

            client.release(true);

            throw error;
        }
    }
};

async function query(sql, params = []) {

    const client = await safePool.connect();

    try {

        return await client.query(sql, params);

    } finally {

        client.release();
    }
}

async function transaction(operation) {

    const client = await safePool.connect();

    let discard = false;

    try {

        await client.query("BEGIN");

        const result = await operation(client);

        await client.query("COMMIT");

        return result;

    } catch (error) {

        try {

            await client.query("ROLLBACK");

        } catch {

            discard = true;
        }

        throw error;

    } finally {

        client.release(discard);
    }
}

// ======================================================
// 3. TEST HELPERS
// ======================================================

function newKey() {

    return runPrefix + randomUUID();
}

async function addCart(
    customerId,
    plantId,
    quantity
) {

    await query(
        `
        INSERT INTO public.cart_items (
            user_id,
            plant_id,
            quantity
        )
        VALUES ($1, $2, $3)
        `,
        [customerId, plantId, quantity]
    );
}

async function checkout(
    customerId,
    key = newKey(),
    body = BODY,
    database = safePool
) {

    return createOrder(
        database,
        customerId,
        key,
        body
    );
}

async function inventory(plantId) {

    const result = await query(
        `
        SELECT
            stock,
            reserved_stock,
            stock - reserved_stock
                AS available_stock
        FROM public.plants
        WHERE id = $1
        `,
        [plantId]
    );

    assert.equal(result.rows.length, 1);

    return result.rows[0];
}

async function counts() {

    const result = await query(
        `
        SELECT
            (
                SELECT COUNT(*)::integer
                FROM public.orders
            ) AS orders,

            (
                SELECT COUNT(*)::integer
                FROM public.order_items
            ) AS items,

            (
                SELECT COUNT(*)::integer
                FROM public.cart_items
            ) AS carts,

            (
                SELECT COUNT(*)::integer
                FROM public.favorites
            ) AS favorites,

            (
                SELECT COALESCE(
                    SUM(reserved_stock), 0
                )::integer
                FROM public.plants
            ) AS reserved
        `
    );

    return result.rows[0];
}

async function checkConsistency() {

    const client = await safePool.connect();

    try {

        await assertReservationConsistency(
            client
        );

    } finally {

        client.release();
    }
}

// ======================================================
// 4. GUARDED CLEANUP
// ======================================================

// Only removes synthetic orders belonging to this run.
// Reservation counters are adjusted using persisted items.

async function cleanup() {

    if (!ready) {
        return;
    }

    await transaction(async client => {

        const orders = await client.query(
            `
            SELECT id, reservation_status
            FROM public.orders
            WHERE LEFT(
                idempotency_key,
                LENGTH($1)
            ) = $1
              AND user_id = ANY($2::integer[])
            ORDER BY id
            FOR UPDATE
            `,
            [runPrefix, customerIds]
        );

        for (const order of orders.rows) {

            assert.equal(
                order.reservation_status,
                "active",
                "Unexpected reservation state during cleanup"
            );

            const items = await client.query(
                `
                SELECT
                    plant_id,
                    SUM(quantity)::integer
                        AS quantity
                FROM public.order_items
                WHERE order_id = $1
                GROUP BY plant_id
                ORDER BY plant_id
                `,
                [order.id]
            );

            assert.ok(items.rows.length > 0);

            for (const item of items.rows) {

                const updated = await client.query(
                    `
                    UPDATE public.plants
                    SET reserved_stock =
                        reserved_stock - $1
                    WHERE id = $2
                      AND reserved_stock >= $1
                    `,
                    [
                        item.quantity,
                        item.plant_id
                    ]
                );

                assert.equal(
                    updated.rowCount,
                    1
                );
            }

            await client.query(
                `
                DELETE FROM public.order_items
                WHERE order_id = $1
                `,
                [order.id]
            );

            const deleted = await client.query(
                `
                DELETE FROM public.orders
                WHERE id = $1
                  AND user_id =
                      ANY($2::integer[])
                  AND LEFT(
                      idempotency_key,
                      LENGTH($3)
                  ) = $3
                `,
                [
                    order.id,
                    customerIds,
                    runPrefix
                ]
            );

            assert.equal(deleted.rowCount, 1);
        }

        await client.query(
            `
            DELETE FROM public.cart_items
            WHERE user_id =
                ANY($1::integer[])
            `,
            [customerIds]
        );

        await assertReservationConsistency(
            client
        );
    });
}

// ======================================================
// 5. BEFORE ALL TESTS
// ======================================================

before(async () => {

    guard = await safePool.connect();

    const lock = await guard.query(
        `
        SELECT pg_try_advisory_lock(
            20261206,
            104
        ) AS acquired
        `
    );

    assert.equal(
        lock.rows[0].acquired,
        true,
        "Another integration suite is running"
    );

    const users = await query(
        `
        SELECT id, email
        FROM public.users
        ORDER BY email
        `
    );

    assert.deepEqual(
        users.rows.map(user => user.email),
        [
            "customer-a@example.test",
            "customer-b@example.test"
        ]
    );

    customerA = users.rows[0].id;
    customerB = users.rows[1].id;

    customerIds.push(customerA, customerB);

    const plants = await query(
        `
        SELECT
            id,
            name,
            price,
            stock,
            reserved_stock,
            is_active
        FROM public.plants
        ORDER BY id
        `
    );

    assert.equal(plants.rows.length, 3);

    monstera = plants.rows.find(
        p => p.name === "Test Monstera"
    );

    snake = plants.rows.find(
        p => p.name === "Test Snake Plant"
    );

    archived = plants.rows.find(
        p => p.name === "Test Archived Plant"
    );

    assert.ok(monstera && snake && archived);

    assert.equal(monstera.price, "499.00");
    assert.equal(monstera.stock, 10);
    assert.equal(monstera.is_active, true);

    assert.equal(snake.stock, 0);
    assert.equal(snake.is_active, true);

    assert.equal(archived.stock, 5);
    assert.equal(archived.is_active, false);

    assert.deepEqual(
        await counts(),
        {
            orders: 0,
            items: 0,
            carts: 0,
            favorites: 0,
            reserved: 0
        }
    );

    await checkConsistency();

    ready = true;
});

// ======================================================
// 6. TEST ISOLATION
// ======================================================

beforeEach(async () => {

    assert.equal(ready, true);

    assert.deepEqual(
        await counts(),
        {
            orders: 0,
            items: 0,
            carts: 0,
            favorites: 0,
            reserved: 0
        }
    );
});

afterEach(async () => {

    await cleanup();
});

// ======================================================
// 7. SUCCESSFUL CHECKOUT
// ======================================================

test("LR01: creates actual reserved order", async () => {

    await addCart(
        customerA,
        monstera.id,
        4
    );

    const result = await checkout(customerA);

    assert.equal(result.replayed, false);
    assert.equal(
        result.order.total_amount,
        "1199.00"
    );

    assert.equal(
        result.order.reservation_status,
        "active"
    );

    assert.equal(
        result.order.payment_status,
        "pending"
    );

    assert.equal(result.items.length, 1);
    assert.equal(result.items[0].quantity, 4);

    assert.deepEqual(
        await inventory(monstera.id),
        {
            stock: 10,
            reserved_stock: 4,
            available_stock: 6
        }
    );

    await checkConsistency();
});

test("LR02: persists trusted pricing", async () => {

    await addCart(
        customerA,
        monstera.id,
        4
    );

    const result = await checkout(customerA);

    const stored = await query(
        `
        SELECT
            total_amount,
            subtotal_amount,
            bundle_discount,
            percentage_discount,
            shipping_fee
        FROM public.orders
        WHERE id = $1
        `,
        [result.order.id]
    );

    assert.deepEqual(
        stored.rows[0],
        {
            total_amount: "1199.00",
            subtotal_amount: "1996.00",
            bundle_discount: "797.00",
            percentage_discount: "0.00",
            shipping_fee: "0.00"
        }
    );
});

test("LR03: preserves cart until payment", async () => {

    await addCart(
        customerA,
        monstera.id,
        2
    );

    await checkout(customerA);

    const result = await query(
        `
        SELECT quantity
        FROM public.cart_items
        WHERE user_id = $1
          AND plant_id = $2
        `,
        [customerA, monstera.id]
    );

    assert.equal(result.rows.length, 1);
    assert.equal(result.rows[0].quantity, 2);
});

test("LR04: persists reservation expiry", async () => {

    await addCart(
        customerA,
        monstera.id,
        1
    );

    const result = await checkout(customerA);

    const duration =
        new Date(
            result.order.reservation_expires_at
        ).getTime() -
        new Date(
            result.order.reserved_at
        ).getTime();

    assert.equal(duration, 15 * 60 * 1000);
});

// ======================================================
// 8. IDEMPOTENT REPLAY
// ======================================================

test("LR05: same key returns original order", async () => {

    await addCart(
        customerA,
        monstera.id,
        4
    );

    const key = newKey();

    const first = await checkout(
        customerA,
        key
    );

    const second = await checkout(
        customerA,
        key
    );

    assert.equal(first.replayed, false);
    assert.equal(second.replayed, true);

    assert.equal(
        first.order.id,
        second.order.id
    );

    const state = await counts();

    assert.equal(state.orders, 1);
    assert.equal(state.items, 1);
    assert.equal(state.reserved, 4);
});

test("LR06: replay survives cart modification", async () => {

    await addCart(
        customerA,
        monstera.id,
        4
    );

    const key = newKey();

    const first = await checkout(
        customerA,
        key
    );

    await query(
        `
        UPDATE public.cart_items
        SET quantity = 2
        WHERE user_id = $1
          AND plant_id = $2
        `,
        [customerA, monstera.id]
    );

    const second = await checkout(
        customerA,
        key
    );

    assert.equal(second.replayed, true);

    assert.equal(
        first.order.id,
        second.order.id
    );

    assert.equal(
        second.items[0].quantity,
        4
    );

    assert.equal(
        (await inventory(monstera.id))
            .reserved_stock,
        4
    );
});

test("LR07: rejects conflicting checkout address", async () => {

    await addCart(
        customerA,
        monstera.id,
        2
    );

    const key = newKey();

    await checkout(customerA, key);

    await assert.rejects(
        checkout(
            customerA,
            key,
            {
                shipping_address:
                    "Different synthetic address"
            }
        ),
        { code: "IDEMPOTENCY_CONFLICT" }
    );

    assert.equal((await counts()).orders, 1);
    assert.equal((await counts()).reserved, 2);
});

test("LR08: blocks second unresolved checkout", async () => {

    await addCart(
        customerA,
        monstera.id,
        2
    );

    await checkout(customerA);

    await assert.rejects(
        checkout(customerA),
        { code: "PENDING_CHECKOUT_EXISTS" }
    );

    assert.equal((await counts()).orders, 1);
    assert.equal((await counts()).reserved, 2);
});

// ======================================================
// 9. INVENTORY VALIDATION
// ======================================================

test("LR09: rejects empty cart", async () => {

    await assert.rejects(
        checkout(customerA),
        { code: "EMPTY_CART" }
    );

    assert.equal((await counts()).orders, 0);
    assert.equal((await counts()).reserved, 0);
});

test("LR10: rejects out-of-stock plant", async () => {

    await addCart(
        customerA,
        snake.id,
        1
    );

    await assert.rejects(
        checkout(customerA),
        { code: "INSUFFICIENT_STOCK" }
    );

    assert.equal((await counts()).orders, 0);
    assert.equal((await counts()).reserved, 0);
});

test("LR11: rejects archived plant", async () => {

    await addCart(
        customerA,
        archived.id,
        1
    );

    await assert.rejects(
        checkout(customerA),
        { code: "PLANT_UNAVAILABLE" }
    );

    assert.equal((await counts()).orders, 0);
    assert.equal((await counts()).reserved, 0);
});

test("LR12: rejects quantity exceeding stock", async () => {

    await addCart(
        customerA,
        monstera.id,
        11
    );

    await assert.rejects(
        checkout(customerA),
        { code: "INSUFFICIENT_STOCK" }
    );

    assert.deepEqual(
        await inventory(monstera.id),
        {
            stock: 10,
            reserved_stock: 0,
            available_stock: 10
        }
    );
});

test("LR13: rejects mixed cart atomically", async () => {

    await addCart(
        customerA,
        monstera.id,
        3
    );

    await addCart(
        customerA,
        snake.id,
        1
    );

    await assert.rejects(
        checkout(customerA),
        { code: "INSUFFICIENT_STOCK" }
    );

    assert.equal((await counts()).orders, 0);
    assert.equal((await counts()).items, 0);
    assert.equal((await counts()).reserved, 0);
});

// ======================================================
// 10. CUSTOMER OWNERSHIP
// ======================================================

test("LR14: retrieves customer-owned order", async () => {

    await addCart(
        customerA,
        monstera.id,
        2
    );

    const created = await checkout(customerA);

    const result = await getOrder(
        safePool,
        customerA,
        created.order.id
    );

    assert.equal(
        result.order.id,
        created.order.id
    );

    assert.equal(result.items.length, 1);

    assert.equal(
        Object.hasOwn(
            result.order,
            "checkout_fingerprint"
        ),
        false
    );
});

test("LR15: rejects foreign-owned order", async () => {

    await addCart(
        customerA,
        monstera.id,
        2
    );

    const created = await checkout(customerA);

    await assert.rejects(
        getOrder(
            safePool,
            customerB,
            created.order.id
        ),
        {
            code: "ORDER_NOT_FOUND",
            status: 404
        }
    );
});

// ======================================================
// 11. CONCURRENT CHECKOUTS
// ======================================================

test("LR16: concurrent identical checkout creates one order", async () => {

    await addCart(
        customerA,
        monstera.id,
        4
    );

    const key = newKey();

    const results = await Promise.all([
        checkout(customerA, key),
        checkout(customerA, key)
    ]);

    assert.equal(
        results[0].order.id,
        results[1].order.id
    );

    assert.equal(
        results.filter(
            r => r.replayed
        ).length,
        1
    );

    assert.equal((await counts()).orders, 1);
    assert.equal((await counts()).reserved, 4);

    await checkConsistency();
});

test("LR17: concurrent customers reserve available stock", async () => {

    await addCart(
        customerA,
        monstera.id,
        3
    );

    await addCart(
        customerB,
        monstera.id,
        3
    );

    const results = await Promise.all([
        checkout(customerA),
        checkout(customerB)
    ]);

    assert.notEqual(
        results[0].order.id,
        results[1].order.id
    );

    assert.deepEqual(
        await inventory(monstera.id),
        {
            stock: 10,
            reserved_stock: 6,
            available_stock: 4
        }
    );

    await checkConsistency();
});

test("LR18: concurrent checkout prevents over-reservation", async () => {

    await addCart(
        customerA,
        monstera.id,
        6
    );

    await addCart(
        customerB,
        monstera.id,
        6
    );

    const results = await Promise.allSettled([
        checkout(customerA),
        checkout(customerB)
    ]);

    const successful = results.filter(
        r => r.status === "fulfilled"
    );

    const failed = results.filter(
        r => r.status === "rejected"
    );

    assert.equal(successful.length, 1);
    assert.equal(failed.length, 1);

    assert.equal(
        failed[0].reason.code,
        "INSUFFICIENT_STOCK"
    );

    assert.equal((await counts()).orders, 1);
    assert.equal((await counts()).reserved, 6);

    await checkConsistency();
});

test("LR19: concurrent different keys block duplicate checkout", async () => {

    await addCart(
        customerA,
        monstera.id,
        2
    );

    const results = await Promise.allSettled([
        checkout(customerA),
        checkout(customerA)
    ]);

    const successful = results.filter(
        r => r.status === "fulfilled"
    );

    const failed = results.filter(
        r => r.status === "rejected"
    );

    assert.equal(successful.length, 1);
    assert.equal(failed.length, 1);

    assert.equal(
        failed[0].reason.code,
        "PENDING_CHECKOUT_EXISTS"
    );

    assert.equal((await counts()).orders, 1);
    assert.equal((await counts()).reserved, 2);
});

// ======================================================
// 12. REAL TRANSACTION ROLLBACK
// ======================================================

test("LR20: rolls back reservation and order after injected SQL failure", async () => {

    await addCart(
        customerA,
        monstera.id,
        4
    );

    const failingPool = {

        async connect() {

            const client =
                await safePool.connect();

            return {

                async query(sql, params) {

                    if (
                        sql.trim().startsWith(
                            "INSERT INTO public.order_items"
                        )
                    ) {

                        // Force a real PostgreSQL error
                        // after reservation and order insert.

                        return client.query(
                            "SELECT 1 / 0"
                        );
                    }

                    return client.query(
                        sql,
                        params
                    );
                },

                release(discard) {

                    client.release(discard);
                }
            };
        }
    };

    await assert.rejects(
        checkout(
            customerA,
            newKey(),
            BODY,
            failingPool
        ),
        { code: "22012" }
    );

    const state = await counts();

    assert.equal(state.orders, 0);
    assert.equal(state.items, 0);
    assert.equal(state.reserved, 0);

    assert.deepEqual(
        await inventory(monstera.id),
        {
            stock: 10,
            reserved_stock: 0,
            available_stock: 10
        }
    );

    await checkConsistency();
});

// ======================================================
// 13. FINAL CLEANUP
// ======================================================

after(async () => {

    try {

        if (ready) {

            await cleanup();

            assert.deepEqual(
                await counts(),
                {
                    orders: 0,
                    items: 0,
                    carts: 0,
                    favorites: 0,
                    reserved: 0
                }
            );

            assert.deepEqual(
                await inventory(monstera.id),
                {
                    stock: 10,
                    reserved_stock: 0,
                    available_stock: 10
                }
            );

            await checkConsistency();

            console.log(
                "PASS: Integration database restored."
            );
        }

    } finally {

        if (guard) {
            guard.release(true);
        }

        await pool.end();
    }
});
