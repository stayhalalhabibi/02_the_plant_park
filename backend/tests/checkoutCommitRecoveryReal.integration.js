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
    getOrder,
    UncertainCommitError,
    isUncertainCommitError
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
    "commit_recovery_" +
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

        await assertReservationConsistency(client);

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

        await assertReservationConsistency(client);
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
// 7. FAULT-INJECTION HELPERS
// ======================================================

// Real PostgreSQL with application-level fault injection.

function connectionError(message) {

    const error = new Error(message);

    error.code = "ECONNRESET";

    return error;
}

function createFaultPool(mode) {

    const allowed = new Set([
        "before_commit",
        "after_commit",
        "after_commit_rollback_failure",
        "operation_failure",
        "operation_rollback_failure"
    ]);

    assert.ok(allowed.has(mode));

    const trace = {
        commitAttempts: 0,
        actualCommits: 0,
        injectedFailures: 0,
        operationFailures: 0,
        rollbackAttempts: 0,
        rollbackFailures: 0,
        releaseCalls: 0,
        discarded: false
    };

    let connected = false;

    const database = {

        async connect() {

            assert.equal(
                connected,
                false,
                "Fault adapter is single-use"
            );

            connected = true;

            const client = await safePool.connect();

            let injected = false;

            return {

                async query(sql, ...args) {

                    const command =
                        typeof sql === "string"
                            ? sql
                                .replace(/\s+/g, " ")
                                .trim()
                                .toUpperCase()
                            : "";

                    // COMMIT boundary fault injection.

                    if (command === "COMMIT") {

                        trace.commitAttempts++;

                        if (mode === "before_commit") {

                            injected = true;
                            trace.injectedFailures++;

                            throw connectionError(
                                "Synthetic failure before COMMIT"
                            );
                        }

                        const result = await client.query(
                            sql,
                            ...args
                        );

                        assert.equal(
                            result.command,
                            "COMMIT"
                        );

                        trace.actualCommits++;

                        if (
                            mode === "after_commit" ||
                            mode === "after_commit_rollback_failure"
                        ) {

                            injected = true;
                            trace.injectedFailures++;

                            throw connectionError(
                                "Synthetic lost COMMIT acknowledgment"
                            );
                        }

                        return result;
                    }

                    // Explicit rollback handling.

                    if (command === "ROLLBACK") {

                        trace.rollbackAttempts++;

                        if (
                            injected &&
                            (
                                mode === "operation_rollback_failure" ||
                                mode === "after_commit_rollback_failure"
                            )
                        ) {

                            trace.rollbackFailures++;

                            throw connectionError(
                                "Synthetic rollback connection failure"
                            );
                        }

                        return client.query(
                            sql,
                            ...args
                        );
                    }

                    // Execute actual database operation.

                    const result = await client.query(
                        sql,
                        ...args
                    );

                    // Inject failure after transactional order-item
                    // writes, but before COMMIT is attempted.

                    if (
                        !injected &&
                        (
                            mode === "operation_failure" ||
                            mode === "operation_rollback_failure"
                        ) &&
                        command.startsWith(
                            "INSERT INTO PUBLIC.ORDER_ITEMS"
                        )
                    ) {

                        assert.ok(result.rowCount > 0);

                        injected = true;

                        trace.injectedFailures++;
                        trace.operationFailures++;

                        throw connectionError(
                            "Synthetic pre-COMMIT operation failure"
                        );
                    }

                    return result;
                },

                release(discard = false) {

                    trace.releaseCalls++;

                    trace.discarded = Boolean(discard);

                    // Always destroy the fault-injected physical
                    // connection for integration test safety.
                    //
                    // Record the application's actual disposal
                    // decision separately.

                    client.release(true);
                }
            };
        }
    };

    return {
        database,
        trace
    };
}

// ======================================================
// 8. STRUCTURED UNCERTAIN COMMIT ASSERTION
// ======================================================

function assertUncertainCommit(error) {

    assert.ok(
        error instanceof UncertainCommitError
    );

    assert.equal(
        isUncertainCommitError(error),
        true
    );

    assert.equal(
        error.code,
        "DATABASE_COMMIT_UNCERTAIN"
    );

    assert.equal(error.status, 503);

    assert.equal(
        error.commitOutcome,
        "unknown"
    );

    assert.equal(
        error.recoveryRequired,
        true
    );

    assert.equal(
        error.safeToRetryAutomatically,
        false
    );

    assert.ok(error.cause instanceof Error);

    assert.equal(
        error.cause.code,
        "ECONNRESET"
    );

    return true;
}

// ======================================================
// 9. DATABASE RECOVERY SNAPSHOT
// ======================================================

