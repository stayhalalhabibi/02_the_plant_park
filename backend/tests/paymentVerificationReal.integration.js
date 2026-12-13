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

            assert.equal(order.reservation_status, "active");

            // Delete only synthetic payment evidence
            // belonging to this run's locked order.

            const deletedPayments = await client.query(`
                DELETE FROM public.payment_transactions pt
                USING public.payment_attempts pa,
                      public.orders o
                WHERE pt.payment_attempt_id = pa.id
                  AND pa.order_id = o.id
                  AND o.id = $1
                  AND o.user_id = $2
                  AND LEFT(
                      o.idempotency_key,
                      LENGTH($3)
                  ) = $3
                  AND o.reservation_status = 'active'
                  AND o.inventory_deducted IS FALSE
                  AND o.payment_status = 'pending'
                  AND o.status = 'pending'
            `, [order.id, customerA, prefix]);

            assert.equal(
                deletedPayments.rowCount,
                payments.rows[0].count
            );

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

/* ================================================
   PAYMENT VERIFICATION INTEGRATION
   Synthetic provider only
   ================================================ */

const {
    createPaymentVerificationService
} = require("../utils/paymentVerification");

const {
    createHmac,
    randomBytes
} = require("node:crypto");

const verificationSecret =
    randomBytes(64).toString("hex");

async function verificationCheckout() {

    const orderId = await checkout();

    const provider = mockProvider();

    const created = await provider.service.createPayment(
        customerA,
        orderId
    );

    const storedAttempt = await attempt(orderId);

    assert.equal(
        storedAttempt.state,
        "awaiting_payment"
    );

    const providerOrderId =
        storedAttempt.razorpay_order_id;

    const paymentId =
        "pay_" + randomUUID().replace(/-/g, "");

    const signature = createHmac(
        "sha256",
        verificationSecret
    )
        .update(`${providerOrderId}|${paymentId}`)
        .digest("hex");

    return {
        orderId,
        created,
        storedAttempt,

        request: {
            order_id: orderId,
            razorpay_order_id: providerOrderId,
            razorpay_payment_id: paymentId,
            razorpay_signature: signature
        },

        payment: {
            entity: "payment",
            id: paymentId,
            order_id: providerOrderId,
            amount: 119900,
            currency: "INR",
            status: "captured",
            captured: true,
            amount_refunded: 0
        }
    };
}

function verificationProvider(payment) {

    let calls = 0;

    const providerClient = {
        payments: {
            async fetch(id) {

                calls++;

                if (payment instanceof Error) {
                    throw payment;
                }

                assert.equal(id, payment.id);

                return { ...payment };
            }
        }
    };

    const service =
        createPaymentVerificationService({
            pool: safePool,
            providerClient,
            apiSecret: verificationSecret
        });

    return {
        service,
        calls: () => calls
    };
}

async function verifyFixture(fixture, overrides = {}) {

    const provider = verificationProvider({
        ...fixture.payment,
        ...overrides
    });

    return provider.service.verifyPayment(
        customerA,
        fixture.request
    );
}

async function verificationRows(orderId) {

    const result = await query(`
        SELECT pt.*
        FROM public.payment_transactions pt
        JOIN public.payment_attempts pa
          ON pa.id = pt.payment_attempt_id
        WHERE pa.order_id = $1
        ORDER BY pt.id
    `, [orderId]);

    return result.rows;
}

async function assertUnfulfilled(orderId) {

    const result = await query(`
        SELECT
            status,
            payment_status,
            inventory_deducted,
            reservation_status
        FROM public.orders
        WHERE id = $1
    `, [orderId]);

    assert.equal(result.rows.length, 1);

    assert.deepEqual(result.rows[0], {
        status: "pending",
        payment_status: "pending",
        inventory_deducted: false,
        reservation_status: "active"
    });

    assert.deepEqual(await inventory(), {
        stock: 10,
        reserved_stock: 4
    });

    const cart = await query(`
        SELECT quantity
        FROM public.cart_items
        WHERE user_id = $1
          AND plant_id = $2
    `, [customerA, plantId]);

    assert.equal(cart.rows.length, 1);
    assert.equal(cart.rows[0].quantity, 4);

    const client = await safePool.connect();

    try {
        await assertReservationConsistency(client);
    } finally {
        client.release();
    }
}

