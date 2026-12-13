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
const REPLAY_COUNT = 100;

const REFERENCE = Object.freeze({
    orderId: 387,
    attemptId: "136",
    transactionId: "87",
    providerPaymentId: "pay_TPPUncertain003"
});

const EXPECTED_BASELINE =
    "3f01dd996201a40134fe5f11ef84547fb967eaf313a69b8c752f492b1a5c1cd9";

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
// 2. GUARDED READ-ONLY TRANSACTION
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

        await verifyIdentity(client);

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
// 3. COMPLETE DATABASE SNAPSHOT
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
// 4. READ EXACT PAYMENT REFERENCE
// ==================================================

async function readState(client) {

    const result = await client.query(`
        SELECT
            o.id AS order_id,
            o.user_id,
            o.total_amount,
            o.status,
            o.payment_status,
            o.inventory_deducted,
            o.reservation_status,
            o.idempotency_key,

            o.razorpay_order_id,
            o.razorpay_payment_id,

            o.reservation_expires_at >
                clock_timestamp() AS reservation_live,

            FLOOR(
                EXTRACT(
                    EPOCH FROM
                    o.reservation_expires_at -
                    clock_timestamp()
                )
            )::integer AS remaining_seconds,

            a.id AS attempt_id,
            a.state AS attempt_state,
            a.amount_paise AS attempt_amount,
            a.currency AS attempt_currency,
            a.razorpay_order_id AS provider_order_id,

            t.id AS transaction_id,
            t.razorpay_payment_id AS provider_payment_id,
            t.provider_status,
            t.processing_status,
            t.amount_paise AS payment_amount,
            t.currency AS payment_currency,
            t.amount_refunded_paise,

            oi.quantity,
            oi.price,

            p.stock,
            p.reserved_stock,

            p.stock - p.reserved_stock
                AS available_stock

        FROM public.orders o

        JOIN public.payment_attempts a
          ON a.order_id = o.id

        JOIN public.payment_transactions t
          ON t.payment_attempt_id = a.id

        JOIN public.order_items oi
          ON oi.order_id = o.id

        JOIN public.plants p
          ON p.id = oi.plant_id

        WHERE o.id = $1
          AND o.user_id = $2
          AND a.id = $3
          AND t.id = $4
          AND p.id = 1

    `, [
        REFERENCE.orderId,
        CUSTOMER_ID,
        REFERENCE.attemptId,
        REFERENCE.transactionId
    ]);

    assert.equal(result.rowCount, 1);

    return result.rows[0];
}

// ==================================================
// 5. VERIFY PAYMENT IDENTITY
// ==================================================

function validateIdentity(row) {

    assert.equal(row.order_id, 387);
    assert.equal(row.user_id, 1);
    assert.equal(row.total_amount, "998.00");

    assert.equal(
        row.idempotency_key,
        "tpp_uncertain_fixture_003"
    );

    assert.equal(String(row.attempt_id), "136");
    assert.equal(String(row.transaction_id), "87");

    assert.equal(
        row.provider_order_id,
        "order_TPPUncertain003"
    );

    assert.equal(
        row.provider_payment_id,
        REFERENCE.providerPaymentId
    );

    assert.equal(String(row.attempt_amount), "99800");
    assert.equal(String(row.payment_amount), "99800");

    assert.equal(row.attempt_currency, "INR");
    assert.equal(row.payment_currency, "INR");

    assert.equal(row.provider_status, "captured");

    assert.equal(
        String(row.amount_refunded_paise),
        "0"
    );

    assert.equal(row.quantity, 2);
    assert.equal(row.price, "499.00");
}

// ==================================================
// 6. PRE-COMMIT VALIDATION
// ==================================================

