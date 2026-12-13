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
    runTransaction
} = require("../utils/orderLifecycle");

const {
    assertReservationConsistency
} = require("../utils/inventoryReservation");

const {
    createPaymentCreationService
} = require("../utils/paymentCreation");

// ================================================
// 1. SAFETY GUARDS
// ================================================

if (
    process.env.NODE_ENV !== "test" ||
    process.env.RUN_REAL_INTEGRATION !== "yes" ||
    process.env.DATABASE_URL ||
    !process.env.INTEGRATION_DB_PASSWORD
) {
    throw new Error("Unsafe integration configuration");
}

const config = {
    host: "127.0.0.1",
    port: 5432,
    database: "plant_park_integration_test",
    user: "postgres",
    password: process.env.INTEGRATION_DB_PASSWORD,
    ssl: false,
    max: 8,
    connectionTimeoutMillis: 5000,
    statement_timeout: 15000,
    lock_timeout: 5000
};

validateTestConfig(config);

const pool = new Pool(config);

const prefix =
    "payment_" +
    randomUUID().replace(/-/g, "") +
    "_";

let guard;
let ready = false;
let customerA;
let customerB;
let plantId;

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

// ================================================
// 2. DATABASE HELPERS
// ================================================

async function counts() {
    const result = await query(`
        SELECT
            (SELECT COUNT(*)::int
             FROM public.orders) AS orders,
            (SELECT COUNT(*)::int
             FROM public.order_items) AS items,
            (SELECT COUNT(*)::int
             FROM public.cart_items) AS carts,
            (SELECT COUNT(*)::int
             FROM public.favorites) AS favorites,
            (SELECT COUNT(*)::int
             FROM public.payment_attempts) AS attempts,
            (SELECT COUNT(*)::int
             FROM public.payment_transactions) AS payments,
            (SELECT COUNT(*)::int
             FROM public.payment_webhook_events) AS events,
            (SELECT COALESCE(SUM(reserved_stock),0)::int
             FROM public.plants) AS reserved
    `);

    return result.rows[0];
}

const emptyState = {
    orders: 0,
    items: 0,
    carts: 0,
    favorites: 0,
    attempts: 0,
    payments: 0,
    events: 0,
    reserved: 0
};

async function checkout() {
    await query(`
        INSERT INTO public.cart_items
            (user_id, plant_id, quantity)
        VALUES ($1, $2, 4)
    `, [customerA, plantId]);

    const result = await createOrder(
        safePool,
        customerA,
        prefix + randomUUID(),
        {
            shipping_address:
                "Synthetic payment integration address"
        }
    );

    assert.equal(
        result.order.total_amount,
        "1199.00"
    );

    return result.order.id;
}

async function attempts(orderId) {
    const result = await query(`
        SELECT *
        FROM public.payment_attempts
        WHERE order_id = $1
        ORDER BY id
    `, [orderId]);

    return result.rows;
}

async function attempt(orderId) {
    const rows = await attempts(orderId);
    assert.equal(rows.length, 1);
    return rows[0];
}

async function inventory() {
    const result = await query(`
        SELECT stock, reserved_stock
        FROM public.plants
        WHERE id = $1
    `, [plantId]);

    return result.rows[0];
}

async function expire(orderId) {
    const result = await query(`
        UPDATE public.orders
        SET reserved_at =
                clock_timestamp() - interval '20 minutes',
            reservation_expires_at =
                clock_timestamp() - interval '5 minutes'
        WHERE id = $1
          AND user_id = $2
          AND LEFT(idempotency_key, LENGTH($3)) = $3
    `, [orderId, customerA, prefix]);

    assert.equal(result.rowCount, 1);
}

// ================================================
// 3. MOCK PROVIDER — NO NETWORK
// ================================================

