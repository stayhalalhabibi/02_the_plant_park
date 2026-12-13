"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const {
    createFulfillmentPool
} = require("../utils/fulfillmentDbSafety");

const {
    cancelOrder,
    expireOrder
} = require("../utils/orderCancellation");

const {
    findExpiredOrders,
    expireReservations
} = require("../utils/reservationExpiry");

const {
    reserveInventory,
    assertReservationConsistency
} = require("../utils/inventoryReservation");

const EXPECTED_HASH =
    "2b1c2b947df807ac113a6ee002a234d4e196e3802fba1cc7dd76e9faff34a6d1";

const ORDER_ID = 391;
const CUSTOMER_ID = 1;
const PLANT_ID = 1;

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

    return {
        data,
        hash: crypto
            .createHash("sha256")
            .update(JSON.stringify(data))
            .digest("hex")
    };
}

// ==================================================
// 3. SAVEPOINT TRANSACTION ADAPTER
// ==================================================

function createSavepointPool(client) {

    let sequence = 0;

    return {

        async query(query, params) {

            // The expiry scanner uses pool.query().
            // Only allow read queries through this path.

            const sql = typeof query === "string"
                ? query
                : query.text;

            assert.match(sql.trim(), /^SELECT\b/i);

            return client.query(query, params);
        },

        async connect() {

            const name = `expiry_test_${++sequence}`;

            let active = false;

            return {

                async query(query, params) {

                    const sql = typeof query === "string"
                        ? query
                        : query.text;

                    const command =
                        sql.trim().toUpperCase();

                    if (/^BEGIN\b/.test(command)) {

                        assert.equal(active, false);

                        await client.query(
                            `SAVEPOINT ${name}`
                        );

                        active = true;

                        return {
                            command: "BEGIN",
                            rows: []
                        };
                    }

                    if (command === "COMMIT") {

                        assert.equal(active, true);

                        await client.query(
                            `RELEASE SAVEPOINT ${name}`
                        );

                        active = false;

                        return {
                            command: "COMMIT",
                            rows: []
                        };
                    }

                    if (command === "ROLLBACK") {

                        if (active) {

                            await client.query(
                                `ROLLBACK TO SAVEPOINT ${name}`
                            );

                            await client.query(
                                `RELEASE SAVEPOINT ${name}`
                            );

                            active = false;
                        }

                        return {
                            command: "ROLLBACK",
                            rows: []
                        };
                    }

                    assert.equal(active, true);

                    return client.query(query, params);
                },

                release(error) {

                    assert.ok(
                        error === undefined ||
                        error === false,
                        "Unexpected connection discard request."
                    );

                    assert.equal(active, false);
                }
            };
        }
    };
}

// ==================================================
// 4. INVENTORY ASSERTIONS
// ==================================================

async function verifyInventory(client, reserved) {

    const result = await client.query(`
        SELECT
            stock,
            reserved_stock,
            stock - reserved_stock AS available_stock
        FROM public.plants
        WHERE id = $1
    `, [PLANT_ID]);

    assert.deepEqual(result.rows[0], {
        stock: 1,
        reserved_stock: reserved,
        available_stock: 1 - reserved
    });

    await assertReservationConsistency(client);
}

// ==================================================
// 5. PREPARE TEMPORARY RESERVATION
// ==================================================

