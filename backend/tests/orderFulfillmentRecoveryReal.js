"use strict";

// ==================================================
// THE PLANT PARK
// H.7.5(E.3-E.4)
// REAL POSTGRESQL FAILURE INJECTION
// DISPOSABLE LOCAL DATABASE ONLY
// ==================================================

const assert = require("node:assert/strict");

const {
    createFulfillmentPool
} = require("../utils/fulfillmentDbSafety");

const {
    fulfillOrder
} = require("../utils/orderFulfillment");

const CUSTOMER_ID = 2;

const REFERENCE = Object.freeze({
    orderId: 386,
    attemptId: "135",
    transactionId: "86",
    providerPaymentId: "pay_TPPRecovery002"
});

const TABLES = Object.freeze([
    "users",
    "categories",
    "plants",
    "orders",
    "order_items",
    "cart_items",
    "favorites",
    "payment_attempts",
    "payment_transactions",
    "payment_webhook_events",
    "order_fulfillments",
    "admins",
    "admin_audit_logs",
    "admin_auth_verifications",
    "admin_invitations",
    "admin_permission_assignments",
    "admin_permissions",
    "auth_verifications"
]);

// ==================================================
// 1. READ-ONLY DATABASE OPERATIONS
// ==================================================

async function readDatabase(pool, operation) {

    const client = await pool.connect();

    let started = false;
    let discard;

    try {

        await client.query(`
            BEGIN ISOLATION LEVEL
            REPEATABLE READ READ ONLY
        `);

        started = true;

        await client.query(`
            SET LOCAL statement_timeout = '15s'
        `);

        const result = await operation(client);

        await client.query("ROLLBACK");

        started = false;

        return result;

    } catch (error) {

        if (started) {

            try {

                await client.query("ROLLBACK");

            } catch (rollbackError) {

                discard = rollbackError;
            }
        }

        throw error;

    } finally {

        client.release(discard);
    }
}

// ==================================================
// 2. COMPLETE DATABASE SNAPSHOT
// ==================================================

async function readSnapshot(client) {

    const snapshot = {};

    for (const table of TABLES) {

        const result = await client.query(`
            SELECT to_jsonb(t)::text AS record
            FROM public.${table} t
            ORDER BY to_jsonb(t)::text
        `);

        snapshot[table] = result.rows.map(
            row => row.record
        );
    }

    return snapshot;
}

// ==================================================
// 3. VERIFY RECOVERY BASELINE
// ==================================================

