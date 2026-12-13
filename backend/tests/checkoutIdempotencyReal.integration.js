
"use strict";

const {
    test,
    before,
    after
} = require("node:test");

const assert = require("node:assert/strict");
const { Pool } = require("pg");
const { randomUUID } = require("node:crypto");

const {
    setTimeout: delay
} = require("node:timers/promises");

const {
    TEST_DATABASE,
    validateTestConfig,
    verifyTestDatabase
} = require("../utils/integrationDbSafety");

const {
    CheckoutError,
    prepareCheckout
} = require("../utils/checkoutIdempotency");

// ======================================================
// 1. ENVIRONMENT SAFETY
// ======================================================

if (process.env.RUN_REAL_INTEGRATION !== "yes") {
    throw new Error(
        "Explicit integration authorization required."
    );
}

if (!process.env.INTEGRATION_DB_PASSWORD) {
    throw new Error(
        "Missing local integration database password."
    );
}

const config = {
    host: "127.0.0.1",
    port: 5432,
    database: TEST_DATABASE,
    user: "postgres",
    password: process.env.INTEGRATION_DB_PASSWORD,
    ssl: false,
    max: 5,
    connectionTimeoutMillis: 5000,
    application_name: "tpp_checkout_integration"
};

validateTestConfig(config);

const pool = new Pool(config);

pool.on("error", error => {
    console.error(
        "Integration pool error:",
        error.code || "UNKNOWN"
    );
});

// ======================================================
// 2. TEST STATE
// ======================================================

const runId = randomUUID();

const prefix = `checkout_${runId}_`;

const createdOrders = new Set();

const BODY = {
    shipping_address: "Synthetic checkout test address"
};

const DIFFERENT_BODY = {
    shipping_address: "Different synthetic address"
};

let customerA;
let customerB;
let guardClient;
let fixturesVerified = false;

function newKey() {
    return prefix + randomUUID();
}

function isConflict(error) {

    return (
        error instanceof CheckoutError &&
        error.code === "IDEMPOTENCY_CONFLICT" &&
        error.status === 409
    );
}

// ======================================================
// 3. GUARDED DATABASE CONNECTION
// ======================================================

async function connect() {

    const client = await pool.connect();

    try {

        await verifyTestDatabase(client);

        await client.query(
            "SET lock_timeout = '10s'"
        );

        await client.query(
            "SET statement_timeout = '15s'"
        );

        return client;

    } catch (error) {

        client.release(true);

        throw error;
    }
}

// ======================================================
// 4. TRANSACTION HELPER
// ======================================================

async function transaction(operation) {

    const client = await connect();

    let started = false;
    let discard = false;

    try {

        await client.query(
            "BEGIN ISOLATION LEVEL READ COMMITTED"
        );

        started = true;

        const result = await operation(client);

        await client.query("COMMIT");

        started = false;

        return result;

    } catch (error) {

        if (started) {

            try {
                await client.query("ROLLBACK");
            } catch {
                discard = true;
            }
        }

        throw error;

    } finally {

        client.release(discard);
    }
}

// ======================================================
// 5. SYNTHETIC CHECKOUT HELPER
// ======================================================

// TEST ONLY:
// No inventory reservation, Razorpay or real payment.
// Production order creation will use orderLifecycle.js.

async function checkout(
    client,
    customerId,
    key,
    body
) {

    const prepared = await prepareCheckout(
        client,
        customerId,
        key,
        body
    );

    if (prepared.replayed) {

        return {
            replayed: true,
            orderId: prepared.existing_order.id
        };
    }

    const result = await client.query(
        `
        INSERT INTO public.orders (
            user_id,
            total_amount,
            shipping_address,
            status,
            payment_status,
            inventory_deducted,
            idempotency_key,
            checkout_fingerprint
        )
        VALUES (
            $1,
            499.00,
            $2,
            'pending',
            'pending',
            FALSE,
            $3,
            $4
        )
        RETURNING id
        `,
        [
            customerId,
            prepared.shipping_address,
            prepared.idempotency_key,
            prepared.checkout_fingerprint
        ]
    );

    const orderId = result.rows[0].id;

    createdOrders.add(orderId);

    return {
        replayed: false,
        orderId
    };
}

function runCheckout(customerId, key, body = BODY) {

    return transaction(client =>
        checkout(client, customerId, key, body)
    );
}

// ======================================================
// 6. COUNT MATCHING ORDERS
// ======================================================

async function countOrders(customerId, key) {

    return transaction(async client => {

        const result = await client.query(
            `
            SELECT COUNT(*)::integer AS count
            FROM public.orders
            WHERE user_id = $1
              AND idempotency_key = $2
            `,
            [customerId, key]
        );

        return result.rows[0].count;
    });
}

// ======================================================
// 7. DATABASE PREFLIGHT
// ======================================================