async function prepareReservation(client) {

    const order = await client.query(`
        SELECT *
        FROM public.orders
        WHERE id = $1
          AND user_id = $2
        FOR UPDATE
    `, [ORDER_ID, CUSTOMER_ID]);

    assert.equal(order.rowCount, 1);

    assert.equal(
        order.rows[0].status,
        "cancelled"
    );

    assert.equal(
        order.rows[0].reservation_status,
        "released"
    );

    assert.equal(
        order.rows[0].payment_status,
        "pending"
    );

    assert.equal(
        order.rows[0].inventory_deducted,
        false
    );

    assert.equal(
        order.rows[0].idempotency_key,
        "tpp_last_plant_customer_A"
    );

    const attempts = await client.query(`
        SELECT id
        FROM public.payment_attempts
        WHERE order_id = $1
    `, [ORDER_ID]);

    assert.equal(attempts.rowCount, 0);

    const items = await client.query(`
        SELECT plant_id, quantity
        FROM public.order_items
        WHERE order_id = $1
        ORDER BY plant_id
    `, [ORDER_ID]);

    assert.deepEqual(items.rows, [{
        plant_id: PLANT_ID,
        quantity: 1
    }]);

    await reserveInventory(
        client,
        items.rows
    );

    const updated = await client.query(`
        UPDATE public.orders
        SET
            status = 'pending',
            reservation_status = 'active',
            reserved_at = clock_timestamp(),
            reservation_expires_at =
                clock_timestamp() + INTERVAL '15 minutes',
            reservation_released_at = NULL
        WHERE id = $1
          AND status = 'cancelled'
          AND reservation_status = 'released'
        RETURNING id
    `, [ORDER_ID]);

    assert.equal(updated.rowCount, 1);

    await verifyInventory(client, 1);
}

// ==================================================
// 6. SIMULATE ELAPSED RESERVATION TIME
// ==================================================

async function simulateExpiry(client) {

    const result = await client.query(`
        UPDATE public.orders
        SET
            reserved_at =
                clock_timestamp() - INTERVAL '16 minutes',
            reservation_expires_at =
                clock_timestamp() - INTERVAL '1 minute'
        WHERE id = $1
          AND reservation_status = 'active'
        RETURNING id
    `, [ORDER_ID]);

    assert.equal(result.rowCount, 1);
}

// ==================================================
// 7. MAIN INTEGRATION TEST
// ==================================================