// ================================================
// 1. SUCCESSFUL PAYMENT CAPTURE
// ================================================

test("Verification: capture is durably recorded", async () => {

    const fixture = await verificationCheckout();

    const result = await verifyFixture(fixture);

    assert.equal(result.outcome, "capture_recorded");
    assert.equal(result.fulfillmentCandidate, true);

    const rows = await verificationRows(
        fixture.orderId
    );

    assert.equal(rows.length, 1);

    assert.equal(
        rows[0].razorpay_payment_id,
        fixture.payment.id
    );

    assert.equal(
        rows[0].provider_status,
        "captured"
    );

    assert.equal(
        rows[0].processing_status,
        "observed"
    );

    assert.equal(
        Number(rows[0].amount_paise),
        119900
    );

    assert.equal(
        (await attempt(fixture.orderId)).state,
        "captured"
    );

    await assertUnfulfilled(fixture.orderId);
});

// ================================================
// 2. OWNERSHIP AND SIGNATURE
// ================================================

test("Verification: unauthorized customer rejected", async () => {

    const fixture = await verificationCheckout();

    const provider = verificationProvider(
        fixture.payment
    );

    await assert.rejects(
        () => provider.service.verifyPayment(
            customerB,
            fixture.request
        ),
        { code: "ORDER_NOT_FOUND" }
    );

    assert.equal(provider.calls(), 0);

    assert.equal(
        (await verificationRows(fixture.orderId)).length,
        0
    );

    await assertUnfulfilled(fixture.orderId);
});

test("Verification: invalid signature rejected", async () => {

    const fixture = await verificationCheckout();

    const provider = verificationProvider(
        fixture.payment
    );

    await assert.rejects(
        () => provider.service.verifyPayment(
            customerA,
            {
                ...fixture.request,
                razorpay_signature: "0".repeat(64)
            }
        ),
        { code: "INVALID_CHECKOUT_SIGNATURE" }
    );

    assert.equal(provider.calls(), 0);

    assert.equal(
        (await verificationRows(fixture.orderId)).length,
        0
    );

    await assertUnfulfilled(fixture.orderId);
});

test("Verification: mismatched provider order rejected", async () => {

    const fixture = await verificationCheckout();

    await assert.rejects(
        () => verifyFixture(fixture, {
            order_id: "order_Incorrect123"
        }),
        { code: "PAYMENT_IDENTITY_MISMATCH" }
    );

    assert.equal(
        (await verificationRows(fixture.orderId)).length,
        0
    );

    await assertUnfulfilled(fixture.orderId);
});

// ================================================
// 3. NON-CAPTURED PAYMENTS
// ================================================

for (const status of [
    "created",
    "authorized",
    "failed"
]) {

    test(`Verification: ${status} remains pending`, async () => {

        const fixture = await verificationCheckout();

        const result = await verifyFixture(fixture, {
            status,
            captured: false
        });

        assert.equal(
            result.outcome,
            "payment_pending"
        );

        assert.equal(
            result.fulfillmentCandidate,
            false
        );

        const rows = await verificationRows(
            fixture.orderId
        );

        assert.equal(rows.length, 1);

        assert.equal(
            rows[0].provider_status,
            status
        );

        await assertUnfulfilled(fixture.orderId);
    });
}

test("Verification: authorization progresses to capture", async () => {

    const fixture = await verificationCheckout();

    const first = await verifyFixture(fixture, {
        status: "authorized",
        captured: false
    });

    assert.equal(first.outcome, "payment_pending");

    const second = await verifyFixture(fixture);

    assert.equal(
        second.outcome,
        "capture_recorded"
    );

    assert.equal(
        first.transactionId,
        second.transactionId
    );

    const rows = await verificationRows(
        fixture.orderId
    );

    assert.equal(rows.length, 1);
    assert.equal(rows[0].provider_status, "captured");

    await assertUnfulfilled(fixture.orderId);
});

