"use strict";

const assert = require("node:assert/strict");

const {
    createFulfillmentPool
} = require("../utils/fulfillmentDbSafety");

const {
    cancelOrder
} = require("../utils/orderCancellation");

const {
    assertReservationConsistency
} = require("../utils/inventoryReservation");

const crypto = require("node:crypto");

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

const EXPECTED_HASH =
    "1b8d403a645ef1a183b6046b7fba113f4d3f629fde1eb9e5beb895c5cda11f4d";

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

// Map service transactions to savepoints.
// No service-level COMMIT can commit the outer transaction.

function createSavepointPool(client) {

    let sequence = 0;

    return {

        async connect() {

            const name = `cancel_test_${++sequence}`;

            let active = false;

            return {

                async query(query, params) {

                    const sql = typeof query === "string"
                        ? query
                        : query.text;

                    const command = sql.trim().toUpperCase();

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

async function main() {

    assert.equal(
        process.env.FULFILLMENT_CANCEL_APPROVAL,
        "TEST_LOCAL_CANCELLATION"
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

        console.log("\n===== BASELINE =====");

        const before = await snapshot(client);

        assert.equal(
            before.hash,
            EXPECTED_HASH
        );

        await assertReservationConsistency(client);

        console.log("Baseline SHA256:", before.hash);

        const testPool = createSavepointPool(client);

        console.log("\n===== C01: INVALID CUSTOMER =====");

        await assert.rejects(
            () => cancelOrder(testPool, 0, 391),
            { code: "INVALID_CUSTOMER_ID" }
        );

        console.log("C01: PASSED");

        console.log("\n===== C02: INVALID ORDER =====");

        await assert.rejects(
            () => cancelOrder(testPool, 1, -1),
            { code: "INVALID_ORDER_ID" }
        );

        console.log("C02: PASSED");

        console.log("\n===== C03: WRONG CUSTOMER =====");

        await assert.rejects(
            () => cancelOrder(testPool, 2, 391),
            error => {

                console.log(
                    "Ownership rejection:",
                    error.code
                );

                return error.code === "ORDER_NOT_FOUND";
            }
        );

        console.log("C03: PASSED");

        console.log("\n===== C04: PAID ORDER =====");

        await assert.rejects(
            () => cancelOrder(testPool, 1, 385),
            { code: "ORDER_NOT_CANCELLABLE" }
        );

        console.log("C04: PASSED");

        const afterRejections = await snapshot(client);

        assert.deepEqual(
            afterRejections.data,
            before.data
        );

        console.log("\n===== C05: CANCEL ORDER 391 =====");

        const result = await cancelOrder(
            testPool,
            1,
            391
        );

        assert.equal(result.cancelled, true);
        assert.equal(result.replayed, false);
        assert.equal(result.order.id, 391);
        assert.equal(result.order.status, "cancelled");

        assert.equal(
            result.order.reservation_status,
            "released"
        );

        const orderResult = await client.query(`
            SELECT
                status,
                payment_status,
                reservation_status,
                inventory_deducted,
                reservation_released_at
            FROM public.orders
            WHERE id = 391
        `);

        const order = orderResult.rows[0];

        assert.equal(order.status, "cancelled");
        assert.equal(order.payment_status, "pending");
        assert.equal(order.reservation_status, "released");
        assert.equal(order.inventory_deducted, false);
        assert.ok(order.reservation_released_at);

        const inventory = await client.query(`
            SELECT stock, reserved_stock
            FROM public.plants
            WHERE id = 1
        `);

        assert.deepEqual(inventory.rows[0], {
            stock: 1,
            reserved_stock: 0
        });

        console.log("C05: PASSED");
        console.log("Physical stock: 1");
        console.log("Reserved stock: 0");
        console.log("Available stock: 1");

        const cancelledState = await snapshot(client);

        console.log("\n===== C06: CANCELLATION REPLAY =====");

        for (let i = 0; i < 10; i++) {

            const replay = await cancelOrder(
                testPool,
                1,
                391
            );

            assert.equal(replay.cancelled, true);
            assert.equal(replay.replayed, true);
            assert.equal(replay.order.id, 391);
        }

        const replayState = await snapshot(client);

        assert.deepEqual(
            replayState.data,
            cancelledState.data
        );

        console.log("C06: PASSED");
        console.log("Cancellation replays: 10/10");

        console.log("\n===== C07: CONSISTENCY =====");

        await assertReservationConsistency(client);

        // Only the order and inventory records may change.

        for (const table of TABLES) {

            if (table === "orders" || table === "plants") {
                continue;
            }

            assert.deepEqual(
                replayState.data[table],
                before.data[table],
                `Unexpected mutation: ${table}`
            );
        }

        const beforeOrders = before.data.orders
            .map(JSON.parse)
            .filter(row => row.id !== 391);

        const afterOrders = replayState.data.orders
            .map(JSON.parse)
            .filter(row => row.id !== 391);

        assert.deepEqual(beforeOrders, afterOrders);

        const beforePlants = before.data.plants
            .map(JSON.parse)
            .filter(row => row.id !== 1);

        const afterPlants = replayState.data.plants
            .map(JSON.parse)
            .filter(row => row.id !== 1);

        assert.deepEqual(beforePlants, afterPlants);

        console.log("C07: PASSED");

        console.log("\n===== ROLLBACK SYNTHETIC CHANGES =====");

        await client.query("ROLLBACK");

        transactionOpen = false;

        client.release();

        client = null;

        // Independently verify committed database state.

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

            await assertReservationConsistency(audit);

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

        console.log("\n===== PHASE I.1.C PASSED =====");

        console.log("Test groups: 7/7");
        console.log("Cancellation replays: 10/10");
        console.log("Inventory release: VERIFIED");
        console.log("Duplicate inventory release: NONE");
        console.log("Existing fulfillments: PRESERVED");
        console.log("Cart records: PRESERVED");
        console.log("All 18 table snapshots: UNCHANGED");
        console.log("Synthetic changes: ROLLED BACK");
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
        "Cancellation test failed:",
        error.code || error.name,
        error.message
    );

    process.exitCode = 1;
});