function mockProvider(handler, timeoutMs = 15000) {
    let calls = 0;

    const providerClient = {
        orders: {
            async create(request) {
                calls++;

                assert.equal(request.amount, 119900);
                assert.equal(request.currency, "INR");
                assert.equal(request.partial_payment, false);

                const response = {
                    entity: "order",
                    id: "order_" +
                        randomUUID().replace(/-/g, ""),
                    amount: request.amount,
                    currency: request.currency,
                    receipt: request.receipt,
                    status: "created",
                    partial_payment: false
                };

                return handler
                    ? await handler(request, response)
                    : response;
            }
        }
    };

    const service = createPaymentCreationService({
        pool: safePool,
        providerClient,
        adapterOptions: { timeoutMs }
    });

    return {
        service,
        calls: () => calls
    };
}

// ================================================
// 4. GUARDED CLEANUP
// ================================================

async function cleanup() {
    if (!ready) return;

    await runTransaction(safePool, async client => {
        const orders = await client.query(`
            SELECT id, reservation_status
            FROM public.orders
            WHERE user_id = $1
              AND LEFT(idempotency_key, LENGTH($2)) = $2
            ORDER BY id
            FOR UPDATE
        `, [customerA, prefix]);

        for (const order of orders.rows) {
            assert.equal(
                order.reservation_status,
                "active"
            );

            const payments = await client.query(`
                SELECT COUNT(*)::int AS count
                FROM public.payment_transactions pt
                JOIN public.payment_attempts pa
                  ON pa.id = pt.payment_attempt_id
                WHERE pa.order_id = $1
            `, [order.id]);

            assert.equal(payments.rows[0].count, 0);

            const items = await client.query(`
                SELECT plant_id,
                       SUM(quantity)::int AS quantity
                FROM public.order_items
                WHERE order_id = $1
                GROUP BY plant_id
                ORDER BY plant_id
            `, [order.id]);

            assert.ok(items.rows.length > 0);

            for (const item of items.rows) {
                assert.equal(item.plant_id, plantId);

                const result = await client.query(`
                    UPDATE public.plants
                    SET reserved_stock =
                        reserved_stock - $1
                    WHERE id = $2
                      AND reserved_stock >= $1
                `, [item.quantity, item.plant_id]);

                assert.equal(result.rowCount, 1);
            }

            await client.query(`
                DELETE FROM public.payment_attempts
                WHERE order_id = $1
            `, [order.id]);

            await client.query(`
                DELETE FROM public.order_items
                WHERE order_id = $1
            `, [order.id]);

            const deleted = await client.query(`
                DELETE FROM public.orders
                WHERE id = $1
                  AND user_id = $2
                  AND LEFT(idempotency_key, LENGTH($3)) = $3
            `, [order.id, customerA, prefix]);

            assert.equal(deleted.rowCount, 1);
        }

        await client.query(`
            DELETE FROM public.cart_items
            WHERE user_id = $1
              AND plant_id = $2
        `, [customerA, plantId]);

        await assertReservationConsistency(client);
    });
}

// ================================================
// 5. FIXTURE VERIFICATION
// ================================================

before(async () => {
    guard = await safePool.connect();

    const lock = await guard.query(`
        SELECT pg_try_advisory_lock(
            20261206, 104
        ) AS acquired
    `);

    assert.equal(lock.rows[0].acquired, true);

    const users = await query(`
        SELECT id, email
        FROM public.users
        ORDER BY email
    `);

    assert.deepEqual(
        users.rows.map(u => u.email),
        [
            "customer-a@example.test",
            "customer-b@example.test"
        ]
    );

    customerA = users.rows[0].id;
    customerB = users.rows[1].id;

    const plants = await query(`
        SELECT id, name, price, stock,
               reserved_stock, is_active
        FROM public.plants
        ORDER BY name
    `);

    assert.deepEqual(
        plants.rows.map(({ id, ...p }) => p),
        [
            {
                name: "Test Archived Plant",
                price: "399.00",
                stock: 5,
                reserved_stock: 0,
                is_active: false
            },
            {
                name: "Test Monstera",
                price: "499.00",
                stock: 10,
                reserved_stock: 0,
                is_active: true
            },
            {
                name: "Test Snake Plant",
                price: "299.00",
                stock: 0,
                reserved_stock: 0,
                is_active: true
            }
        ]
    );

    plantId = plants.rows[1].id;

    assert.deepEqual(await counts(), emptyState);

    await assertReservationConsistency(guard);

    ready = true;
});

