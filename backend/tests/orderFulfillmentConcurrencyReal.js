"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { performance } = require("node:perf_hooks");

const {
    createFulfillmentPool
} = require("../utils/fulfillmentDbSafety");

const {
    fulfillOrder
} = require("../utils/orderFulfillment");

const {
    assertReservationConsistency
} = require("../utils/inventoryReservation");

const BATCHES = Object.freeze({
    A: { requests: 10, previous: 0, customerId: 1 },
    B: { requests: 50, previous: 1, customerId: 2 },
    C: { requests: 100, previous: 2, customerId: 1 }
});

const TABLES = [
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
];

// ==================================================
// 1. DATABASE SAFETY
// ==================================================

async function verifyIdentity(client) {

    const result = await client.query(`
        SELECT
            current_database() AS database_name,
            host(inet_server_addr()) AS host,
            inet_server_port() AS port
    `);

    assert.deepEqual(result.rows[0], {
        database_name: "plant_park_fulfillment_test",
        host: "127.0.0.1",
        port: 5432
    });
}

// ==================================================
// 2. DATABASE SNAPSHOT
// ==================================================

async function snapshot(client) {

    const data = {};

    for (const table of TABLES) {

        const result = await client.query(`
            SELECT to_jsonb(t)::text AS record
            FROM public.${table} t
            ORDER BY to_jsonb(t)::text
        `);

        data[table] = result.rows.map(
            row => row.record
        );
    }

    return data;
}

function hash(data) {

    return crypto
        .createHash("sha256")
        .update(JSON.stringify(data))
        .digest("hex");
}

// ==================================================
// 3. READ-ONLY TRANSACTION
// ==================================================

async function readOnly(pool, operation) {

    const client = await pool.connect();

    let discard;

    try {

        await client.query(`
            BEGIN ISOLATION LEVEL
            REPEATABLE READ READ ONLY
        `);

        await verifyIdentity(client);

        const result = await operation(client);

        await client.query("ROLLBACK");

        return result;

    } catch (error) {

        try {
            await client.query("ROLLBACK");
        } catch (rollbackError) {
            discard = rollbackError;
        }

        throw error;

    } finally {

        client.release(discard);
    }
}

// ==================================================
// 4. CONNECTION CAPACITY
// ==================================================

async function verifyCapacity(pool) {

    const clients = [];

    try {

        clients.push(await pool.connect());
        clients.push(await pool.connect());

        const results = await Promise.all(
            clients.map(client => client.query(`
                SELECT
                    current_database() AS database_name,
                    host(inet_server_addr()) AS host,
                    inet_server_port() AS port,
                    pg_backend_pid() AS backend_pid
            `))
        );

        const rows = results.map(
            result => result.rows[0]
        );

        for (const row of rows) {

            assert.equal(
                row.database_name,
                "plant_park_fulfillment_test"
            );

            assert.equal(row.host, "127.0.0.1");
            assert.equal(row.port, 5432);
        }

        assert.notEqual(
            rows[0].backend_pid,
            rows[1].backend_pid
        );

        const capacity = await clients[0].query(`
            SELECT
                current_setting(
                    'max_connections'
                )::integer AS maximum,

                current_setting(
                    'superuser_reserved_connections'
                )::integer AS superuser_reserved,

                current_setting(
                    'reserved_connections'
                )::integer AS reserved,

                (
                    SELECT COUNT(*)::integer
                    FROM pg_stat_activity
                    WHERE backend_type = 'client backend'
                ) AS used
        `);

        const row = capacity.rows[0];

        const headroom =
            row.maximum -
            row.superuser_reserved -
            row.reserved -
            row.used;

        assert.ok(
            headroom >= 10,
            "Insufficient conservative connection headroom."
        );

        console.table(rows);

        console.table([{
            ...row,
            estimated_headroom: headroom
        }]);

        console.log(
            "Simultaneous connections: VERIFIED"
        );

        console.log(
            "Connection capacity: PASSED"
        );

    } finally {

        for (const client of clients) {
            client.release();
        }
    }
}

