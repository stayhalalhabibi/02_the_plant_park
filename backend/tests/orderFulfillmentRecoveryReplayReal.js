"use strict";

// ==================================================
// THE PLANT PARK
// H.7.5(E.6.A-B)
// REAL DATABASE IDEMPOTENT RECOVERY REPLAY
// ==================================================

const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const {
    createFulfillmentPool
} = require("../utils/fulfillmentDbSafety");

const {
    fulfillOrder
} = require("../utils/orderFulfillment");

const {
    assertReservationConsistency
} = require("../utils/inventoryReservation");

const CUSTOMER_ID = 2;
const REPLAY_COUNT = 100;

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
// 1. GUARDED READ-ONLY TRANSACTION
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

    const tables = await client.query(`
        SELECT tablename
        FROM pg_catalog.pg_tables
        WHERE schemaname = 'public'
        ORDER BY tablename
    `);

    assert.deepEqual(
        tables.rows.map(row => row.tablename),
        [...TABLES].sort()
    );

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

function snapshotHash(snapshot) {

    return crypto
        .createHash("sha256")
        .update(JSON.stringify(snapshot))
        .digest("hex");
}

// ==================================================
// 3. VERIFY COMMITTED BASELINE
// ==================================================

async function validateBaseline(client) {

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
            stock: 5,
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

    const orders = await client.query(`
        SELECT
            id,
            user_id,
            status,
            payment_status,
            inventory_deducted,
            reservation_status,
            total_amount
        FROM public.orders
        ORDER BY id
    `);

    assert.deepEqual(orders.rows, [
        {
            id: 385,
            user_id: 1,
            status: "confirmed",
            payment_status: "paid",
            inventory_deducted: true,
            reservation_status: "consumed",
            total_amount: "1497.00"
        },
        {
            id: 386,
            user_id: 2,
            status: "confirmed",
            payment_status: "paid",
            inventory_deducted: true,
            reservation_status: "consumed",
            total_amount: "998.00"
        }
    ]);

    const payment = await client.query(`
        SELECT
            a.id AS attempt_id,
            a.state AS attempt_state,
            a.razorpay_order_id,

            t.id AS transaction_id,
            t.razorpay_payment_id,
            t.provider_status,
            t.processing_status,
            t.amount_paise,
            t.amount_refunded_paise,
            t.currency,

            f.order_id,
            f.amount_paise AS fulfillment_amount

        FROM public.payment_attempts a

        JOIN public.payment_transactions t
          ON t.payment_attempt_id = a.id

        JOIN public.order_fulfillments f
          ON f.payment_attempt_id = a.id
         AND f.payment_transaction_id = t.id

        WHERE a.order_id = $1
    `, [REFERENCE.orderId]);

    assert.equal(payment.rowCount, 1);

    const row = payment.rows[0];

    assert.equal(String(row.attempt_id), "135");
    assert.equal(String(row.transaction_id), "86");

    assert.equal(row.attempt_state, "completed");
    assert.equal(row.provider_status, "captured");
    assert.equal(row.processing_status, "completed");

    assert.equal(
        row.razorpay_order_id,
        "order_TPPRecovery002"
    );

    assert.equal(
        row.razorpay_payment_id,
        REFERENCE.providerPaymentId
    );

    assert.equal(String(row.amount_paise), "99800");

    assert.equal(
        String(row.fulfillment_amount),
        "99800"
    );

    assert.equal(
        String(row.amount_refunded_paise),
        "0"
    );

    assert.equal(row.currency, "INR");
    assert.equal(row.order_id, 386);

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
        }
    ]);

    const counts = await client.query(`
        SELECT
            (SELECT count(*)::integer
             FROM public.orders) AS orders,

            (SELECT count(*)::integer
             FROM public.order_items) AS items,

            (SELECT count(*)::integer
             FROM public.payment_attempts) AS attempts,

            (SELECT count(*)::integer
             FROM public.payment_transactions) AS payments,

            (SELECT count(*)::integer
             FROM public.order_fulfillments) AS fulfillments,

            (SELECT count(*)::integer
             FROM public.payment_webhook_events) AS webhooks
    `);

    assert.deepEqual(counts.rows[0], {
        orders: 2,
        items: 2,
        attempts: 2,
        payments: 2,
        fulfillments: 2,
        webhooks: 0
    });

    await assertReservationConsistency(client);
}

// ==================================================
// 4. REPLAY-ONLY DATABASE ADAPTER
// ==================================================
//
// All actual service queries run against PostgreSQL.
// The transaction is forced to be read-only.
// Any attempted data mutation must fail.
//
// SELECT FOR UPDATE is permitted by the adapter,
// but PostgreSQL prohibits it in read-only transactions.
// Therefore, we use a normal transaction and explicitly
// reject mutation statements before forwarding them.
// ==================================================