beforeEach(async () => {
    assert.equal(ready, true);
    assert.deepEqual(await counts(), emptyState);
});

afterEach(async () => {
    await cleanup();

    if (ready) {
        assert.deepEqual(await counts(), emptyState);

        assert.deepEqual(await inventory(), {
            stock: 10,
            reserved_stock: 0
        });
    }
});

after(async () => {
    try {
        if (ready) {
            await cleanup();
            assert.deepEqual(await counts(), emptyState);
        }
    } finally {
        if (guard) {
            guard.release(true);
        }

        await pool.end();
    }
});

// ================================================
// 6. REAL POSTGRESQL TESTS
// ================================================

test("PR01: commits intent before provider call", async () => {
    const orderId = await checkout();

    const mock = mockProvider(async (request, response) => {
        const stored = await attempt(orderId);

        assert.equal(stored.state, "creating");
        assert.equal(stored.receipt, request.receipt);
        assert.equal(stored.razorpay_order_id, null);

        return response;
    });

    const result = await mock.service.createPayment(
        customerA, orderId
    );

    const stored = await attempt(orderId);

    assert.equal(result.amount, 119900);
    assert.equal(result.reused, false);
    assert.equal(stored.state, "awaiting_payment");

    assert.equal(
        stored.razorpay_order_id,
        result.razorpay_order_id
    );

    assert.equal(mock.calls(), 1);
});

test("PR02: repeat request reuses provider order", async () => {
    const orderId = await checkout();
    const mock = mockProvider();

    const first = await mock.service.createPayment(
        customerA, orderId
    );

    const second = await mock.service.createPayment(
        customerA, orderId
    );

    assert.equal(second.reused, true);

    assert.equal(
        second.razorpay_order_id,
        first.razorpay_order_id
    );

    assert.equal(mock.calls(), 1);
    assert.equal((await attempts(orderId)).length, 1);
});

test("PR03: rejects another customer", async () => {
    const orderId = await checkout();
    const mock = mockProvider();

    await assert.rejects(
        mock.service.createPayment(customerB, orderId),
        { code: "ORDER_NOT_FOUND" }
    );

    assert.equal(mock.calls(), 0);
    assert.equal((await attempts(orderId)).length, 0);
});

test("PR04: concurrent requests call provider once", async () => {
    const orderId = await checkout();

    let signalEntered;
    let releaseProvider;

    const entered = new Promise(resolve => {
        signalEntered = resolve;
    });

    const gate = new Promise(resolve => {
        releaseProvider = resolve;
    });

    const mock = mockProvider(async (_, response) => {
        signalEntered();
        await gate;
        return response;
    }, 60000);

    const first = mock.service.createPayment(
        customerA, orderId
    );

    // Attach rejection handling immediately.
    first.catch(() => {});

    try {
        await Promise.race([
            entered,
            first.then(() => {
                throw new Error("Provider gate not reached");
            })
        ]);

        const results = await Promise.allSettled(
            Array.from({ length: 6 }, () =>
                mock.service.createPayment(
                    customerA, orderId
                )
            )
        );

        for (const result of results) {
            assert.equal(result.status, "rejected");

            assert.equal(
                result.reason.code,
                "PAYMENT_ATTEMPT_UNRESOLVED"
            );
        }

        assert.equal(mock.calls(), 1);
    } finally {
        releaseProvider();
        await first.catch(() => {});
    }

    const result = await first;

    assert.equal(result.reused, false);
    assert.equal(mock.calls(), 1);
    assert.equal((await attempts(orderId)).length, 1);
});

test("PR05: timeout persists uncertain state", async () => {
    const orderId = await checkout();

    const mock = mockProvider(
        () => new Promise(() => {}),
        100
    );

    await assert.rejects(
        mock.service.createPayment(customerA, orderId),
        { code: "PAYMENT_CREATION_UNCERTAIN" }
    );

    assert.equal(
        (await attempt(orderId)).state,
        "creation_unknown"
    );

    assert.equal(mock.calls(), 1);
});