before(async () => {

    guardClient = await connect();

    const lock = await guardClient.query(`
        SELECT pg_try_advisory_lock(
            20261206,
            104
        ) AS acquired
    `);

    assert.equal(
        lock.rows[0].acquired,
        true,
        "Another cooperating integration suite is running."
    );

    await transaction(async client => {

        const users = await client.query(`
            SELECT id, email
            FROM public.users
            ORDER BY id
        `);

        assert.equal(users.rows.length, 2);

        customerA = users.rows.find(
            user =>
                user.email ===
                "customer-a@example.test"
        )?.id;

        customerB = users.rows.find(
            user =>
                user.email ===
                "customer-b@example.test"
        )?.id;

        assert.ok(customerA);
        assert.ok(customerB);
        assert.notEqual(customerA, customerB);

        const counts = await client.query(`
            SELECT
                (SELECT COUNT(*) FROM public.orders)
                    AS orders,
                (SELECT COUNT(*) FROM public.order_items)
                    AS order_items,
                (
                    SELECT COUNT(*)
                    FROM public.plants
                    WHERE reserved_stock <> 0
                ) AS reservations
        `);

        assert.deepEqual(counts.rows[0], {
            orders: "0",
            order_items: "0",
            reservations: "0"
        });

        const schema = await client.query(`
            SELECT column_name
            FROM information_schema.columns
            WHERE table_schema = 'public'
              AND table_name = 'orders'
              AND column_name = 'checkout_fingerprint'
        `);

        assert.equal(schema.rowCount, 1);
    });

    fixturesVerified = true;
});

// ======================================================
// 8. SAFE CLEANUP
// ======================================================

after(async () => {

    try {

        if (fixturesVerified) {

            await transaction(async client => {

                await client.query(
                    `
                    DELETE FROM public.orders
                    WHERE id = ANY($1::integer[])
                      AND LEFT(
                          idempotency_key,
                          LENGTH($2::text)
                      ) = $2
                      AND user_id = ANY($3::integer[])
                      AND reservation_status = 'none'
                    `,
                    [
                        [...createdOrders],
                        prefix,
                        [customerA, customerB]
                    ]
                );

                const remaining = await client.query(`
                    SELECT
                        (
                            SELECT COUNT(*)
                            FROM public.orders
                        ) AS orders,
                        (
                            SELECT COUNT(*)
                            FROM public.order_items
                        ) AS order_items,
                        (
                            SELECT COUNT(*)
                            FROM public.plants
                            WHERE reserved_stock <> 0
                        ) AS reservations
                `);

                assert.deepEqual(remaining.rows[0], {
                    orders: "0",
                    order_items: "0",
                    reservations: "0"
                });
            });
        }

    } finally {

        if (guardClient) {
            guardClient.release(true);
        }

        await pool.end();
    }
});

// ======================================================
// C01: FIRST CHECKOUT
// ======================================================

test("C01 creates a new checkout", async () => {

    const key = newKey();

    const result = await runCheckout(
        customerA, key
    );

    assert.equal(result.replayed, false);
    assert.ok(result.orderId);

    assert.equal(
        await countOrders(customerA, key),
        1
    );
});

// ======================================================
// C02: IDENTICAL RETRY
// ======================================================

test("C02 replays an identical checkout", async () => {

    const key = newKey();

    const first = await runCheckout(customerA, key);
    const second = await runCheckout(customerA, key);

    assert.equal(first.replayed, false);
    assert.equal(second.replayed, true);

    assert.equal(
        first.orderId,
        second.orderId
    );

    assert.equal(
        await countOrders(customerA, key),
        1
    );
});

// ======================================================
// C03: CONFLICTING RETRY
// ======================================================

test("C03 rejects a different checkout payload", async () => {

    const key = newKey();

    await runCheckout(customerA, key);

    await assert.rejects(
        () => runCheckout(
            customerA,
            key,
            DIFFERENT_BODY
        ),
        isConflict
    );

    assert.equal(
        await countOrders(customerA, key),
        1
    );
});

// ======================================================
// C04: CUSTOMER ISOLATION
// ======================================================

test("C04 permits same key for different customers", async () => {

    const key = newKey();

    const first = await runCheckout(customerA, key);
    const second = await runCheckout(customerB, key);

    assert.equal(first.replayed, false);
    assert.equal(second.replayed, false);

    assert.notEqual(
        first.orderId,
        second.orderId
    );

    assert.equal(
        await countOrders(customerA, key),
        1
    );

    assert.equal(
        await countOrders(customerB, key),
        1
    );
});

// ======================================================
// C05: DIFFERENT CHECKOUT KEYS
// ======================================================

test("C05 permits independent checkout keys", async () => {

    const first = await runCheckout(
        customerA, newKey()
    );

    const second = await runCheckout(
        customerA, newKey()
    );

    assert.equal(first.replayed, false);
    assert.equal(second.replayed, false);

    assert.notEqual(
        first.orderId,
        second.orderId
    );
});

// ======================================================
// C06: NORMALIZED ADDRESS
// ======================================================

test("C06 replays normalized shipping address", async () => {

    const key = newKey();

    const first = await runCheckout(
        customerA, key
    );

    const second = await runCheckout(
        customerA,
        key,
        {
            shipping_address:
                `  ${BODY.shipping_address}  `
        }
    );

    assert.equal(second.replayed, true);

    assert.equal(
        first.orderId,
        second.orderId
    );
});