// ==================================================
// 5. VERIFY PREPARED FIXTURE
// ==================================================

async function loadFixture(pool, name, batch) {

    return readOnly(pool, async client => {

        const before = await snapshot(client);

        const expected = 4 + batch.previous;

        for (const table of [
            "orders",
            "order_items",
            "payment_attempts",
            "payment_transactions"
        ]) {

            assert.equal(
                before[table].length,
                expected
            );
        }

        assert.equal(
            before.order_fulfillments.length,
            expected - 1
        );

        assert.equal(before.cart_items.length, 1);

        assert.equal(
            before.payment_webhook_events.length,
            0
        );

        assert.equal(
            hash(before),
            process.env.FULFILLMENT_FIXTURE_HASH,
            "Prepared fixture snapshot mismatch."
        );

        const result = await client.query(`
            SELECT
                o.id AS order_id,
                o.user_id,
                o.status,
                o.payment_status,
                o.reservation_status,
                o.inventory_deducted,
                o.total_amount,

                EXTRACT(
                    EPOCH FROM
                    o.reservation_expires_at
                    - clock_timestamp()
                )::integer AS remaining_seconds,

                a.id AS attempt_id,
                a.state AS attempt_state,
                a.razorpay_order_id,

                t.id AS transaction_id,
                t.razorpay_payment_id,
                t.provider_status,
                t.processing_status,
                t.amount_paise,
                t.amount_refunded_paise,
                t.currency

            FROM public.orders o

            JOIN public.payment_attempts a
                ON a.order_id = o.id

            JOIN public.payment_transactions t
                ON t.payment_attempt_id = a.id

            WHERE o.idempotency_key = $1
              AND o.user_id = $2
        `, [
            `tpp_concurrency_fixture_${name}`,
            batch.customerId
        ]);

        assert.equal(result.rowCount, 1);

        const row = result.rows[0];

        assert.equal(row.status, "pending");
        assert.equal(row.payment_status, "pending");
        assert.equal(row.reservation_status, "active");
        assert.equal(row.inventory_deducted, false);
        assert.equal(row.total_amount, "548.00");

        assert.ok(
            row.remaining_seconds >= 60,
            "Reservation expired or too close to expiry."
        );

        assert.equal(row.attempt_state, "captured");

        assert.equal(
            row.razorpay_order_id,
            `order_TPPConcurrency${name}`
        );

        assert.equal(
            row.razorpay_payment_id,
            `pay_TPPConcurrency${name}`
        );

        assert.equal(row.provider_status, "captured");
        assert.equal(row.processing_status, "observed");
        assert.equal(String(row.amount_paise), "54800");
        assert.equal(String(row.amount_refunded_paise), "0");
        assert.equal(row.currency, "INR");

        const inventory = await client.query(`
            SELECT stock, reserved_stock
            FROM public.plants
            WHERE id = 1
        `);

        assert.deepEqual(inventory.rows[0], {
            stock: 3 - batch.previous,
            reserved_stock: 1
        });

        const items = await client.query(`
            SELECT plant_id, quantity, price
            FROM public.order_items
            WHERE order_id = $1
        `, [row.order_id]);

        assert.deepEqual(items.rows, [{
            plant_id: 1,
            quantity: 1,
            price: "499.00"
        }]);

        const cart = await client.query(`
            SELECT user_id, plant_id, quantity
            FROM public.cart_items
        `);

        assert.deepEqual(cart.rows, [{
            user_id: batch.customerId,
            plant_id: 1,
            quantity: 1
        }]);

        await assertReservationConsistency(client);

        console.table(result.rows);

        return {
            before,
            reference: {
                orderId: row.order_id,
                attemptId: String(row.attempt_id),
                transactionId: String(row.transaction_id),
                providerPaymentId: row.razorpay_payment_id
            }
        };
    });
}