function createReplayAdapter(pool) {

    const trace = {
        connections: 0,
        releases: 0,
        commits: 0,
        rollbacks: 0,
        blockedQueries: 0
    };

    const adapter = {

        async connect() {

            const client = await pool.connect();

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

                    const allowed =
                        sql === "begin" ||
                        sql.startsWith("begin isolation level ") ||
                        sql === "commit" ||
                        sql === "rollback" ||
                        sql.startsWith("set local ") ||
                        sql.startsWith("select ");

                    const forbidden =
                        sql.includes(";") ||
                        /\b(insert|update|delete|truncate|alter|drop|create|grant|revoke)\b/
                            .test(
                                sql.replace(
                                    /\bfor update\b/g,
                                    "for lock"
                                )
                            );

                    if (!allowed || forbidden) {

                        trace.blockedQueries++;

                        throw new Error(
                            "Unexpected replay SQL blocked."
                        );
                    }

                    const result = await client.query(
                        statement,
                        ...args
                    );

                    if (sql === "commit") {

                        trace.commits++;
                    }

                    if (sql === "rollback") {

                        trace.rollbacks++;
                    }

                    return result;
                },

                release(error) {

                    trace.releases++;

                    client.release(error);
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
        trace
    };
}

// ==================================================
// 5. COMPARE COMPLETE SNAPSHOTS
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

    assert.equal(
        snapshotHash(current),
        snapshotHash(baseline)
    );

    return snapshotHash(current);
}

// ==================================================
// 6. EXECUTE REPLAY
// ==================================================

async function executeReplay(adapter) {

    const result = await fulfillOrder(
        adapter,
        CUSTOMER_ID,
        REFERENCE
    );

    assert.equal(result.fulfilled, true);
    assert.equal(result.replayed, true);

    assert.equal(result.order.id, 386);
    assert.equal(result.order.status, "confirmed");
    assert.equal(result.order.payment_status, "paid");

    return result;
}

// ==================================================
// 7. MAIN EXECUTION
// ==================================================

async function main() {

    if (
        process.env.FULFILLMENT_REPLAY_APPROVAL !==
        "TEST_LOCAL_REPLAY"
    ) {

        throw new Error(
            "Explicit local replay approval required."
        );
    }

    const pool = createFulfillmentPool();

    try {

        console.log("\n===== COMMITTED BASELINE =====");

        const baseline = await readDatabase(
            pool,
            async client => {

                await validateBaseline(client);

                return readSnapshot(client);
            }
        );

        const beforeHash = snapshotHash(baseline);

        console.log("Database baseline: PASSED");
        console.log("Tables captured: 18");
        console.log("Before SHA256:", beforeHash);

        const {
            adapter,
            trace
        } = createReplayAdapter(pool);

        console.log(
            "\n===== 100 SEQUENTIAL REPLAYS ====="
        );

        const started = process.hrtime.bigint();

        for (
            let index = 1;
            index <= REPLAY_COUNT;
            index++
        ) {

            await executeReplay(adapter);

            await assertUnchanged(
                pool,
                baseline,
                `Replay ${index}`
            );

            if (index % 10 === 0) {

                console.log(
                    `Replays ${index}/${REPLAY_COUNT}: PASS`
                );
            }
        }

        const elapsedMs = Number(
            process.hrtime.bigint() - started
        ) / 1e6;

        assert.equal(
            trace.connections,
            REPLAY_COUNT
        );

        assert.equal(
            trace.releases,
            REPLAY_COUNT
        );

        assert.equal(
            trace.commits,
            REPLAY_COUNT
        );

        assert.equal(trace.rollbacks, 0);
        assert.equal(trace.blockedQueries, 0);

        console.log("\n===== FINAL DATABASE AUDIT =====");

        await readDatabase(
            pool,
            validateBaseline
        );

        const afterHash = await assertUnchanged(
            pool,
            baseline,
            "Final audit"
        );

        assert.equal(beforeHash, afterHash);

        console.log("Before SHA256:", beforeHash);
        console.log("After SHA256: ", afterHash);

        console.log(
            "\n===== H.7.5(E.6.A-B) PASSED ====="
        );

        console.log("Sequential replays: 100/100");
        console.log("Replay transactions committed: 100");
        console.log("Connections released: 100/100");
        console.log("Unexpected mutation queries: 0");
        console.log("Table snapshots unchanged: 18/18");
        console.log("Snapshot SHA256: IDENTICAL");
        console.log("Duplicate fulfillment records: 0");
        console.log("Physical stock: 5");
        console.log("Reserved stock: 0");
        console.log("Available stock: 5");
        console.log("Fulfillment records: 2");
        console.log("Customer A cart: PRESERVED");
        console.log("Customer B cart: EMPTY");

        console.log(
            "Elapsed including snapshot audits:",
            elapsedMs.toFixed(2),
            "ms"
        );

        console.log("Actual Razorpay requests: NONE");
        console.log("Production changes: NONE");

    } finally {

        await pool.end();
    }
}

main().catch(error => {

    console.error(
        "Replay testing stopped:",
        error.code || error.name,
        error.message
    );

    process.exitCode = 1;
});