// ================================================
// 4. FINANCIAL REVIEW
// ================================================

for (const scenario of [
    {
        name: "underpayment",
        payment: { amount: 119899 }
    },
    {
        name: "overpayment",
        payment: { amount: 119901 }
    },
    {
        name: "incorrect currency",
        payment: { currency: "USD" }
    },
    {
        name: "partial refund",
        payment: { amount_refunded: 100 }
    },
    {
        name: "full refund",
        payment: {
            status: "refunded",
            amount_refunded: 119900
        }
    }
]) {

    test(`Verification: ${scenario.name} requires review`, async () => {

        const fixture = await verificationCheckout();

        const result = await verifyFixture(
            fixture,
            scenario.payment
        );

        assert.equal(
            result.outcome,
            "review_required"
        );

        assert.equal(result.reviewRequired, true);

        assert.equal(
            result.fulfillmentCandidate,
            false
        );

        const rows = await verificationRows(
            fixture.orderId
        );

        assert.equal(rows.length, 1);

        assert.equal(
            rows[0].processing_status,
            "review_required"
        );

        assert.equal(
            (await attempt(fixture.orderId)).state,
            "review_required"
        );

        await assertUnfulfilled(fixture.orderId);
    });
}

// ================================================
// 5. IDEMPOTENCY AND REPLAY
// ================================================

test("Verification: repeated callback reuses ledger record", async () => {

    const fixture = await verificationCheckout();

    const first = await verifyFixture(fixture);
    const second = await verifyFixture(fixture);

    assert.equal(
        first.transactionId,
        second.transactionId
    );

    assert.equal(second.replayed, true);

    assert.equal(
        (await verificationRows(fixture.orderId)).length,
        1
    );

    await assertUnfulfilled(fixture.orderId);
});

test("Verification: stale authorization cannot reverse capture", async () => {

    const fixture = await verificationCheckout();

    await verifyFixture(fixture);

    const stale = await verifyFixture(fixture, {
        status: "authorized",
        captured: false
    });

    assert.equal(stale.reviewRequired, true);

    const rows = await verificationRows(
        fixture.orderId
    );

    assert.equal(rows.length, 1);
    assert.equal(rows[0].provider_status, "captured");

    await assertUnfulfilled(fixture.orderId);
});

// ================================================
// 6. EXPIRED RESERVATION
// ================================================

test("Verification: late capture preserves financial evidence", async () => {

    const fixture = await verificationCheckout();

    await expire(fixture.orderId);

    const result = await verifyFixture(fixture);

    assert.equal(
        result.outcome,
        "review_required"
    );

    assert.equal(
        result.fulfillmentCandidate,
        false
    );

    const rows = await verificationRows(
        fixture.orderId
    );

    assert.equal(rows.length, 1);

    assert.equal(
        rows[0].provider_status,
        "captured"
    );

    assert.equal(
        rows[0].processing_status,
        "review_required"
    );

    await assertUnfulfilled(fixture.orderId);
});

// ================================================
// 7. PROVIDER FAILURE
// ================================================

test("Verification: provider failure cannot create false capture", async () => {

    const fixture = await verificationCheckout();

    const provider = verificationProvider(
        new Error("Synthetic provider failure")
    );

    await assert.rejects(
        () => provider.service.verifyPayment(
            customerA,
            fixture.request
        )
    );

    assert.equal(provider.calls(), 1);

    assert.equal(
        (await verificationRows(fixture.orderId)).length,
        0
    );

    assert.equal(
        (await attempt(fixture.orderId)).state,
        "awaiting_payment"
    );

    await assertUnfulfilled(fixture.orderId);
});


/* ================================================
   H.6.G.4 CONCURRENT VERIFICATION
   Real PostgreSQL - Synthetic Razorpay only
   ================================================ */