async function validateBefore(client) {

    const snapshot = await readSnapshot(client);

    assert.equal(
        snapshotHash(snapshot),
        EXPECTED_BASELINE,
        "Database baseline changed."
    );

    const row = await readState(client);

    validateIdentity(row);

    assert.equal(row.status, "pending");
    assert.equal(row.payment_status, "pending");
    assert.equal(row.inventory_deducted, false);
    assert.equal(row.reservation_status, "active");

    assert.equal(row.attempt_state, "captured");
    assert.equal(row.processing_status, "observed");

    assert.equal(row.stock, 5);
    assert.equal(row.reserved_stock, 2);
    assert.equal(row.available_stock, 3);

    assert.equal(
        row.reservation_live,
        true,
        "Synthetic reservation expired."
    );

    assert.ok(
        row.remaining_seconds >= 60,
        "Insufficient reservation time."
    );

    assert.equal(snapshot.orders.length, 3);
    assert.equal(snapshot.order_items.length, 3);
    assert.equal(snapshot.payment_attempts.length, 3);
    assert.equal(snapshot.payment_transactions.length, 3);
    assert.equal(snapshot.order_fulfillments.length, 2);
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

    await assertReservationConsistency(client);

    console.log(
        "Reservation remaining:",
        row.remaining_seconds,
        "seconds"
    );

    return snapshot;
}

// ==================================================
// 7. LOST COMMIT ACKNOWLEDGMENT ADAPTER
// ==================================================
//
// Executes a real PostgreSQL COMMIT.
// After PostgreSQL acknowledges success to the adapter,
// the adapter throws instead of returning the result
// to the fulfillment service.
//
// This simulates application-level acknowledgment loss.
// It does not simulate an actual network disconnection.
// ==================================================