async function recoverySnapshot() {

    const tables = [
    "users",
    "categories",
    "plants",
    "cart_items",
    "favorites",
    "orders",
    "order_items",
    "payment_attempts",
    "payment_transactions",
    "order_fulfillments",
    "payment_webhook_events",
    "payment_webhook_payloads",
    "payment_webhook_deliveries",
    "payment_recovery_jobs",
    "admins",
    "admin_permissions",
    "admin_permission_assignments",
    "admin_invitations",
    "admin_auth_verifications",
    "admin_audit_logs",
    "admin_audit_operations",
    "auth_verifications"
];

    const client = await safePool.connect();

    let discard = false;

    try {

        await client.query(
            "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"
        );

        const snapshot = {};

        for (const table of tables) {

            const result = await client.query(`
                SELECT to_jsonb(t)::text AS record
                FROM public.${table} AS t
                ORDER BY to_jsonb(t)::text
            `);

            snapshot[table] =
                result.rows.map(row => row.record);
        }

        await client.query("ROLLBACK");

        return snapshot;

    } catch (error) {

        discard = true;

        try {

            await client.query("ROLLBACK");

        } catch {

            // Connection will be discarded.
        }

        throw error;

    } finally {

        client.release(discard);
    }
}

// ======================================================
// 10. RECOVERED ORDER VALIDATION
// ======================================================

async function assertRecoveryOrder(
    customerId,
    key,
    quantity
) {

    const result = await query(`
        SELECT
            o.id,
            o.user_id,
            o.total_amount,
            o.status,
            o.payment_status,
            o.reservation_status,
            o.inventory_deducted,
            oi.quantity,
            oi.plant_id
        FROM public.orders AS o
        JOIN public.order_items AS oi
            ON oi.order_id = o.id
        WHERE o.user_id = $1
          AND o.idempotency_key = $2
    `, [customerId, key]);

    assert.equal(result.rows.length, 1);

    const order = result.rows[0];

    assert.equal(order.user_id, customerId);
    assert.equal(order.quantity, quantity);
    assert.equal(order.plant_id, monstera.id);

    assert.equal(order.status, "pending");
    assert.equal(order.payment_status, "pending");
    assert.equal(order.reservation_status, "active");
    assert.equal(order.inventory_deducted, false);

    const expectedPricing =
        require("../utils/pricing").calculatePricing([
            {
                price: monstera.price,
                quantity
            }
        ]);

    assert.equal(
        order.total_amount,
        expectedPricing.total_amount
    );

    await checkConsistency();

    return order;
}

// ======================================================
// 11. SIMULATED COMMITTED CHECKOUT
// ======================================================

async function simulateCommittedCheckout(
    quantity = 4,
    mode = "after_commit"
) {

    await addCart(
        customerA,
        monstera.id,
        quantity
    );

    const key = newKey();

    const fault = createFaultPool(mode);

    await assert.rejects(
        checkout(
            customerA,
            key,
            BODY,
            fault.database
        ),
        assertUncertainCommit
    );

    assert.equal(fault.trace.commitAttempts, 1);
    assert.equal(fault.trace.actualCommits, 1);
    assert.equal(fault.trace.injectedFailures, 1);
    assert.equal(fault.trace.operationFailures, 0);
    assert.equal(fault.trace.rollbackAttempts, 0);
    assert.equal(fault.trace.rollbackFailures, 0);
    assert.equal(fault.trace.releaseCalls, 1);
    assert.equal(fault.trace.discarded, true);

    const order = await assertRecoveryOrder(
        customerA,
        key,
        quantity
    );

    assert.deepEqual(
        await inventory(monstera.id),
        {
            stock: 10,
            reserved_stock: quantity,
            available_stock: 10 - quantity
        }
    );

    assert.equal((await counts()).orders, 1);
    assert.equal((await counts()).items, 1);

    return {
        key,
        order,
        trace: fault.trace
    };
}

// ======================================================
// 12. CHECKOUT COMMIT RECOVERY TESTS
// ======================================================

// ------------------------------------------------------
// CR01: COMMIT invocation fails before transmission.
// ------------------------------------------------------

test("CR01: uncertain COMMIT before transmission preserves database state", async () => {

    await addCart(customerA, monstera.id, 4);

    const key = newKey();

    const baseline = await recoverySnapshot();

    const fault = createFaultPool("before_commit");

    await assert.rejects(
        checkout(
            customerA,
            key,
            BODY,
            fault.database
        ),
        assertUncertainCommit
    );

    assert.equal(fault.trace.commitAttempts, 1);
    assert.equal(fault.trace.actualCommits, 0);
    assert.equal(fault.trace.injectedFailures, 1);
    assert.equal(fault.trace.operationFailures, 0);
    assert.equal(fault.trace.rollbackAttempts, 0);
    assert.equal(fault.trace.rollbackFailures, 0);
    assert.equal(fault.trace.releaseCalls, 1);
    assert.equal(fault.trace.discarded, true);

    // Destroying the connection must leave no committed writes.

    assert.deepEqual(
        await recoverySnapshot(),
        baseline
    );

    await checkConsistency();

    // Explicit recovery using the original checkout key.

    const retry = await checkout(customerA, key);

    assert.equal(retry.replayed, false);

    await assertRecoveryOrder(
        customerA,
        key,
        4
    );

    assert.equal((await counts()).orders, 1);
    assert.equal((await counts()).reserved, 4);
});