// ==================================================
// 6. TRACK REAL DATABASE CONNECTIONS
// ==================================================

function createTrackedPool(pool) {

    const stats = {
        acquired: 0,
        released: 0,
        active: 0,
        peakActive: 0,
        commits: 0,
        rollbacks: 0
    };

    const backendPids = new Set();

    const adapter = {

        async connect() {

            const client = await pool.connect();

            stats.acquired++;
            stats.active++;

            stats.peakActive = Math.max(
                stats.peakActive,
                stats.active
            );

            backendPids.add(client.processID);

            let released = false;

            return {

                async query(statement, ...args) {

                    assert.equal(released, false);

                    const source =
                        typeof statement === "string"
                            ? statement
                            : statement.text;

                    const sql = source
                        .trim()
                        .replace(/;$/, "")
                        .toUpperCase();

                    const result = await client.query(
                        statement,
                        ...args
                    );

                    if (sql === "COMMIT") {
                        stats.commits++;
                    }

                    if (sql === "ROLLBACK") {
                        stats.rollbacks++;
                    }

                    return result;
                },

                release(error) {

                    assert.equal(released, false);

                    released = true;

                    stats.released++;
                    stats.active--;

                    client.release(error);
                }
            };
        }
    };

    return {
        adapter,
        stats,
        backendPids
    };
}

// ==================================================
// 7. SIMULTANEOUS REQUEST EXECUTION
// ==================================================

async function executeConcurrentRequests(
    pool,
    batch,
    reference
) {

    const {
        adapter,
        stats,
        backendPids
    } = createTrackedPool(pool);

    let start;

    const gate = new Promise(resolve => {
        start = resolve;
    });

    const requests = Array.from(
        { length: batch.requests },
        (_, index) => (async () => {

            await gate;

            const started = performance.now();

            const result = await fulfillOrder(
                adapter,
                batch.customerId,
                reference
            );

            return {
                request: index + 1,
                elapsedMs:
                    performance.now() - started,
                result
            };
        })()
    );

    const started = performance.now();

    start();

    const settled =
        await Promise.allSettled(requests);

    const elapsed =
        performance.now() - started;

    const successful = settled
        .filter(row => row.status === "fulfilled")
        .map(row => row.value);

    const failed = settled
        .filter(row => row.status === "rejected");

    const original = successful.filter(
        row => row.result.replayed === false
    );

    const replays = successful.filter(
        row => row.result.replayed === true
    );

    console.table([{
        requests: batch.requests,
        successful: successful.length,
        failed: failed.length,
        original: original.length,
        replays: replays.length,
        elapsed_ms: elapsed.toFixed(2),
        distinct_backends: backendPids.size,
        peak_active_connections: stats.peakActive
    }]);

    console.table([stats]);

    if (failed.length > 0) {

        console.table(
            failed.map(row => ({
                code: row.reason?.code ||
                    row.reason?.name,
                message: row.reason?.message
            }))
        );
    }

    assert.equal(failed.length, 0);

    assert.equal(
        successful.length,
        batch.requests
    );

    assert.equal(original.length, 1);

    assert.equal(
        replays.length,
        batch.requests - 1
    );

    for (const row of successful) {

        assert.equal(row.result.fulfilled, true);

        assert.equal(
            row.result.order.id,
            reference.orderId
        );

        assert.equal(
            row.result.order.status,
            "confirmed"
        );

        assert.equal(
            row.result.order.payment_status,
            "paid"
        );
    }

    assert.equal(stats.acquired, batch.requests);
    assert.equal(stats.released, batch.requests);
    assert.equal(stats.commits, batch.requests);
    assert.equal(stats.rollbacks, 0);
    assert.equal(stats.active, 0);

    assert.ok(
        stats.peakActive >= 2,
        "Actual overlapping connections not observed."
    );

    assert.ok(
        backendPids.size >= 2,
        "Multiple PostgreSQL backends not observed."
    );

    console.log("Concurrent requests: PASSED");

    console.log(
        "Multiple real PostgreSQL connections: VERIFIED"
    );
}