async function validateBaseline(client) {

    const identity = await client.query(`
        SELECT
            current_database() AS database_name,
            host(inet_server_addr()) AS host,
            inet_server_port() AS port,
            current_setting(
                'transaction_read_only'
            ) AS read_only
    `);

    assert.deepEqual(identity.rows[0], {
        database_name: "plant_park_fulfillment_test",
        host: "127.0.0.1",
        port: 5432,
        read_only: "on"
    });

    const users = await client.query(`
        SELECT id, email
        FROM public.users
        ORDER BY id
    `);

    assert.deepEqual(users.rows, [
        {
            id: 1,
            email: "customer-a@example.test"
        },
        {
            id: 2,
            email: "customer-b@example.test"
        }
    ]);

    const plants = await client.query(`
        SELECT id, stock, reserved_stock, is_active
        FROM public.plants
        ORDER BY id
    `);

    assert.deepEqual(plants.rows, [
        {
            id: 1,
            stock: 7,
            reserved_stock: 2,
            is_active: true
        },
        {
            id: 2,
            stock: 0,
            reserved_stock: 0,
            is_active: true
        },
        {
            id: 3,
            stock: 5,
            reserved_stock: 0,
            is_active: false
        }
    ]);

    const orders = await client.query(`
        SELECT
            id,
            user_id,
            status,
            payment_status,
            total_amount,
            inventory_deducted,
            reservation_status,
            idempotency_key
        FROM public.orders
        ORDER BY id
    `);

    assert.deepEqual(orders.rows, [
        {
            id: 385,
            user_id: 1,
            status: "confirmed",
            payment_status: "paid",
            total_amount: "1497.00",
            inventory_deducted: true,
            reservation_status: "consumed",
            idempotency_key:
                "tpp_fulfillment_fixture_001"
        },
        {
            id: 386,
            user_id: 2,
            status: "pending",
            payment_status: "pending",
            total_amount: "998.00",
            inventory_deducted: false,
            reservation_status: "active",
            idempotency_key:
                "tpp_recovery_fixture_002"
        }
    ]);

    const payment = await client.query(`
        SELECT
            a.id AS attempt_id,
            a.state AS attempt_state,
            a.amount_paise AS attempt_amount,
            a.currency AS attempt_currency,
            t.id AS transaction_id,
            t.razorpay_payment_id,
            t.provider_status,
            t.processing_status,
            t.amount_paise AS payment_amount,
            t.currency AS payment_currency,
            t.amount_refunded_paise
        FROM public.payment_attempts a
        JOIN public.payment_transactions t
          ON t.payment_attempt_id = a.id
        WHERE a.order_id = $1
    `, [REFERENCE.orderId]);

    assert.equal(payment.rowCount, 1);

    const row = payment.rows[0];

    assert.equal(
        String(row.attempt_id),
        REFERENCE.attemptId
    );

    assert.equal(
        String(row.transaction_id),
        REFERENCE.transactionId
    );

    assert.equal(row.attempt_state, "captured");
    assert.equal(row.provider_status, "captured");
    assert.equal(row.processing_status, "observed");

    assert.equal(
        row.razorpay_payment_id,
        REFERENCE.providerPaymentId
    );

    assert.equal(String(row.attempt_amount), "99800");
    assert.equal(String(row.payment_amount), "99800");
    assert.equal(String(row.amount_refunded_paise), "0");

    assert.equal(row.attempt_currency, "INR");
    assert.equal(row.payment_currency, "INR");

    const items = await client.query(`
        SELECT order_id, plant_id, quantity, price
        FROM public.order_items
        ORDER BY order_id
    `);

    assert.deepEqual(items.rows, [
        {
            order_id: 385,
            plant_id: 1,
            quantity: 3,
            price: "499.00"
        },
        {
            order_id: 386,
            plant_id: 1,
            quantity: 2,
            price: "499.00"
        }
    ]);

    const carts = await client.query(`
        SELECT user_id, plant_id, quantity
        FROM public.cart_items
        ORDER BY user_id, plant_id
    `);

    assert.deepEqual(carts.rows, [
        {
            user_id: 1,
            plant_id: 1,
            quantity: 2
        },
        {
            user_id: 2,
            plant_id: 1,
            quantity: 2
        }
    ]);

    const ledger = await client.query(`
        SELECT order_id, amount_paise, currency
        FROM public.order_fulfillments
    `);

    assert.equal(ledger.rowCount, 1);
    assert.equal(ledger.rows[0].order_id, 385);
    assert.equal(
        String(ledger.rows[0].amount_paise),
        "149700"
    );
    assert.equal(ledger.rows[0].currency, "INR");

    const counts = await client.query(`
        SELECT
            (SELECT count(*)::integer
             FROM public.payment_attempts) AS attempts,

            (SELECT count(*)::integer
             FROM public.payment_transactions) AS payments,

            (SELECT count(*)::integer
             FROM public.payment_webhook_events) AS webhooks
    `);

    assert.deepEqual(counts.rows[0], {
        attempts: 2,
        payments: 2,
        webhooks: 0
    });

    const consistency = await client.query(`
        SELECT p.id
        FROM public.plants p
        LEFT JOIN (
            SELECT
                oi.plant_id,
                SUM(oi.quantity) AS expected
            FROM public.order_items oi
            JOIN public.orders o
              ON o.id = oi.order_id
            WHERE o.reservation_status = 'active'
            GROUP BY oi.plant_id
        ) r ON r.plant_id = p.id
        WHERE p.reserved_stock <>
              COALESCE(r.expected, 0)
    `);

    assert.equal(consistency.rowCount, 0);
}

// ==================================================
// 4. RESERVATION EXPIRY PROTECTION
// ==================================================