// Wait for every request to settle before cleanup.
// This prevents outstanding database operations
// from overlapping the next test.

async function settleVerificationRequests(tasks) {

    const results = await Promise.allSettled(
        tasks.map(task =>
            Promise.resolve().then(task)
        )
    );

    return {
        fulfilled: results
            .filter(result =>
                result.status === "fulfilled"
            )
            .map(result => result.value),

        rejected: results
            .filter(result =>
                result.status === "rejected"
            )
            .map(result => result.reason)
    };
}

function secondCapturedPayment(fixture) {

    const paymentId =
        "pay_" + randomUUID().replace(/-/g, "");

    const providerOrderId =
        fixture.payment.order_id;

    const signature = createHmac(
        "sha256",
        verificationSecret
    )
        .update(`${providerOrderId}|${paymentId}`)
        .digest("hex");

    return {
        ...fixture,

        request: {
            ...fixture.request,
            razorpay_payment_id: paymentId,
            razorpay_signature: signature
        },

        payment: {
            ...fixture.payment,
            id: paymentId
        }
    };
}

// ================================================
// CV01-CV04: IDENTICAL CONCURRENT CALLBACKS
// ================================================

for (const count of [2, 10, 20, 50]) {

    test(
        `CV: ${count} identical concurrent callbacks`,
        async () => {

            const fixture =
                await verificationCheckout();

            const provider =
                verificationProvider(fixture.payment);

            const tasks = Array.from(
                { length: count },

                () => () =>
                    provider.service.verifyPayment(
                        customerA,
                        fixture.request
                    )
            );

            const results =
                await settleVerificationRequests(tasks);

            assert.equal(
                results.rejected.length,
                0,
                results.rejected
                    .map(error => error.code || error.message)
                    .join(", ")
            );

            assert.equal(
                results.fulfilled.length,
                count
            );

            assert.equal(provider.calls(), count);

            const transactionIds = new Set(
                results.fulfilled.map(
                    result => result.transactionId
                )
            );

            assert.equal(transactionIds.size, 1);

            const originalResults =
                results.fulfilled.filter(
                    result => result.replayed === false
                );

            const replayedResults =
                results.fulfilled.filter(
                    result => result.replayed === true
                );

            assert.equal(
                originalResults.length,
                1
            );

            assert.equal(
                replayedResults.length,
                count - 1
            );

            for (const result of results.fulfilled) {

                assert.equal(
                    result.outcome,
                    "capture_recorded"
                );

                assert.equal(
                    result.fulfillmentCandidate,
                    true
                );

                assert.equal(
                    result.reviewRequired,
                    false
                );
            }

            const rows = await verificationRows(
                fixture.orderId
            );

            assert.equal(rows.length, 1);

            assert.equal(
                rows[0].razorpay_payment_id,
                fixture.payment.id
            );

            assert.equal(
                rows[0].provider_status,
                "captured"
            );

            assert.equal(
                rows[0].processing_status,
                "observed"
            );

            assert.equal(
                Number(rows[0].amount_paise),
                119900
            );

            assert.equal(
                (await attempt(fixture.orderId)).state,
                "captured"
            );

            await assertUnfulfilled(
                fixture.orderId
            );
        }
    );
}

// ================================================
// CV05: TWO DIFFERENT CAPTURED PAYMENTS
// ================================================