// ------------------------------------------------------
// CR02: Actual COMMIT with acknowledgment loss.
// ------------------------------------------------------

test("CR02: committed checkout is recovered using original key", async () => {

    const { key, order } =
        await simulateCommittedCheckout();

    const committed = await recoverySnapshot();

    const retry = await checkout(customerA, key);

    assert.equal(retry.replayed, true);
    assert.equal(retry.order.id, order.id);
    assert.equal(retry.items[0].quantity, 4);
    assert.equal(retry.order.total_amount, "1199.00");

    assert.deepEqual(
        await recoverySnapshot(),
        committed
    );
});

// ------------------------------------------------------
// CR03 and CR04: Repeated checkout retries.
// ------------------------------------------------------

for (const [id, repetitions] of [
    ["CR03", 10],
    ["CR04", 100]
]) {

    test(
        `${id}: ${repetitions} retries preserve committed order`,
        async () => {

            const { key, order } =
                await simulateCommittedCheckout();

            const committed = await recoverySnapshot();

            for (let i = 0; i < repetitions; i++) {

                const retry = await checkout(
                    customerA,
                    key
                );

                assert.equal(retry.replayed, true);
                assert.equal(retry.order.id, order.id);
                assert.equal(retry.items.length, 1);
                assert.equal(retry.items[0].quantity, 4);
            }

            assert.deepEqual(
                await recoverySnapshot(),
                committed
            );

            assert.equal((await counts()).orders, 1);
            assert.equal((await counts()).reserved, 4);

            await checkConsistency();
        }
    );
}

// ------------------------------------------------------
// CR05: Changed request payload.
// ------------------------------------------------------

test("CR05: conflicting address cannot replace committed checkout", async () => {

    const { key } =
        await simulateCommittedCheckout();

    const committed = await recoverySnapshot();

    await assert.rejects(
        checkout(customerA, key, {
            shipping_address:
                "Different synthetic recovery address"
        }),
        { code: "IDEMPOTENCY_CONFLICT" }
    );

    assert.deepEqual(
        await recoverySnapshot(),
        committed
    );
});

// ------------------------------------------------------
// CR06: Different checkout key.
// ------------------------------------------------------

test("CR06: different key cannot duplicate unresolved checkout", async () => {

    await simulateCommittedCheckout();

    const committed = await recoverySnapshot();

    await assert.rejects(
        checkout(customerA, newKey()),
        { code: "PENDING_CHECKOUT_EXISTS" }
    );

    assert.deepEqual(
        await recoverySnapshot(),
        committed
    );
});

// ------------------------------------------------------
// CR07: Customer isolation.
// ------------------------------------------------------

test("CR07: same key remains independent across customers", async () => {

    const { key, order } =
        await simulateCommittedCheckout(4);

    await addCart(
        customerB,
        monstera.id,
        2
    );

    const other = await checkout(customerB, key);

    assert.equal(other.replayed, false);
    assert.notEqual(other.order.id, order.id);

    await assertRecoveryOrder(
        customerA,
        key,
        4
    );

    await assertRecoveryOrder(
        customerB,
        key,
        2
    );

    assert.equal((await counts()).orders, 2);
    assert.equal((await counts()).reserved, 6);

    const retry = await checkout(customerA, key);

    assert.equal(retry.order.id, order.id);
    assert.equal(retry.replayed, true);
});

// ------------------------------------------------------
// CR08: Cart modification after committed checkout.
// ------------------------------------------------------

test("CR08: cart changes do not alter recovered order", async () => {

    const { key, order } =
        await simulateCommittedCheckout(4);

    await query(`
        UPDATE public.cart_items
        SET quantity = 2
        WHERE user_id = $1
          AND plant_id = $2
    `, [customerA, monstera.id]);

    const committed = await recoverySnapshot();

    const retry = await checkout(customerA, key);

    assert.equal(retry.replayed, true);
    assert.equal(retry.order.id, order.id);
    assert.equal(retry.items[0].quantity, 4);

    assert.deepEqual(
        await recoverySnapshot(),
        committed
    );

    assert.equal((await counts()).reserved, 4);
});

// ------------------------------------------------------
// CR09: Uncertain COMMIT must never attempt rollback.
// ------------------------------------------------------