// ======================================================
// C07: TRANSACTION ROLLBACK
// ======================================================

test("C07 permits retry after rollback", async () => {

    const key = newKey();

    await assert.rejects(
        () => transaction(async client => {

            await checkout(
                client,
                customerA,
                key,
                BODY
            );

            throw new Error(
                "INTENTIONAL_CHECKOUT_ROLLBACK"
            );
        }),
        /INTENTIONAL_CHECKOUT_ROLLBACK/
    );

    assert.equal(
        await countOrders(customerA, key),
        0
    );

    const retry = await runCheckout(
        customerA, key
    );

    assert.equal(retry.replayed, false);

    assert.equal(
        await countOrders(customerA, key),
        1
    );
});

// ======================================================
// C08: CONCURRENT IDENTICAL CHECKOUT
// ======================================================

test("C08 concurrent requests create one order", async () => {

    const key = newKey();

    const results = await Promise.allSettled([
        runCheckout(customerA, key),
        runCheckout(customerA, key)
    ]);

    for (const result of results) {

        if (result.status === "rejected") {
            throw result.reason;
        }
    }

    const values = results.map(
        result => result.value
    );

    assert.equal(
        values.filter(
            result => !result.replayed
        ).length,
        1
    );

    assert.equal(
        values.filter(
            result => result.replayed
        ).length,
        1
    );

    assert.equal(
        values[0].orderId,
        values[1].orderId
    );

    assert.equal(
        await countOrders(customerA, key),
        1
    );
});

// ======================================================
// C09: CONCURRENT CONFLICTING CHECKOUT
// ======================================================

test("C09 rejects concurrent conflicting requests", async () => {

    const key = newKey();

    const results = await Promise.allSettled([
        runCheckout(customerA, key, BODY),
        runCheckout(
            customerA,
            key,
            DIFFERENT_BODY
        )
    ]);

    const successful = results.filter(
        result => result.status === "fulfilled"
    );

    const rejected = results.filter(
        result => result.status === "rejected"
    );

    assert.equal(successful.length, 1);
    assert.equal(rejected.length, 1);

    assert.ok(
        isConflict(rejected[0].reason)
    );

    assert.equal(
        await countOrders(customerA, key),
        1
    );
});

// ======================================================
// C10: DETERMINISTIC ADVISORY LOCK CONTENTION
// ======================================================

test("C10 observes actual PostgreSQL checkout blocking", async () => {

    const key = newKey();

    let clientA;
    let clientB;
    let observer;
    let pending;

    try {

        clientA = await connect();
        clientB = await connect();
        observer = await connect();

        const pidA = (
            await clientA.query(
                "SELECT pg_backend_pid() AS pid"
            )
        ).rows[0].pid;

        const pidB = (
            await clientB.query(
                "SELECT pg_backend_pid() AS pid"
            )
        ).rows[0].pid;

        assert.notEqual(pidA, pidB);

        await clientA.query(
            "BEGIN ISOLATION LEVEL READ COMMITTED"
        );

        const first = await checkout(
            clientA,
            customerA,
            key,
            BODY
        );

        assert.equal(first.replayed, false);

        await clientB.query(
            "BEGIN ISOLATION LEVEL READ COMMITTED"
        );

        pending = checkout(
            clientB,
            customerA,
            key,
            BODY
        ).then(
            value => ({
                success: true,
                value
            }),
            error => ({
                success: false,
                error
            })
        );

        const deadline = Date.now() + 5000;

        let blocked = false;

        while (Date.now() < deadline) {

            const result = await observer.query(
                `
                SELECT
                    $1::integer = ANY(
                        pg_blocking_pids($2::integer)
                    ) AS blocked
                `,
                [pidA, pidB]
            );

            if (result.rows[0].blocked) {

                blocked = true;
                break;
            }

            await delay(50);
        }

        assert.equal(
            blocked,
            true,
            "Expected advisory lock blocking not observed."
        );

        await clientA.query("COMMIT");

        const second = await pending;

        if (!second.success) {
            throw second.error;
        }

        assert.equal(
            second.value.replayed,
            true
        );

        assert.equal(
            second.value.orderId,
            first.orderId
        );

        await clientB.query("COMMIT");

        const count = await observer.query(
            `
            SELECT COUNT(*)::integer AS count
            FROM public.orders
            WHERE user_id = $1
              AND idempotency_key = $2
            `,
            [customerA, key]
        );

        assert.equal(
            count.rows[0].count,
            1
        );

    } finally {

        // Destroy A's connection to release any
        // remaining transaction locks.

        if (clientA) {
            clientA.release(true);
        }

        try {

            if (pending) {
                await pending;
            }

        } finally {

            if (clientB) {
                clientB.release(true);
            }

            if (observer) {
                observer.release(true);
            }
        }
    }
});

// ======================================================
// END OF REAL CHECKOUT IDEMPOTENCY TESTS
// ======================================================