test(
    "CV05: concurrent distinct captures require review",
    async () => {

        const first =
            await verificationCheckout();

        const second =
            secondCapturedPayment(first);

        const results =
            await settleVerificationRequests([
                () => verifyFixture(first),
                () => verifyFixture(second)
            ]);

        assert.equal(
            results.rejected.length,
            0,
            results.rejected
                .map(error => error.code || error.message)
                .join(", ")
        );

        assert.equal(
            results.fulfilled.length,
            2
        );

        const candidates =
            results.fulfilled.filter(
                result =>
                    result.fulfillmentCandidate === true
            );

        const reviews =
            results.fulfilled.filter(
                result =>
                    result.reviewRequired === true
            );

        assert.equal(candidates.length, 1);
        assert.equal(reviews.length, 1);

        assert.equal(
            reviews[0].outcome,
            "review_required"
        );

        const rows = await verificationRows(
            first.orderId
        );

        assert.equal(rows.length, 2);

        assert.deepEqual(
            new Set(rows.map(
                row => row.razorpay_payment_id
            )),
            new Set([
                first.payment.id,
                second.payment.id
            ])
        );

        for (const row of rows) {

            assert.equal(
                row.provider_status,
                "captured"
            );
        }

        assert.equal(
            rows.filter(row =>
                row.processing_status ===
                "review_required"
            ).length,
            1
        );

        assert.equal(
            (await attempt(first.orderId)).state,
            "review_required"
        );

        // Recheck the original candidate.
        // A previously returned candidate must
        // not bypass the current review state.

        const originalFixture =
            candidates[0].providerPaymentId ===
            first.payment.id
                ? first
                : second;

        const recheck =
            await verifyFixture(originalFixture);

        assert.equal(
            recheck.fulfillmentCandidate,
            false
        );

        assert.equal(
            recheck.reviewRequired,
            true
        );

        assert.equal(
            (await verificationRows(first.orderId)).length,
            2
        );

        await assertUnfulfilled(first.orderId);
    }
);

// ================================================
// CV06: VALID AND INVALID SIGNATURES
// ================================================

test(
    "CV06: invalid callbacks cannot corrupt valid capture",
    async () => {

        const fixture =
            await verificationCheckout();

        const provider =
            verificationProvider(fixture.payment);

        const validCount = 10;
        const invalidCount = 10;

        const invalidRequest = {
            ...fixture.request,
            razorpay_signature:
                (fixture.request.razorpay_signature[0] === "0"
                    ? "1"
                    : "0") +
                fixture.request.razorpay_signature.slice(1)
        };

        const tasks = [];

        for (let i = 0; i < validCount; i++) {

            tasks.push(
                () => provider.service.verifyPayment(
                    customerA,
                    fixture.request
                )
            );

            tasks.push(
                () => provider.service.verifyPayment(
                    customerA,
                    invalidRequest
                )
            );
        }

        const results =
            await settleVerificationRequests(tasks);

        assert.equal(
            results.fulfilled.length,
            validCount
        );

        assert.equal(
            results.rejected.length,
            invalidCount
        );

        for (const error of results.rejected) {

            assert.equal(
                error.code,
                "INVALID_CHECKOUT_SIGNATURE"
            );
        }

        assert.equal(
            provider.calls(),
            validCount
        );

        for (const result of results.fulfilled) {

            assert.equal(
                result.outcome,
                "capture_recorded"
            );

            assert.equal(
                result.fulfillmentCandidate,
                true
            );
        }

        assert.equal(
            new Set(
                results.fulfilled.map(
                    result => result.transactionId
                )
            ).size,
            1
        );

        assert.equal(
            (await verificationRows(fixture.orderId)).length,
            1
        );

        assert.equal(
            (await attempt(fixture.orderId)).state,
            "captured"
        );

        await assertUnfulfilled(fixture.orderId);
    }
);

// ================================================
// CV07: SEQUENTIAL SECOND CAPTURE
// ================================================

test(
    "CV07: second capture blocks unsafe fulfillment",
    async () => {

        const first =
            await verificationCheckout();

        const initial =
            await verifyFixture(first);

        assert.equal(
            initial.outcome,
            "capture_recorded"
        );

        assert.equal(
            initial.fulfillmentCandidate,
            true
        );

        const second =
            secondCapturedPayment(first);

        const duplicate =
            await verifyFixture(second);

        assert.equal(
            duplicate.outcome,
            "review_required"
        );

        assert.equal(
            duplicate.fulfillmentCandidate,
            false
        );

        assert.equal(
            duplicate.reviewRequired,
            true
        );

        assert.notEqual(
            initial.transactionId,
            duplicate.transactionId
        );

        const replay =
            await verifyFixture(first);

        assert.equal(
            replay.fulfillmentCandidate,
            false
        );

        assert.equal(
            replay.reviewRequired,
            true
        );

        assert.equal(
            (await attempt(first.orderId)).state,
            "review_required"
        );

        const rows =
            await verificationRows(first.orderId);

        assert.equal(rows.length, 2);

        assert.equal(
            rows.every(row =>
                row.provider_status === "captured"
            ),
            true
        );

        await assertUnfulfilled(first.orderId);
    }
);