test("PR06: uncertain payment cannot be retried", async () => {
    const orderId = await checkout();

    const mock = mockProvider(() => {
        throw new Error("Simulated network failure");
    });

    await assert.rejects(
        mock.service.createPayment(customerA, orderId),
        { code: "PAYMENT_CREATION_UNCERTAIN" }
    );

    await assert.rejects(
        mock.service.createPayment(customerA, orderId),
        { code: "PAYMENT_ATTEMPT_UNRESOLVED" }
    );

    assert.equal(mock.calls(), 1);
});

test("PR07: wrong provider amount is rejected", async () => {
    const orderId = await checkout();

    const mock = mockProvider((_, response) => ({
        ...response,
        amount: response.amount + 100
    }));

    await assert.rejects(
        mock.service.createPayment(customerA, orderId),
        { code: "PAYMENT_CREATION_UNCERTAIN" }
    );

    assert.equal(
        (await attempt(orderId)).state,
        "creation_unknown"
    );

    assert.equal(mock.calls(), 1);
});

test("PR08: expired reservation blocks payment", async () => {
    const orderId = await checkout();

    await expire(orderId);

    const mock = mockProvider();

    await assert.rejects(
        mock.service.createPayment(customerA, orderId),
        { code: "RESERVATION_EXPIRED" }
    );

    assert.equal(mock.calls(), 0);
    assert.equal((await attempts(orderId)).length, 0);
});

test("PR09: late provider response requires review", async () => {
    const orderId = await checkout();

    const mock = mockProvider(async (_, response) => {
        await expire(orderId);
        return response;
    });

    await assert.rejects(
        mock.service.createPayment(customerA, orderId),
        { code: "PAYMENT_NOT_READY" }
    );

    const stored = await attempt(orderId);

    assert.equal(stored.state, "review_required");
    assert.ok(stored.razorpay_order_id);
    assert.equal(mock.calls(), 1);
});

test("PR10: provider failure preserves durable attempt", async () => {
    const orderId = await checkout();

    const mock = mockProvider(() => {
        throw new Error("Synthetic provider failure");
    });

    await assert.rejects(
        mock.service.createPayment(customerA, orderId),
        { code: "PAYMENT_CREATION_UNCERTAIN" }
    );

    const stored = await attempt(orderId);

    assert.equal(stored.state, "creation_unknown");

    assert.equal(
        stored.last_error_code,
        "PROVIDER_CREATION_UNCERTAIN"
    );

    assert.equal(stored.razorpay_order_id, null);
});

test("PR11: unexpected paid provider order requires review", async () => {
    const orderId = await checkout();

    const mock = mockProvider((_, response) => ({
        ...response,
        status: "paid"
    }));

    await assert.rejects(
        mock.service.createPayment(customerA, orderId),
        { code: "PAYMENT_NOT_READY" }
    );

    const stored = await attempt(orderId);

    assert.equal(stored.state, "review_required");
    assert.ok(stored.razorpay_order_id);
});

test("PR12: payment creation does not consume inventory", async () => {
    const orderId = await checkout();
    const mock = mockProvider();

    await mock.service.createPayment(customerA, orderId);

    assert.deepEqual(await inventory(), {
        stock: 10,
        reserved_stock: 4
    });

    const result = await query(`
        SELECT status, payment_status,
               inventory_deducted, reservation_status
        FROM public.orders
        WHERE id = $1
    `, [orderId]);

    assert.deepEqual(result.rows[0], {
        status: "pending",
        payment_status: "pending",
        inventory_deducted: false,
        reservation_status: "active"
    });

    const state = await counts();

    assert.equal(state.carts, 1);
    assert.equal(state.payments, 0);
    assert.equal(state.attempts, 1);

    const client = await safePool.connect();

    try {
        await assertReservationConsistency(client);
    } finally {
        client.release();
    }
});