async function verifyReservation(pool, minimumSeconds) {

    return readDatabase(pool, async client => {

        const result = await client.query(`
            SELECT
                reservation_expires_at,
                FLOOR(
                    EXTRACT(
                        EPOCH FROM
                        reservation_expires_at -
                        clock_timestamp()
                    )
                )::integer AS remaining_seconds
            FROM public.orders
            WHERE id = $1
              AND user_id = $2
              AND reservation_status = 'active'
        `, [
            REFERENCE.orderId,
            CUSTOMER_ID
        ]);

        assert.equal(result.rowCount, 1);

        const row = result.rows[0];

        if (row.remaining_seconds < minimumSeconds) {

            const error = new Error(
                "Reservation expired or insufficient time. " +
                "Remaining seconds: " +
                row.remaining_seconds
            );

            error.code = "RECOVERY_RESERVATION_TIME";

            throw error;
        }

        return row.remaining_seconds;
    });
}

// ==================================================
// 5. FAILURE SCENARIOS
// ==================================================

const SCENARIOS = Object.freeze([
    {
        id: "F01",
        name: "After inventory deduction",
        match: sql =>
            sql.startsWith("update public.plants ") &&
            sql.includes("reserved_stock")
    },
    {
        id: "F02",
        name: "After fulfillment marker insertion",
        match: sql =>
            sql.startsWith(
                "insert into public.order_fulfillments "
            )
    },
    {
        id: "F03",
        name: "After payment transaction completion",
        match: sql =>
            sql.startsWith(
                "update public.payment_transactions "
            )
    },
    {
        id: "F04",
        name: "After payment attempt completion",
        match: sql =>
            sql.startsWith(
                "update public.payment_attempts "
            )
    },
    {
        id: "F05",
        name: "After order confirmation",
        match: sql =>
            sql.startsWith("update public.orders ")
    },
    {
        id: "F06",
        name: "After cart adjustment",
        match: sql =>
            sql.startsWith("delete from public.cart_items ")
    },
    {
        id: "F07",
        name: "Immediately before COMMIT",
        beforeCommit: true,
        match: sql => sql === "commit"
    }
]);

// ==================================================
// 6. REAL DATABASE FAILURE ADAPTER
// ==================================================

function createFailureAdapter(pool, scenario) {

    const trace = {
        connections: 0,
        releases: 0,
        injected: 0,
        rollbackCompleted: 0,
        commitForwarded: 0,
        writesCompleted: 0
    };

    const injectedError = new Error(
        `CONTROLLED_FAILURE:${scenario.id}`
    );

    injectedError.code = "TEST_INJECTED_FAILURE";

    function inject() {

        trace.injected++;

        throw injectedError;
    }

    const adapter = {

        async connect() {

            const realClient = await pool.connect();

            trace.connections++;

            return {

                async query(statement, ...args) {

                    const source =
                        typeof statement === "string"
                            ? statement
                            : statement.text;

                    const sql = source
                        .trim()
                        .replace(/\s+/g, " ")
                        .replace(/;$/, "")
                        .toLowerCase();

                    // Never permit a real COMMIT in
                    // rollback-only test scenarios.

                    if (sql === "commit") {

                        if (scenario.beforeCommit) {

                            inject();
                        }

                        throw new Error(
                            "Unexpected COMMIT: " +
                            "failure boundary not reached."
                        );
                    }

                    const result = await realClient.query(
                        statement,
                        ...args
                    );

                    if (sql === "rollback") {

                        trace.rollbackCompleted++;
                    }

                    const isWrite =
                        /^(insert|update|delete)\s/.test(sql);

                    if (isWrite && result.rowCount > 0) {

                        trace.writesCompleted++;
                    }

                    // Inject only AFTER PostgreSQL
                    // successfully executes the mutation.

                    if (
                        !scenario.beforeCommit &&
                        scenario.match(sql)
                    ) {

                        assert.equal(
                            result.rowCount,
                            1,
                            "Expected one affected record."
                        );

                        inject();
                    }

                    return result;
                },

                release(error) {

                    trace.releases++;

                    realClient.release(error);
                }
            };
        },

        async query() {

            throw new Error(
                "Direct pool queries prohibited."
            );
        }
    };

    return {
        adapter,
        trace,
        injectedError
    };
}