function createUncertainCommitAdapter(pool) {

    const injectedError = new Error(
        "Simulated lost COMMIT acknowledgment"
    );

    injectedError.code = "TEST_COMMIT_ACK_LOST";

    const trace = {
        connections: 0,
        releases: 0,
        actualCommits: 0,
        acknowledgmentFailures: 0,
        rollbackRequestsAfterCommit: 0,
        discardedConnections: 0
    };

    const adapter = {

        async connect() {

            const client = await pool.connect();

            trace.connections++;

            let committed = false;
            let acknowledgmentLost = false;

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
                        .toUpperCase();

                    if (sql === "COMMIT") {

                        assert.equal(committed, false);

                        const result = await client.query(
                            statement,
                            ...args
                        );

                        assert.equal(
                            result.command,
                            "COMMIT"
                        );

                        committed = true;

                        trace.actualCommits++;

                        acknowledgmentLost = true;

                        trace.acknowledgmentFailures++;

                        console.log(
                            "Actual PostgreSQL COMMIT: SUCCESS"
                        );

                        console.log(
                            "COMMIT acknowledgment: SIMULATED LOSS"
                        );

                        throw injectedError;
                    }

                    if (committed) {

                        if (sql === "ROLLBACK") {

                            trace.rollbackRequestsAfterCommit++;

                            // A rollback cannot reverse an
                            // already committed transaction.

                            return client.query(
                                statement,
                                ...args
                            );
                        }

                        throw new Error(
                            "Unexpected query after COMMIT."
                        );
                    }

                    return client.query(
                        statement,
                        ...args
                    );
                },

                release(error) {

                    trace.releases++;

                    // Test adapter deliberately discards
                    // the connection after acknowledgment
                    // loss to force a fresh connection.

                    const discard = acknowledgmentLost
                        ? injectedError
                        : error;

                    if (discard) {

                        trace.discardedConnections++;
                    }

                    client.release(discard);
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
        trace,
        injectedError
    };
}

// ==================================================
// 8. VERIFY EXISTING RECORDS
// ==================================================

function verifyPreservation(before, after) {

    const changedTables = new Set([
        "plants",
        "orders",
        "payment_attempts",
        "payment_transactions",
        "order_fulfillments",
        "cart_items"
    ]);

    for (const table of TABLES) {

        if (!changedTables.has(table)) {

            assert.deepEqual(
                after[table],
                before[table],
                `Unexpected change in ${table}`
            );
        }
    }

    const targetIds = {
        orders: "387",
        payment_attempts: "136",
        payment_transactions: "87"
    };

    for (const [table, id] of Object.entries(targetIds)) {

        const unaffected = records =>
            records.filter(record =>
                String(JSON.parse(record).id) !== id
            );

        assert.equal(
            after[table].length,
            before[table].length
        );

        assert.deepEqual(
            unaffected(after[table]),
            unaffected(before[table]),
            `Existing records changed in ${table}`
        );
    }

    assert.equal(
        after.order_fulfillments.length,
        before.order_fulfillments.length + 1
    );

    for (const record of before.order_fulfillments) {

        assert.ok(
            after.order_fulfillments.includes(record),
            "Original fulfillment marker changed."
        );
    }

    const expectedPlants = before.plants
        .map(JSON.parse)
        .map(plant => {

            if (plant.id === 1) {

                return {
                    ...plant,
                    stock: 3,
                    reserved_stock: 0
                };
            }

            return plant;
        })
        .sort((a, b) => a.id - b.id);

    const actualPlants = after.plants
        .map(JSON.parse)
        .sort((a, b) => a.id - b.id);

    assert.deepEqual(
        actualPlants,
        expectedPlants
    );

    assert.equal(after.cart_items.length, 0);
}

// ==================================================
// 9. INDEPENDENT COMMITTED STATE AUDIT
// ==================================================

async function validateCommitted(client, before) {

    const row = await readState(client);

    validateIdentity(row);

    assert.equal(row.status, "confirmed");
    assert.equal(row.payment_status, "paid");
    assert.equal(row.inventory_deducted, true);
    assert.equal(row.reservation_status, "consumed");

    assert.equal(row.attempt_state, "completed");
    assert.equal(row.processing_status, "completed");

    assert.equal(
        row.razorpay_order_id,
        "order_TPPUncertain003"
    );

    assert.equal(
        row.razorpay_payment_id,
        REFERENCE.providerPaymentId
    );

    assert.equal(row.stock, 3);
    assert.equal(row.reserved_stock, 0);
    assert.equal(row.available_stock, 3);

    const marker = await client.query(`
        SELECT
            order_id,
            payment_attempt_id,
            payment_transaction_id,
            amount_paise,
            currency,
            fulfilled_at

        FROM public.order_fulfillments

        WHERE order_id = $1
    `, [REFERENCE.orderId]);

    assert.equal(marker.rowCount, 1);

    const fulfillment = marker.rows[0];

    assert.equal(fulfillment.order_id, 387);

    assert.equal(
        String(fulfillment.payment_attempt_id),
        "136"
    );

    assert.equal(
        String(fulfillment.payment_transaction_id),
        "87"
    );

    assert.equal(
        String(fulfillment.amount_paise),
        "99800"
    );

    assert.equal(fulfillment.currency, "INR");

    assert.ok(
        fulfillment.fulfilled_at instanceof Date
    );

    const snapshot = await readSnapshot(client);

    assert.equal(snapshot.orders.length, 3);
    assert.equal(snapshot.order_items.length, 3);
    assert.equal(snapshot.payment_attempts.length, 3);
    assert.equal(snapshot.payment_transactions.length, 3);
    assert.equal(snapshot.order_fulfillments.length, 3);
    assert.equal(snapshot.payment_webhook_events.length, 0);

    verifyPreservation(before, snapshot);

    await assertReservationConsistency(client);

    return {
        row,
        snapshot
    };
}

// ==================================================
// 10. RECOVER ORIGINAL FULFILLMENT
// ==================================================

async function replayFulfillment(pool) {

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

    return result;
}

// ==================================================
// 11. COMPLETE SNAPSHOT COMPARISON
// ==================================================

async function assertUnchanged(pool, baseline) {

    const current = await readDatabase(
        pool,
        readSnapshot
    );

    for (const table of TABLES) {

        assert.deepEqual(
            current[table],
            baseline[table],
            `Unexpected replay change in ${table}`
        );
    }

    assert.equal(
        snapshotHash(current),
        snapshotHash(baseline)
    );
}

// ==================================================
// 12. MAIN
// ==================================================

async function main() {

    if (
        process.env.FULFILLMENT_UNCERTAIN_APPROVAL !==
        "TEST_LOCAL_UNCERTAIN_COMMIT"
    ) {

        throw new Error(
            "Explicit uncertain COMMIT approval required."
        );
    }

    const pool = createFulfillmentPool();

    try {

        console.log("\n===== PRE-COMMIT AUDIT =====");

        const before = await readDatabase(
            pool,
            validateBefore
        );

        console.log("Fixture baseline: VERIFIED");
        console.log("Baseline SHA256:", snapshotHash(before));

        const {
            adapter,
            trace,
            injectedError
        } = createUncertainCommitAdapter(pool);

        console.log(
            "\n===== E.6.D: UNCERTAIN COMMIT ====="
        );

        await assert.rejects(
            () => fulfillOrder(
                adapter,
                CUSTOMER_ID,
                REFERENCE
            ),
            error => error === injectedError
        );

        assert.equal(trace.connections, 1);
        assert.equal(trace.releases, 1);
        assert.equal(trace.actualCommits, 1);
        assert.equal(trace.acknowledgmentFailures, 1);
        assert.equal(trace.discardedConnections, 1);

        console.log("Application received expected error");
        console.log("Actual successful COMMIT: 1");

        console.log(
            "Rollback requests after COMMIT:",
            trace.rollbackRequestsAfterCommit
        );

        console.log("Connection released: VERIFIED");
        console.log("Connection discarded by adapter: VERIFIED");

        console.log(
            "\n===== INDEPENDENT COMMITTED STATE AUDIT ====="
        );

        const committed = await readDatabase(
            pool,
            client => validateCommitted(
                client,
                before
            )
        );

        console.table([{
            order_id: committed.row.order_id,
            status: committed.row.status,
            payment_status: committed.row.payment_status,
            reservation: committed.row.reservation_status,
            stock: committed.row.stock,
            reserved: committed.row.reserved_stock,
            available: committed.row.available_stock
        }]);

        console.log("Committed fulfillment: VERIFIED");
        console.log("Inventory deducted: EXACTLY 2");
        console.log("Original fulfillments: PRESERVED");

        const committedHash = snapshotHash(
            committed.snapshot
        );

        console.log(
            "\n===== E.6.E: RECOVERY REPLAY ====="
        );

        await replayFulfillment(pool);

        await assertUnchanged(
            pool,
            committed.snapshot
        );

        console.log("Recovery replay: PASSED");
        console.log("Existing fulfillment returned");
        console.log("Additional inventory deduction: NONE");

        console.log(
            "\n===== E.6.F: 100 ADDITIONAL REPLAYS ====="
        );

        for (
            let index = 1;
            index <= REPLAY_COUNT;
            index++
        ) {

            await replayFulfillment(pool);

            await assertUnchanged(
                pool,
                committed.snapshot
            );

            if (index % 10 === 0) {

                console.log(
                    `Replays ${index}/${REPLAY_COUNT}: PASS`
                );
            }
        }

        console.log("\n===== FINAL DATABASE AUDIT =====");

        const final = await readDatabase(
            pool,
            client => validateCommitted(
                client,
                before
            )
        );

        const finalHash = snapshotHash(
            final.snapshot
        );

        assert.equal(finalHash, committedHash);

        console.log("Committed SHA256:", committedHash);
        console.log("Final SHA256:    ", finalHash);

        console.log(
            "\n===== H.7.5(E.6.D-F) PASSED ====="
        );

        console.log("Actual PostgreSQL COMMIT: VERIFIED");
        console.log("Acknowledgment loss: SIMULATED");
        console.log("Uncertain COMMIT recovery: PASSED");
        console.log("Recovery replay: 1/1");
        console.log("Additional replays: 100/100");
        console.log("Table snapshots unchanged: 18/18");
        console.log("Snapshot SHA256: IDENTICAL");
        console.log("Inventory deducted: EXACTLY 2");
        console.log("Duplicate fulfillments: 0");
        console.log("Physical stock: 3");
        console.log("Reserved stock: 0");
        console.log("Available stock: 3");
        console.log("Fulfillment records: 3");
        console.log("Customer A cart: EMPTY");
        console.log("Customer B cart: EMPTY");
        console.log("Original fulfillments: PRESERVED");
        console.log("Actual Razorpay requests: NONE");
        console.log("Production changes: NONE");

    } finally {

        await pool.end();
    }
}

main().catch(error => {

    console.error(
        "Uncertain COMMIT test stopped:",
        error.code || error.name,
        error.message
    );

    console.error(
        "Inspect committed state before retrying."
    );

    process.exitCode = 1;
});