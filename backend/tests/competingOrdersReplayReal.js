"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const {
    createFulfillmentPool
} = require("../utils/fulfillmentDbSafety");

const {
    createOrder
} = require("../utils/orderLifecycle");

const {
    assertReservationConsistency
} = require("../utils/inventoryReservation");

const EXPECTED_HASH =
    "1b8d403a645ef1a183b6046b7fba113f4d3f629fde1eb9e5beb895c5cda11f4d";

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

async function readDatabase(pool) {

    const client = await pool.connect();

    let discard = false;

    try {

        await client.query(
            "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"
        );

        const identity = await client.query(`
            SELECT
                current_database() AS database_name,
                host(inet_server_addr()) AS host,
                inet_server_port() AS port
        `);

        assert.deepEqual(identity.rows[0], {
            database_name: "plant_park_fulfillment_test",
            host: "127.0.0.1",
            port: 5432
        });

        await assertReservationConsistency(client);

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

        const hash = crypto
            .createHash("sha256")
            .update(JSON.stringify(data))
            .digest("hex");

        return { data, hash };

    } finally {

        try {

            await client.query("ROLLBACK");

        } catch (error) {

            discard = true;
            throw error;

        } finally {

            client.release(discard);
        }
    }
}

function validateBaseline(state) {

    assert.equal(state.hash, EXPECTED_HASH);

    assert.equal(state.data.orders.length, 7);

    assert.equal(
        state.data.order_fulfillments.length,
        6
    );

    assert.equal(
        state.data.payment_attempts.length,
        6
    );

    const orders = state.data.orders.map(JSON.parse);

    const order = orders.find(
        row => row.id === 391
    );

    assert.ok(order);

    assert.equal(order.user_id, 1);
    assert.equal(order.status, "pending");
    assert.equal(order.payment_status, "pending");
    assert.equal(order.reservation_status, "active");
    assert.equal(order.inventory_deducted, false);

    assert.equal(
        order.idempotency_key,
        "tpp_last_plant_customer_A"
    );

    assert.equal(Number(order.total_amount), 548);

    assert.equal(
        order.shipping_address,
        "Synthetic last plant address A"
    );

    const plant = state.data.plants
        .map(JSON.parse)
        .find(row => row.id === 1);

    assert.ok(plant);
    assert.equal(plant.stock, 1);
    assert.equal(plant.reserved_stock, 1);

    return order;
}

async function main() {

    assert.equal(
        process.env.FULFILLMENT_COMPETING_APPROVAL,
        "TEST_LOCAL_RESERVATION_REPLAY"
    );

    const pool = createFulfillmentPool();

    try {

        console.log("\n===== BASELINE =====");

        const before = await readDatabase(pool);

        const order = validateBaseline(before);

        console.log("Baseline SHA256:", before.hash);

        const requests = [];

        for (let i = 0; i < 10; i++) {

            requests.push({
                customer: 1,
                key: order.idempotency_key,
                address: order.shipping_address,
                expected: "REPLAY"
            });

            requests.push({
                customer: 1,
                key: `tpp_duplicate_checkout_${i}`,
                address: order.shipping_address,
                expected: "PENDING_CHECKOUT_EXISTS"
            });

            requests.push({
                customer: 2,
                key: `tpp_competing_retry_${i}`,
                address: "Synthetic last plant address B",
                expected: "INSUFFICIENT_STOCK"
            });
        }

        console.log("\n===== CONCURRENT REQUESTS =====");

        const results = await Promise.allSettled(
            requests.map(request =>
                createOrder(
                    pool,
                    request.customer,
                    request.key,
                    {
                        shipping_address: request.address
                    }
                )
            )
        );

        let replays = 0;
        let duplicateRejections = 0;
        let stockRejections = 0;

        for (let i = 0; i < results.length; i++) {

            const result = results[i];
            const request = requests[i];

            if (request.expected === "REPLAY") {

                assert.equal(result.status, "fulfilled");

                assert.equal(
                    result.value.replayed,
                    true
                );

                assert.equal(
                    result.value.order.id,
                    391
                );

                replays++;

            } else {

                assert.equal(result.status, "rejected");

                assert.equal(
                    result.reason.code,
                    request.expected
                );

                if (
                    request.expected ===
                    "PENDING_CHECKOUT_EXISTS"
                ) {

                    duplicateRejections++;

                } else {

                    stockRejections++;
                }
            }
        }

        assert.equal(replays, 10);
        assert.equal(duplicateRejections, 10);
        assert.equal(stockRejections, 10);

        console.table([
            {
                test: "Idempotent replay",
                passed: replays
            },
            {
                test: "Duplicate checkout rejection",
                passed: duplicateRejections
            },
            {
                test: "Insufficient stock rejection",
                passed: stockRejections
            }
        ]);

        console.log("\n===== FINAL DATABASE AUDIT =====");

        const after = await readDatabase(pool);

        validateBaseline(after);

        assert.deepEqual(after.data, before.data);

        assert.equal(after.hash, before.hash);

        console.log("Before SHA256:", before.hash);
        console.log("After SHA256: ", after.hash);

        console.log(
            "\n===== H.7.6(F.4.B.2) PASSED ====="
        );

        console.log("Correct outcomes: 30/30");
        console.log("Idempotent replays: 10/10");
        console.log("Duplicate rejections: 10/10");
        console.log("Stock rejections: 10/10");
        console.log("New orders: 0");
        console.log("New reservations: 0");
        console.log("Physical stock: 1");
        console.log("Reserved stock: 1");
        console.log("Available stock: 0");
        console.log("Existing fulfillments: 6");
        console.log("All 18 table snapshots: UNCHANGED");
        console.log("Actual Razorpay requests: NONE");
        console.log("Production changes: NONE");

    } finally {

        await pool.end();
    }
}

main().catch(error => {

    console.error(
        "Reservation replay test failed:",
        error.code || error.name,
        error.message
    );

    process.exitCode = 1;
});