// ==================================================
// 8. PRESERVE PREVIOUS RECORDS
// ==================================================

function assertPreviousRecords(
    before,
    after,
    table,
    targetId
) {

    const unrelated = records =>
        records.filter(record =>
            String(JSON.parse(record).id) !==
                String(targetId)
        );

    assert.deepEqual(
        unrelated(after[table]),
        unrelated(before[table]),
        `Previous records changed: ${table}`
    );
}

// ==================================================
// 9. INDEPENDENT COMMITTED STATE AUDIT
// ==================================================

async function auditCommitted(
    pool,
    batch,
    fixture
) {

    return readOnly(pool, async client => {

        const { before, reference } = fixture;

        const after = await snapshot(client);

        const expected = 4 + batch.previous;

        for (const table of [
            "orders",
            "order_items",
            "payment_attempts",
            "payment_transactions",
            "order_fulfillments"
        ]) {

            assert.equal(
                after[table].length,
                expected
            );
        }

        assert.equal(after.cart_items.length, 0);

        const result = await client.query(`
            SELECT
                o.id,
                o.status,
                o.payment_status,
                o.inventory_deducted,
                o.reservation_status,

                a.state AS attempt_state,

                t.provider_status,
                t.processing_status,
                t.amount_refunded_paise,

                f.amount_paise,

                (
                    f.amount_paise = a.amount_paise
                    AND f.amount_paise = t.amount_paise
                    AND f.amount_paise = o.total_amount * 100
                    AND f.currency = 'INR'
                    AND a.currency = 'INR'
                    AND t.currency = 'INR'
                    AND o.razorpay_order_id =
                        a.razorpay_order_id
                    AND o.razorpay_payment_id =
                        t.razorpay_payment_id
                ) AS binding_valid

            FROM public.orders o

            JOIN public.payment_attempts a
                ON a.order_id = o.id

            JOIN public.payment_transactions t
                ON t.payment_attempt_id = a.id

            JOIN public.order_fulfillments f
                ON f.order_id = o.id
                AND f.payment_attempt_id = a.id
                AND f.payment_transaction_id = t.id

            WHERE o.id = $1
              AND a.id = $2
              AND t.id = $3
        `, [
            reference.orderId,
            reference.attemptId,
            reference.transactionId
        ]);

        assert.equal(result.rowCount, 1);

        const row = result.rows[0];

        assert.equal(row.status, "confirmed");
        assert.equal(row.payment_status, "paid");
        assert.equal(row.inventory_deducted, true);
        assert.equal(row.reservation_status, "consumed");
        assert.equal(row.attempt_state, "completed");
        assert.equal(row.provider_status, "captured");
        assert.equal(row.processing_status, "completed");
        assert.equal(String(row.amount_refunded_paise), "0");
        assert.equal(String(row.amount_paise), "54800");
        assert.equal(row.binding_valid, true);

        const inventory = await client.query(`
            SELECT id, stock, reserved_stock, is_active
            FROM public.plants
            ORDER BY id
        `);

        assert.deepEqual(inventory.rows, [
            {
                id: 1,
                stock: 2 - batch.previous,
                reserved_stock: 0,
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

        await assertReservationConsistency(client);

        assertPreviousRecords(
            before,
            after,
            "orders",
            reference.orderId
        );

        assertPreviousRecords(
            before,
            after,
            "payment_attempts",
            reference.attemptId
        );

        assertPreviousRecords(
            before,
            after,
            "payment_transactions",
            reference.transactionId
        );

        for (const record of before.order_fulfillments) {

            assert.ok(
                after.order_fulfillments.includes(record),
                "Previous fulfillment changed."
            );
        }

        const changedTables = new Set([
            "orders",
            "payment_attempts",
            "payment_transactions",
            "order_fulfillments",
            "plants",
            "cart_items"
        ]);

        for (const table of TABLES) {

            if (!changedTables.has(table)) {

                assert.deepEqual(
                    after[table],
                    before[table],
                    `Unexpected change: ${table}`
                );
            }
        }

        const oldPlants = before.plants.map(JSON.parse);
        const newPlants = after.plants.map(JSON.parse);

        for (const oldPlant of oldPlants) {

            const current = newPlants.find(
                plant => plant.id === oldPlant.id
            );

            assert.ok(current);

            if (oldPlant.id === 1) {

                assert.deepEqual(current, {
                    ...oldPlant,
                    stock: oldPlant.stock - 1,
                    reserved_stock: 0
                });

            } else {

                assert.deepEqual(current, oldPlant);
            }
        }

        const financials = await client.query(`
            SELECT
                (
                    SELECT SUM(total_amount) * 100
                    FROM public.orders
                ) AS order_paise,

                (
                    SELECT SUM(amount_paise)
                    FROM public.payment_transactions
                ) AS payment_paise,

                (
                    SELECT SUM(amount_paise)
                    FROM public.order_fulfillments
                ) AS fulfillment_paise
        `);

        const total =
            349300 + (batch.previous + 1) * 54800;

        for (const value of Object.values(
            financials.rows[0]
        )) {

            assert.equal(Number(value), total);
        }

        console.table(result.rows);
        console.table(inventory.rows);
        console.table(financials.rows);

        console.log("Committed state audit: PASSED");
        console.log("Inventory deducted: EXACTLY 1");
        console.log("Previous fulfillments: PRESERVED");
        console.log("Financial discrepancy: ZERO");

        return after;
    });
}

// ==================================================
// 10. MAIN
// ==================================================

async function main() {

    assert.equal(
        process.env.FULFILLMENT_CONCURRENCY_APPROVAL,
        "EXECUTE_LOCAL_CONCURRENCY_TEST"
    );

    const name = process.argv[2];

    assert.ok(
        Object.hasOwn(BATCHES, name),
        "Batch must be A, B or C."
    );

    const batch = BATCHES[name];

    const pool = createFulfillmentPool();

    try {

        console.log(
            "\n===== CONNECTION SAFETY ====="
        );

        await verifyCapacity(pool);

        console.log(
            "\n===== FIXTURE VALIDATION ====="
        );

        const fixture = await loadFixture(
            pool,
            name,
            batch
        );

        console.log(
            "\n===== CONCURRENT FULFILLMENT ====="
        );

        await executeConcurrentRequests(
            pool,
            batch,
            fixture.reference
        );

        console.log(
            "\n===== INDEPENDENT COMMITTED AUDIT ====="
        );

        const after = await auditCommitted(
            pool,
            batch,
            fixture
        );

        console.log(
            `\n===== BATCH ${name} PASSED =====`
        );

        console.log(
            `Concurrent requests: ${batch.requests}`
        );

        console.log("Original fulfillments: 1");

        console.log(
            `Idempotent replays: ${batch.requests - 1}`
        );

        console.log("Failed requests: 0");
        console.log("Duplicate fulfillments: 0");
        console.log("Inventory deduction: EXACTLY 1");

        console.log(
            `Physical stock: ${2 - batch.previous}`
        );

        console.log("Reserved stock: 0");

        console.log(
            `Fulfillment records: ${4 + batch.previous}`
        );

        console.log(
            "FINAL_BASELINE_SHA256=" + hash(after)
        );

        console.log("Actual Razorpay requests: NONE");
        console.log("Production changes: NONE");

    } finally {

        await pool.end();
    }
}

main().catch(error => {

    console.error(
        "Concurrency test stopped:",
        error.code || error.name,
        error.message
    );

    console.error(
        "Inspect committed database state before retrying."
    );

    process.exitCode = 1;
});