test("CR09: uncertain COMMIT avoids rollback and preserves committed order", async () => {

    const { key, order, trace } =
        await simulateCommittedCheckout(
            4,
            "after_commit_rollback_failure"
        );

    assert.equal(trace.commitAttempts, 1);
    assert.equal(trace.actualCommits, 1);
    assert.equal(trace.injectedFailures, 1);

    // The adapter would reject rollback if attempted.
    // The transaction manager must never reach that path.

    assert.equal(trace.rollbackAttempts, 0);
    assert.equal(trace.rollbackFailures, 0);

    assert.equal(trace.releaseCalls, 1);
    assert.equal(trace.discarded, true);

    const committed = await recoverySnapshot();

    const retry = await checkout(customerA, key);

    assert.equal(retry.replayed, true);
    assert.equal(retry.order.id, order.id);

    assert.deepEqual(
        await recoverySnapshot(),
        committed
    );

    assert.equal((await counts()).orders, 1);
    assert.equal((await counts()).reserved, 4);

    await checkConsistency();
});

// ------------------------------------------------------
// CR10: Uncertain connection disposal.
// ------------------------------------------------------

test("CR10: uncertain COMMIT must discard connection", async () => {

    const { key, order, trace } =
        await simulateCommittedCheckout();

    const retry = await checkout(customerA, key);

    assert.equal(retry.replayed, true);
    assert.equal(retry.order.id, order.id);

    await checkConsistency();

    assert.equal(
        trace.discarded,
        true,
        "Transaction manager must discard connection after uncertain COMMIT"
    );
});

// ======================================================
// 13. ADDITIONAL PRE-COMMIT FAILURE SAFETY
// ======================================================

// CR11: Genuine operation failure with successful rollback.
// CR12: Genuine operation failure with failed rollback.

for (const scenario of [

    {
        id: "CR11",
        name: "operation failure rolls back all writes",
        mode: "operation_failure",
        rollbackFailures: 0,
        discarded: false
    },

    {
        id: "CR12",
        name: "rollback failure discards connection without persisting writes",
        mode: "operation_rollback_failure",
        rollbackFailures: 1,
        discarded: true
    }

]) {

    test(
        `${scenario.id}: ${scenario.name}`,
        async () => {

            await addCart(
                customerA,
                monstera.id,
                4
            );

            const key = newKey();

            const baseline = await recoverySnapshot();

            const fault = createFaultPool(
                scenario.mode
            );

            await assert.rejects(

                checkout(
                    customerA,
                    key,
                    BODY,
                    fault.database
                ),

                error => {

                    assert.equal(
                        error.code,
                        "ECONNRESET"
                    );

                    assert.equal(
                        error.message,
                        "Synthetic pre-COMMIT operation failure"
                    );

                    assert.equal(
                        isUncertainCommitError(error),
                        false
                    );

                    return true;
                }
            );

            assert.equal(
                fault.trace.commitAttempts,
                0
            );

            assert.equal(
                fault.trace.actualCommits,
                0
            );

            assert.equal(
                fault.trace.injectedFailures,
                1
            );

            assert.equal(
                fault.trace.operationFailures,
                1
            );

            assert.equal(
                fault.trace.rollbackAttempts,
                1
            );

            assert.equal(
                fault.trace.rollbackFailures,
                scenario.rollbackFailures
            );

            assert.equal(
                fault.trace.releaseCalls,
                1
            );

            assert.equal(
                fault.trace.discarded,
                scenario.discarded
            );

            // All transactional writes must disappear.

            assert.deepEqual(
                await recoverySnapshot(),
                baseline
            );

            await checkConsistency();

            // Explicit recovery using the original checkout key.

            const retry = await checkout(
                customerA,
                key
            );

            assert.equal(
                retry.replayed,
                false
            );

            await assertRecoveryOrder(
                customerA,
                key,
                4
            );

            assert.equal(
                (await counts()).orders,
                1
            );

            assert.equal(
                (await counts()).items,
                1
            );

            assert.equal(
                (await counts()).reserved,
                4
            );

            await checkConsistency();
        }
    );
}

// ======================================================
// 14. FINAL DATABASE CLEANUP AND VERIFICATION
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

const finalSnapshot = await recoverySnapshot();

assert.equal(
    Object.keys(finalSnapshot).length,
    22,
    "Unexpected final snapshot table count"
);

for (const table of [
    "payment_webhook_payloads",
    "payment_webhook_deliveries",
    "payment_recovery_jobs",
    "admin_audit_operations"
]) {
    assert.deepEqual(
        finalSnapshot[table],
        [],
        `Unexpected records in ${table}`
    );
}

console.log(
    "PASS: All four new migration tables remain empty."
);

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

// ======================================================
// END OF CHECKOUT COMMIT RECOVERY INTEGRATION TESTS
// ======================================================