/* ================================================
   H.6.G.5 ROLLBACK RECOVERY
   Real PostgreSQL - Synthetic Razorpay only
   ================================================ */

function createRollbackFaultPool(
    matchSql,
    timing = "after"
) {

    let injected = 0;
    let rollbackCount = 0;

    function injectFailure() {

        injected++;

        const error = new Error(
            "Synthetic transaction failure"
        );

        error.code = "TPP_TEST_FAULT";

        throw error;
    }

    const faultPool = {

        async connect() {

            // Retain the original database safety
            // checks on every acquired connection.

            const client = await safePool.connect();

            return {

                async query(...args) {

                    const raw = args[0];

                    const sql = (
                        typeof raw === "string"
                            ? raw
                            : raw.text
                    )
                        .replace(/\s+/g, " ")
                        .trim()
                        .toUpperCase();

                    if (sql === "ROLLBACK") {
                        rollbackCount++;
                    }

                    const shouldFail =
                        injected === 0 &&
                        matchSql(sql);

                    if (
                        shouldFail &&
                        timing === "before"
                    ) {
                        injectFailure();
                    }

                    const result =
                        await client.query(...args);

                    if (
                        shouldFail &&
                        timing === "after"
                    ) {
                        injectFailure();
                    }

                    return result;
                },

                release(...args) {

                    return client.release(...args);
                }
            };
        }
    };

    return {
        pool: faultPool,
        injected: () => injected,
        rollbacks: () => rollbackCount
    };
}

function rollbackVerificationProvider(
    fixture,
    fault
) {

    let calls = 0;

    const service =
        createPaymentVerificationService({

            pool: fault.pool,

            apiSecret: verificationSecret,

            providerClient: {
                payments: {

                    async fetch(id) {

                        calls++;

                        assert.equal(
                            id,
                            fixture.payment.id
                        );

                        return {
                            ...fixture.payment
                        };
                    }
                }
            }
        });

    return {
        service,
        calls: () => calls
    };
}

async function assertRollbackRejected(
    fixture,
    fault
) {

    const provider =
        rollbackVerificationProvider(
            fixture,
            fault
        );

    await assert.rejects(
        () => provider.service.verifyPayment(
            customerA,
            fixture.request
        )
    );

    // Prove the intended failure occurred.
    // An unrelated exception must not pass.

    assert.equal(fault.injected(), 1);
    assert.equal(fault.rollbacks(), 1);
    assert.equal(provider.calls(), 1);
}

async function assertNoRecordedCapture(fixture) {

    const rows = await verificationRows(
        fixture.orderId
    );

    assert.equal(rows.length, 0);

    const storedAttempt =
        await attempt(fixture.orderId);

    assert.equal(
        storedAttempt.state,
        "awaiting_payment"
    );

    await assertUnfulfilled(fixture.orderId);
}

// ================================================
// RR01: FAILURE AFTER LEDGER INSERT
// ================================================

test(
    "RR01: ledger insertion is rolled back",
    async () => {

        const fixture =
            await verificationCheckout();

        const fault = createRollbackFaultPool(
            sql => sql.startsWith(
                "INSERT INTO PUBLIC.PAYMENT_TRANSACTIONS"
            )
        );

        await assertRollbackRejected(
            fixture,
            fault
        );

        await assertNoRecordedCapture(fixture);
    }
);