// ==================================================
// 7. VERIFY ALL COMMITTED RECORDS
// ==================================================

async function assertUnchanged(pool, baseline, label) {

    const current = await readDatabase(
        pool,
        readSnapshot
    );

    for (const table of TABLES) {

        assert.deepEqual(
            current[table],
            baseline[table],
            `${label}: Changed records in ${table}`
        );
    }
}

// ==================================================
// 8. EXECUTE ONE FAILURE SCENARIO
// ==================================================

async function executeScenario(
    pool,
    baseline,
    scenario
) {

    await verifyReservation(pool, 30);

    const {
        adapter,
        trace,
        injectedError
    } = createFailureAdapter(pool, scenario);

    await assert.rejects(

        () => fulfillOrder(
            adapter,
            CUSTOMER_ID,
            REFERENCE
        ),

        error => {

            assert.equal(
                error,
                injectedError,
                "Unexpected failure instead of injected error."
            );

            return true;
        }
    );

    assert.equal(trace.connections, 1);
    assert.equal(trace.releases, 1);
    assert.equal(trace.injected, 1);
    assert.equal(trace.rollbackCompleted, 1);
    assert.equal(trace.commitForwarded, 0);

    assert.ok(
        trace.writesCompleted >= 1,
        "No actual database mutation occurred."
    );

    await assertUnchanged(
        pool,
        baseline,
        scenario.id
    );

    await readDatabase(
        pool,
        validateBaseline
    );

    console.log(
        `${scenario.id} ${scenario.name}: PASS`
    );

    console.log(
        `  Actual SQL mutations: ${trace.writesCompleted}`
    );

    console.log("  PostgreSQL rollback: VERIFIED");
    console.log("  All 18 table snapshots: UNCHANGED");
    console.log("  Connection released: VERIFIED");

    return trace;
}

// ==================================================
// 9. MAIN EXECUTION
// ==================================================

async function main() {

    if (
        process.env.FULFILLMENT_FAILURE_APPROVAL !==
        "TEST_LOCAL_ROLLBACK"
    ) {

        throw new Error(
            "Explicit rollback testing approval required."
        );
    }

    const pool = createFulfillmentPool();

    try {

        console.log("\n===== BASELINE VALIDATION =====");

        const baseline = await readDatabase(
            pool,
            async client => {

                await validateBaseline(client);

                return readSnapshot(client);
            }
        );

        console.log("Committed baseline: PASSED");

        const remaining = await verifyReservation(
            pool,
            120
        );

        console.log(
            `Reservation remaining: ${remaining} seconds`
        );

        console.log(
            "\n===== REAL POSTGRESQL FAILURE TESTS ====="
        );

        let passed = 0;

        let mutations = 0;

        for (const scenario of SCENARIOS) {

            const trace = await executeScenario(
                pool,
                baseline,
                scenario
            );

            mutations += trace.writesCompleted;

            passed++;
        }

        console.log("\n===== FINAL DATABASE AUDIT =====");

        await assertUnchanged(
            pool,
            baseline,
            "Final audit"
        );

        await readDatabase(
            pool,
            validateBaseline
        );

        assert.equal(passed, 7);

        console.log(
            "\n===== H.7.5(E.3-E.4) PASSED ====="
        );

        console.log(
            `Failure scenarios: ${passed}/7`
        );

        console.log(
            `Actual SQL mutations rolled back: ${mutations}`
        );

        console.log("Complete rollback: PASSED");
        console.log("Database snapshots: UNCHANGED");
        console.log("Original fulfillment: PRESERVED");
        console.log("Recovery order: PENDING");
        console.log("Physical stock: 7");
        console.log("Reserved stock: 2");
        console.log("Available stock: 5");
        console.log("Successful fulfillment: NOT EXECUTED");
        console.log("Actual Razorpay requests: NONE");
        console.log("Production changes: NONE");

    } finally {

        await pool.end();
    }
}

main().catch(error => {

    console.error(
        "Recovery testing stopped:",
        error.code || error.name,
        error.message
    );

    process.exitCode = 1;
});