async function main() {

    assert.equal(
        process.env.FULFILLMENT_EXPIRY_APPROVAL,
        "TEST_LOCAL_EXPIRY"
    );

    const pool = createFulfillmentPool();

    let client;
    let transactionOpen = false;
    let discard = false;

    try {

        client = await pool.connect();

        await verifyIdentity(client);

        await client.query("BEGIN");

        transactionOpen = true;

        await client.query(`
            SET LOCAL statement_timeout = '15s'
        `);

        console.log("\n===== BASELINE VALIDATION =====");

        const before = await snapshot(client);

        assert.equal(before.hash, EXPECTED_HASH);

        assert.equal(
            before.data.order_fulfillments.length,
            6
        );

        await verifyInventory(client, 0);

        const testPool = createSavepointPool(client);

        console.log("Baseline SHA256:", before.hash);

        // ==========================================
        // E01: PREPARE SYNTHETIC RESERVATION
        // ==========================================

        console.log("\n===== E01: TEMPORARY RESERVATION =====");

        await prepareReservation(client);

        console.log("E01: PASSED");

        // ==========================================
        // E02: PREMATURE EXPIRY
        // ==========================================

        console.log("\n===== E02: PREMATURE EXPIRY =====");

        const liveState = await snapshot(client);

        await assert.rejects(
            () => expireOrder(
                testPool,
                CUSTOMER_ID,
                ORDER_ID
            ),
            {
                code: "RESERVATION_NOT_EXPIRED"
            }
        );

        assert.deepEqual(
            (await snapshot(client)).data,
            liveState.data
        );

        assert.deepEqual(
            await findExpiredOrders(testPool),
            []
        );

        await verifyInventory(client, 1);

        console.log("E02: PASSED");

        // ==========================================
        // E03: EXPIRED RESERVATION DISCOVERY
        // ==========================================

        console.log("\n===== E03: EXPIRED ORDER DISCOVERY =====");

        await simulateExpiry(client);

        assert.deepEqual(
            await findExpiredOrders(testPool),
            [{
                id: ORDER_ID,
                user_id: CUSTOMER_ID
            }]
        );

        console.log("E03: PASSED");

        // ==========================================
        // E04: PAYMENT ATTEMPT PROTECTION
        // ==========================================

        console.log("\n===== E04: PAYMENT PROTECTION =====");

        const unpaidState = await snapshot(client);

        await client.query(
            "SAVEPOINT synthetic_payment_attempt"
        );

        await client.query(`
            INSERT INTO public.payment_attempts (
                order_id,
                receipt,
                amount_paise,
                currency,
                state
            )
            VALUES (
                $1,
                'tpp_expiry_test_391',
                54800,
                'INR',
                'creating'
            )
        `, [ORDER_ID]);

        const protectedState = await snapshot(client);

        assert.deepEqual(
            await findExpiredOrders(testPool),
            []
        );

        await assert.rejects(
            () => expireOrder(
                testPool,
                CUSTOMER_ID,
                ORDER_ID
            ),
            error => {

                console.log(
                    "Payment protection rejection:",
                    error.code
                );

                return (
                    error.code ===
                    "PAYMENT_RECONCILIATION_REQUIRED"
                );
            }
        );

        assert.deepEqual(
            (await snapshot(client)).data,
            protectedState.data
        );

        await verifyInventory(client, 1);

        await client.query(
            "ROLLBACK TO SAVEPOINT synthetic_payment_attempt"
        );

        await client.query(
            "RELEASE SAVEPOINT synthetic_payment_attempt"
        );

        assert.deepEqual(
            (await snapshot(client)).data,
            unpaidState.data
        );

        console.log("E04: PASSED");

        // ==========================================
        // E05: EXECUTE EXPIRY BATCH
        // ==========================================

        console.log("\n===== E05: EXPIRY BATCH =====");

        const summary = await expireReservations(
            testPool,
            50
        );

        console.log(summary);

        assert.deepEqual(summary, {
            scanned: 1,
            expired: 1,
            replayed: 0,
            skipped: 0,
            failed: 0,
            errors: []
        });

        const expired = await client.query(`
            SELECT
                status,
                payment_status,
                reservation_status,
                inventory_deducted,
                reservation_released_at
            FROM public.orders
            WHERE id = $1
        `, [ORDER_ID]);

        const order = expired.rows[0];

        assert.equal(order.status, "expired");
        assert.equal(order.payment_status, "pending");
        assert.equal(order.reservation_status, "released");
        assert.equal(order.inventory_deducted, false);
        assert.ok(order.reservation_released_at);

        await verifyInventory(client, 0);

        console.log("E05: PASSED");

        // ==========================================
        // E06: EXPIRY IDEMPOTENCY
        // ==========================================

        console.log("\n===== E06: EXPIRY REPLAYS =====");

        const expiredState = await snapshot(client);

        for (let i = 0; i < 10; i++) {

            const replay = await expireOrder(
                testPool,
                CUSTOMER_ID,
                ORDER_ID
            );

            assert.equal(replay.expired, true);
            assert.equal(replay.replayed, true);
            assert.equal(replay.order.id, ORDER_ID);
            assert.equal(replay.order.status, "expired");
        }

        assert.deepEqual(
            (await snapshot(client)).data,
            expiredState.data
        );

        console.log("E06: PASSED");
        console.log("Expiry replays: 10/10");

        // ==========================================
        // E07: EMPTY EXPIRY BATCH
        // ==========================================

        console.log("\n===== E07: EMPTY BATCH =====");

        assert.deepEqual(
            await expireReservations(testPool),
            {
                scanned: 0,
                expired: 0,
                replayed: 0,
                skipped: 0,
                failed: 0,
                errors: []
            }
        );

        console.log("E07: PASSED");

        // ==========================================
        // E08: PAID ORDER PROTECTION
        // ==========================================

        console.log("\n===== E08: PAID ORDER PROTECTION =====");

        await assert.rejects(
            () => expireOrder(testPool, 1, 385),
            {
                code: "ORDER_NOT_CANCELLABLE"
            }
        );

        assert.deepEqual(
            (await snapshot(client)).data,
            expiredState.data
        );

        console.log("E08: PASSED");

        // ==========================================
        // E09: EXISTING CANCELLATION REPLAY
        // ==========================================

        console.log("\n===== E09: MANUAL CANCELLATION REGRESSION =====");

        // Restore the original committed baseline
        // before testing manual cancellation.

        await client.query("ROLLBACK");

        transactionOpen = false;

        await client.query("BEGIN");

        transactionOpen = true;

        assert.deepEqual(
            (await snapshot(client)).data,
            before.data
        );

        const cancelledReplay = await cancelOrder(
            testPool,
            CUSTOMER_ID,
            ORDER_ID
        );

        assert.equal(cancelledReplay.cancelled, true);
        assert.equal(cancelledReplay.replayed, true);

        assert.deepEqual(
            (await snapshot(client)).data,
            before.data
        );

        // Test a fresh manual cancellation as well.

        await prepareReservation(client);

        const manual = await cancelOrder(
            testPool,
            CUSTOMER_ID,
            ORDER_ID
        );

        assert.equal(manual.cancelled, true);
        assert.equal(manual.replayed, false);
        assert.equal(manual.order.status, "cancelled");

        await verifyInventory(client, 0);

        console.log("E09: PASSED");

        // ==========================================
        // 8. ROLLBACK ALL SYNTHETIC CHANGES
        // ==========================================

        console.log("\n===== ROLLBACK SYNTHETIC CHANGES =====");

        await client.query("ROLLBACK");

        transactionOpen = false;

        client.release();

        client = null;

        // ==========================================
        // 9. INDEPENDENT FINAL AUDIT
        // ==========================================

        const audit = await pool.connect();

        let auditDiscard = false;

        try {

            await verifyIdentity(audit);

            await audit.query(
                "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"
            );

            const final = await snapshot(audit);

            assert.deepEqual(final.data, before.data);
            assert.equal(final.hash, before.hash);

            await verifyInventory(audit, 0);

            assert.equal(
                final.data.order_fulfillments.length,
                6
            );

            const total = final.data.order_fulfillments
                .map(JSON.parse)
                .reduce(
                    (sum, row) =>
                        sum + BigInt(row.amount_paise),
                    0n
                );

            assert.equal(total, 513700n);

            console.log("Before SHA256:", before.hash);
            console.log("Final SHA256: ", final.hash);

        } finally {

            try {

                await audit.query("ROLLBACK");

            } catch (error) {

                auditDiscard = true;
                throw error;

            } finally {

                audit.release(auditDiscard);
            }
        }

        console.log("\n===== PHASE I.2.C.2.C PASSED =====");

        console.log("Test groups: 9/9");
        console.log("Expiry replays: 10/10");
        console.log("Premature expiry: REJECTED");
        console.log("Payment attempt: PROTECTED");
        console.log("Inventory release: VERIFIED");
        console.log("Duplicate inventory release: NONE");
        console.log("Manual cancellation: PRESERVED");
        console.log("Existing fulfillments: 6");
        console.log("Fulfilled financial total: INR 5137");
        console.log("All 18 table snapshots: UNCHANGED");
        console.log("Synthetic row changes: ROLLED BACK");
        console.log("Background worker: NOT ACTIVATED");
        console.log("Actual Razorpay requests: NONE");
        console.log("Production changes: NONE");

    } finally {

        if (client) {

            try {

                if (transactionOpen) {
                    await client.query("ROLLBACK");
                }

            } catch (error) {

                discard = true;
                throw error;

            } finally {

                client.release(discard);
            }
        }

        await pool.end();
    }
}

main().catch(error => {

    console.error(
        "Expiry integration test failed:",
        error.code || error.name,
        error.message
    );

    process.exitCode = 1;
});