// ================================================
// RR02: FAILURE AFTER ATTEMPT UPDATE
// ================================================

test(
    "RR02: ledger and attempt update roll back together",
    async () => {

        const fixture =
            await verificationCheckout();

        const fault = createRollbackFaultPool(
            sql => sql.startsWith(
                "UPDATE PUBLIC.PAYMENT_ATTEMPTS"
            )
        );

        await assertRollbackRejected(
            fixture,
            fault
        );

        await assertNoRecordedCapture(fixture);
    }
);

// ================================================
// RR03: FAILURE BEFORE COMMIT
// ================================================

test(
    "RR03: failure before commit rolls back capture",
    async () => {

        const fixture =
            await verificationCheckout();

        let ledgerWritten = false;

        const fault = createRollbackFaultPool(

            sql => {

                if (sql.startsWith(
                    "INSERT INTO PUBLIC.PAYMENT_TRANSACTIONS"
                )) {

                    ledgerWritten = true;
                }

                // Do not fail the earlier read-only
                // verification context transaction.

                return (
                    ledgerWritten &&
                    sql === "COMMIT"
                );
            },

            "before"
        );

        await assertRollbackRejected(
            fixture,
            fault
        );

        await assertNoRecordedCapture(fixture);
    }
);

// ================================================
// RR04: FAILED AUTHORIZATION TRANSITION
// ================================================

test(
    "RR04: failed capture transition preserves authorization",
    async () => {

        const fixture =
            await verificationCheckout();

        const initial = await verifyFixture(
            fixture,
            {
                status: "authorized",
                captured: false
            }
        );

        assert.equal(
            initial.outcome,
            "payment_pending"
        );

        const before = await verificationRows(
            fixture.orderId
        );

        assert.equal(before.length, 1);

        assert.equal(
            before[0].provider_status,
            "authorized"
        );

        const fault = createRollbackFaultPool(
            sql => sql.startsWith(
                "UPDATE PUBLIC.PAYMENT_TRANSACTIONS"
            )
        );

        await assertRollbackRejected(
            fixture,
            fault
        );

        const after = await verificationRows(
            fixture.orderId
        );

        // All persisted ledger fields must remain
        // unchanged after the failed transaction.

        assert.deepEqual(after, before);

        assert.equal(
            (await attempt(fixture.orderId)).state,
            "awaiting_payment"
        );

        await assertUnfulfilled(fixture.orderId);
    }
);

// ================================================
// RR05: SAFE RECOVERY AFTER ROLLBACK
// ================================================

test(
    "RR05: retry recovers capture exactly once",
    async () => {

        const fixture =
            await verificationCheckout();

        const fault = createRollbackFaultPool(
            sql => sql.startsWith(
                "UPDATE PUBLIC.PAYMENT_ATTEMPTS"
            )
        );

        await assertRollbackRejected(
            fixture,
            fault
        );

        await assertNoRecordedCapture(fixture);

        // Fetch the same simulated provider payment
        // again using the normal verification service.

        const recovered =
            await verifyFixture(fixture);

        assert.equal(
            recovered.outcome,
            "capture_recorded"
        );

        assert.equal(
            recovered.fulfillmentCandidate,
            true
        );

        assert.equal(
            recovered.replayed,
            false
        );

        const replay =
            await verifyFixture(fixture);

        assert.equal(replay.replayed, true);

        assert.equal(
            recovered.transactionId,
            replay.transactionId
        );

        const rows = await verificationRows(
            fixture.orderId
        );

        assert.equal(rows.length, 1);

        assert.equal(
            rows[0].razorpay_payment_id,
            fixture.payment.id
        );

        assert.equal(
            rows[0].provider_status,
            "captured"
        );

        assert.equal(
            rows[0].processing_status,
            "observed"
        );

        assert.equal(
            Number(rows[0].amount_paise),
            119900
        );

        assert.equal(
            (await attempt(fixture.orderId)).state,
            "captured"
        );

        await assertUnfulfilled(fixture.orderId);
    }
);
