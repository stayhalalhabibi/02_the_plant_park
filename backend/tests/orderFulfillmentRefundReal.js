"use strict";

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

const CUSTOMER_ID = 1;

const REFERENCE = Object.freeze({
    orderId: 387,
    attemptId: "136",
    transactionId: "87",
    providerPaymentId: "pay_TPPUncertain003"
});

const EXPECTED_HASH =
    "cc938829feb0e3dcc8b0ee3dbe05621e8fa80c0e078380e615ee7e7593f7d3bd";

const REFUND_ERROR =
    "FULFILLMENT_REFUND_REVIEW_REQUIRED";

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
// 1. DATABASE IDENTITY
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
// 3. VERIFY COMPLETE BASELINE
// ==================================================

async function validateBaseline(client) {

    await verifyIdentity(client);

    const snapshot = await readSnapshot(client);

    assert.equal(
        snapshotHash(snapshot),
        EXPECTED_HASH,
        "Verified database baseline changed."
    );

    assert.equal(snapshot.orders.length, 3);
    assert.equal(snapshot.order_items.length, 3);
    assert.equal(snapshot.payment_attempts.length, 3);
    assert.equal(snapshot.payment_transactions.length, 3);
    assert.equal(snapshot.order_fulfillments.length, 3);
    assert.equal(snapshot.cart_items.length, 0);
    assert.equal(snapshot.payment_webhook_events.length, 0);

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

    const state = await client.query(`
        SELECT
            o.id,
            o.user_id,
            o.status,
            o.payment_status,
            o.inventory_deducted,
            o.reservation_status,
            o.total_amount,

            a.id AS attempt_id,
            a.state AS attempt_state,

            t.id AS transaction_id,
            t.provider_status,
            t.processing_status,
            t.amount_paise,
            t.amount_refunded_paise,
            t.razorpay_payment_id,

            f.id AS fulfillment_id

        FROM public.orders o

        JOIN public.payment_attempts a
            ON a.order_id = o.id

        JOIN public.payment_transactions t
            ON t.payment_attempt_id = a.id

        JOIN public.order_fulfillments f
            ON f.order_id = o.id
            AND f.payment_attempt_id = a.id
            AND f.payment_transaction_id = t.id

        WHERE o.id = 387
    `);

    assert.equal(state.rowCount, 1);

    const row = state.rows[0];

    assert.equal(row.user_id, 1);
    assert.equal(row.status, "confirmed");
    assert.equal(row.payment_status, "paid");
    assert.equal(row.inventory_deducted, true);
    assert.equal(row.reservation_status, "consumed");
    assert.equal(row.total_amount, "998.00");

    assert.equal(String(row.attempt_id), "136");
    assert.equal(row.attempt_state, "completed");

    assert.equal(String(row.transaction_id), "87");
    assert.equal(row.provider_status, "captured");
    assert.equal(row.processing_status, "completed");
    assert.equal(String(row.amount_paise), "99800");
    assert.equal(String(row.amount_refunded_paise), "0");

    assert.equal(
        row.razorpay_payment_id,
        REFERENCE.providerPaymentId
    );

    const inventory = await client.query(`
        SELECT id, stock, reserved_stock, is_active
        FROM public.plants
        ORDER BY id
    `);

    assert.deepEqual(inventory.rows, [
        {
            id: 1,
            stock: 3,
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

    return snapshot;
}

// ==================================================
// 4. SAVEPOINT TRANSACTION ADAPTER
// ==================================================
//
// The outer transaction remains controlled by the test.
// Service BEGIN, COMMIT and ROLLBACK are mapped to
// PostgreSQL savepoint operations.
//
// No service operation can commit the outer transaction.
// ==================================================

function createSavepointAdapter(client) {

    const trace = {
        connections: 0,
        releases: 0,
        begins: 0,
        commits: 0,
        rollbacks: 0,
        unexpectedWrites: 0
    };

    let active = false;

    const adapter = {

        async connect() {

            assert.equal(active, false);

            trace.connections++;

            let released = false;
            let started = false;

            return {

                async query(statement, ...args) {

                    assert.equal(released, false);

                    const source =
                        typeof statement === "string"
                            ? statement
                            : statement.text;

                    const sql = source
                        .trim()
                        .replace(/\s+/g, " ")
                        .replace(/;$/, "")
                        .toUpperCase();

                    if (
                        sql === "BEGIN" ||
                        sql ===
                        "BEGIN ISOLATION LEVEL READ COMMITTED"
                    ) {

                        assert.equal(started, false);

                        await client.query(
                            "SAVEPOINT fulfillment_replay"
                        );

                        started = true;
                        active = true;
                        trace.begins++;

                        return { command: "BEGIN" };
                    }

                    if (sql === "COMMIT") {

                        assert.equal(started, true);

                        await client.query(
                            "RELEASE SAVEPOINT fulfillment_replay"
                        );

                        started = false;
                        active = false;
                        trace.commits++;

                        return { command: "COMMIT" };
                    }

                    if (sql === "ROLLBACK") {

                        assert.equal(started, true);

                        await client.query(
                            "ROLLBACK TO SAVEPOINT fulfillment_replay"
                        );

                        await client.query(
                            "RELEASE SAVEPOINT fulfillment_replay"
                        );

                        started = false;
                        active = false;
                        trace.rollbacks++;

                        return { command: "ROLLBACK" };
                    }

                    assert.equal(
                        started,
                        true,
                        "Query outside service transaction"
                    );

                    // Existing fulfillment replay should
                    // require no data mutation.

                    if (
                        !sql.startsWith("SELECT ") &&
                        !sql.startsWith("SET LOCAL ")
                    ) {

                        trace.unexpectedWrites++;

                        throw new Error(
                            "Unexpected mutation during replay."
                        );
                    }

                    return client.query(
                        statement,
                        ...args
                    );
                },

                release(error) {

                    assert.equal(released, false);
                    assert.equal(started, false);
                    assert.equal(active, false);
                    assert.ok(
                        error === undefined || error === false,
                        "Unexpected connection discard request."
                    );

                    released = true;
                    trace.releases++;
                }
            };
        },

        async query() {

            throw new Error(
                "Unexpected direct pool query."
            );
        }
    };

    return {
        adapter,
        trace
    };
}

// ==================================================
// 5. NORMAL COMPLETED PAYMENT REPLAY
// ==================================================

async function assertNormalReplay(pool) {

    const result = await fulfillOrder(
        pool,
        CUSTOMER_ID,
        REFERENCE
    );

    assert.equal(result.fulfilled, true);
    assert.equal(result.replayed, true);
    assert.equal(result.order.id, 387);
    assert.equal(result.order.status, "confirmed");
    assert.equal(result.order.payment_status, "paid");
}

// ==================================================
// 6. SYNTHETIC REFUND EVIDENCE
// ==================================================

async function simulateRefund(client, amount, full) {

    const result = await client.query(`
        UPDATE public.payment_transactions

        SET
            amount_refunded_paise = $1,

            provider_status =
                CASE WHEN $2::boolean
                    THEN 'refunded'
                    ELSE 'captured'
                END,

            updated_at = clock_timestamp()

        WHERE id = 87
          AND payment_attempt_id = 136
          AND razorpay_payment_id =
              'pay_TPPUncertain003'
          AND amount_paise = 99800
          AND currency = 'INR'
          AND processing_status = 'completed'
          AND amount_refunded_paise = 0
          AND provider_status = 'captured'

        RETURNING
            id,
            provider_status,
            processing_status,
            amount_refunded_paise
    `, [amount, full]);

    assert.equal(result.rowCount, 1);

    const row = result.rows[0];

    assert.equal(String(row.id), "87");

    assert.equal(
        String(row.amount_refunded_paise),
        String(amount)
    );

    assert.equal(
        row.provider_status,
        full ? "refunded" : "captured"
    );

    assert.equal(
        row.processing_status,
        "completed"
    );
}

// ==================================================
// 7. VERIFY ONLY TARGET PAYMENT CHANGED
// ==================================================

function assertRefundIsolation(before, after) {

    for (const table of TABLES) {

        if (table !== "payment_transactions") {

            assert.deepEqual(
                after[table],
                before[table],
                `Unexpected change in ${table}`
            );
        }
    }

    const unaffected = records =>
        records.filter(record =>
            String(JSON.parse(record).id) !== "87"
        );

    assert.equal(
        after.payment_transactions.length,
        before.payment_transactions.length
    );

    assert.deepEqual(
        unaffected(after.payment_transactions),
        unaffected(before.payment_transactions)
    );

    const original = before.payment_transactions
        .map(JSON.parse)
        .find(row => String(row.id) === "87");

    const current = after.payment_transactions
        .map(JSON.parse)
        .find(row => String(row.id) === "87");

    assert.ok(original);
    assert.ok(current);

    const permittedFields = new Set([
        "amount_refunded_paise",
        "provider_status",
        "updated_at"
    ]);

    for (const key of Object.keys(original)) {

        if (!permittedFields.has(key)) {

            assert.deepEqual(
                current[key],
                original[key],
                `Unexpected payment change: ${key}`
            );
        }
    }
}

// ==================================================
// 8. EXACT REFUND REJECTION
// ==================================================

async function assertRefundRejected(adapter) {

    await assert.rejects(
        () => fulfillOrder(
            adapter,
            CUSTOMER_ID,
            REFERENCE
        ),
        error => {

            assert.equal(
                error.code,
                REFUND_ERROR
            );

            return true;
        }
    );
}

// ==================================================
// 9. INDIVIDUAL REFUND SCENARIO
// ==================================================

async function testRefund(
    client,
    adapter,
    baseline,
    scenario
) {

    await client.query(
        "SAVEPOINT refund_scenario"
    );

    try {

        await simulateRefund(
            client,
            scenario.amount,
            scenario.full
        );

        const refundedSnapshot =
            await readSnapshot(client);

        assertRefundIsolation(
            baseline,
            refundedSnapshot
        );

        for (
            let index = 0;
            index < scenario.replays;
            index++
        ) {

            await assertRefundRejected(adapter);

            const current =
                await readSnapshot(client);

            assert.deepEqual(
                current,
                refundedSnapshot,
                "Rejected replay modified database records."
            );
        }

        await assertReservationConsistency(client);

        console.log(
            `${scenario.name}: PASS`
        );

        console.log(
            `  Refund amount: ${scenario.amount} paise`
        );

        console.log(
            `  Rejected replays: ${scenario.replays}/${scenario.replays}`
        );

        console.log(
            `  Error code: ${REFUND_ERROR}`
        );

        console.log(
            "  Fulfillment ledger: PRESERVED"
        );

        console.log(
            "  Inventory and carts: UNCHANGED"
        );

    } finally {

        await client.query(
            "ROLLBACK TO SAVEPOINT refund_scenario"
        );

        await client.query(
            "RELEASE SAVEPOINT refund_scenario"
        );
    }

    assert.deepEqual(
        await readSnapshot(client),
        baseline
    );

    console.log(
        "  Scenario rollback: VERIFIED"
    );
}

// ==================================================
// 10. INDEPENDENT READ-ONLY AUDIT
// ==================================================

async function independentAudit(pool) {

    const client = await pool.connect();

    let discard;

    try {

        await client.query(`
            BEGIN ISOLATION LEVEL
            REPEATABLE READ READ ONLY
        `);

        const snapshot =
            await validateBaseline(client);

        await client.query("ROLLBACK");

        return snapshot;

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
// 11. EXECUTE REFUND PROTECTION TESTS
// ==================================================

async function runRefundTests(pool, baseline) {

    const client = await pool.connect();

    let discard;
    let started = false;

    try {

        await client.query(`
            BEGIN ISOLATION LEVEL READ COMMITTED
        `);

        started = true;

        await client.query(`
            SET LOCAL lock_timeout = '5s'
        `);

        await client.query(`
            SET LOCAL statement_timeout = '15s'
        `);

        await verifyIdentity(client);

        await client.query(`
            SELECT pg_advisory_xact_lock(
                20261208,
                704
            )
        `);

        await client.query(`
            SELECT pg_advisory_xact_lock(
                90211,
                1
            )
        `);

        assert.deepEqual(
            await validateBaseline(client),
            baseline
        );

        const {
            adapter,
            trace
        } = createSavepointAdapter(client);

        console.log(
            "\n===== F01: NORMAL COMPLETED REPLAY ====="
        );

        await assertNormalReplay(adapter);

        assert.deepEqual(
            await readSnapshot(client),
            baseline
        );

        console.log("F01: PASS");

        console.log(
            "\n===== REFUND REJECTION SCENARIOS ====="
        );

        const scenarios = [

            {
                name: "F02: Minimum partial refund",
                amount: 1,
                full: false,
                replays: 1
            },

            {
                name: "F03: Partial refund INR 100",
                amount: 10000,
                full: false,
                replays: 1
            },

            {
                name: "F04: Near-full partial refund",
                amount: 99799,
                full: false,
                replays: 1
            },

            {
                name: "F05: Full refund",
                amount: 99800,
                full: true,
                replays: 1
            },

            {
                name: "F06: Repeated refunded replay",
                amount: 99800,
                full: true,
                replays: 100
            }
        ];

        for (const scenario of scenarios) {

            await testRefund(
                client,
                adapter,
                baseline,
                scenario
            );
        }

        assert.equal(trace.connections, 105);
        assert.equal(trace.releases, 105);
        assert.equal(trace.begins, 105);
        assert.equal(trace.commits, 1);
        assert.equal(trace.rollbacks, 104);
        assert.equal(trace.unexpectedWrites, 0);

        console.log(
            "\n===== F07: FULFILLMENT PRESERVATION ====="
        );

        assert.deepEqual(
            await readSnapshot(client),
            baseline
        );

        console.log("F07: PASS");

        console.table([trace]);

        await client.query("ROLLBACK");

        started = false;

        console.log(
            "Outer PostgreSQL transaction: ROLLED BACK"
        );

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
// 12. MAIN
// ==================================================

async function main() {

    if (
        process.env.FULFILLMENT_REFUND_APPROVAL !==
        "TEST_LOCAL_REFUND_REPLAY"
    ) {

        throw new Error(
            "Explicit refund test approval required."
        );
    }

    const pool = createFulfillmentPool();

    try {

        console.log(
            "\n===== BASELINE VALIDATION ====="
        );

        const baseline =
            await independentAudit(pool);

        console.log(
            "Baseline SHA256:",
            snapshotHash(baseline)
        );

        await runRefundTests(pool, baseline);

        console.log(
            "\n===== F08: INDEPENDENT ROLLBACK AUDIT ====="
        );

        const restored =
            await independentAudit(pool);

        assert.deepEqual(restored, baseline);

        console.log("F08: PASS");

        console.log(
            "\n===== F09: NORMAL REPLAY AFTER ROLLBACK ====="
        );

        await assertNormalReplay(pool);

        const final =
            await independentAudit(pool);

        assert.deepEqual(final, baseline);

        console.log("F09: PASS");

        console.log(
            "\n===== FINAL SNAPSHOT AUDIT ====="
        );

        console.log(
            "Before SHA256:",
            snapshotHash(baseline)
        );

        console.log(
            "After SHA256: ",
            snapshotHash(final)
        );

        console.log(
            "\n===== H.7.5(F) PASSED ====="
        );

        console.log("Test groups: 9/9");
        console.log("Refunded replay rejections: 104/104");
        console.log("Normal successful replays: 2/2");
        console.log("Table snapshots unchanged: 18/18");
        console.log("Snapshot SHA256: IDENTICAL");
        console.log("Synthetic refund changes: ROLLED BACK");
        console.log("Original fulfillment ledger: PRESERVED");
        console.log("Duplicate inventory deductions: NONE");
        console.log("Automatic restocking: NONE");
        console.log("Physical Monstera stock: 3");
        console.log("Reserved stock: 0");
        console.log("Fulfillment records: 3");
        console.log("Actual Razorpay requests: NONE");
        console.log("Production changes: NONE");

    } finally {

        await pool.end();
    }
}

main().catch(error => {

    console.error(
        "Refund replay test stopped:",
        error.code || error.name,
        error.message
    );

    console.error(
        "Inspect database state before retrying."
    );

    process.exitCode = 1;
});