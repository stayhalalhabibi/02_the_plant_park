"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const {
    createFulfillmentPool
} = require("../utils/fulfillmentDbSafety");

const {
    cancelOrder
} = require("../utils/orderCancellation");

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

function findRecord(state, table, id) {

    const record = state.data[table]
        .map(JSON.parse)
        .find(row => row.id === id);

    assert.ok(
        record,
        `Missing ${table} record: ${id}`
    );

    return record;
}

function validateBefore(state) {

    assert.equal(state.hash, EXPECTED_HASH);

    assert.equal(state.data.orders.length, 7);

    assert.equal(
        state.data.order_fulfillments.length,
        6
    );

    const order = findRecord(
        state,
        "orders",
        391
    );

    assert.equal(order.user_id, 1);
    assert.equal(order.status, "pending");
    assert.equal(order.payment_status, "pending");
    assert.equal(order.reservation_status, "active");
    assert.equal(order.inventory_deducted, false);
    assert.equal(order.reservation_released_at, null);

    assert.equal(
        order.idempotency_key,
        "tpp_last_plant_customer_A"
    );

    assert.equal(Number(order.total_amount), 548);

    assert.equal(order.razorpay_order_id, null);
    assert.equal(order.razorpay_payment_id, null);

    const attempts = state.data.payment_attempts
        .map(JSON.parse)
        .filter(row => row.order_id === 391);

    assert.equal(attempts.length, 0);

    const plant = findRecord(
        state,
        "plants",
        1
    );

    assert.equal(plant.stock, 1);
    assert.equal(plant.reserved_stock, 1);
}

function validateAfter(before, after) {

    const order = findRecord(
        after,
        "orders",
        391
    );

    assert.equal(order.user_id, 1);
    assert.equal(order.status, "cancelled");
    assert.equal(order.payment_status, "pending");
    assert.equal(order.reservation_status, "released");
    assert.equal(order.inventory_deducted, false);

    assert.ok(order.reservation_released_at);

    const originalOrder = findRecord(
        before,
        "orders",
        391
    );

    assert.deepEqual(order, {
        ...originalOrder,
        status: "cancelled",
        reservation_status: "released",
        reservation_released_at:
            order.reservation_released_at
    });

    const plant = findRecord(
        after,
        "plants",
        1
    );

    const originalPlant = findRecord(
        before,
        "plants",
        1
    );

    assert.deepEqual(plant, {
        ...originalPlant,
        reserved_stock: 0
    });

    assert.equal(plant.stock, 1);
    assert.equal(plant.reserved_stock, 0);

    // All unrelated tables must remain unchanged.

    for (const table of TABLES) {

        if (
            table === "orders" ||
            table === "plants"
        ) {
            continue;
        }

        assert.deepEqual(
            after.data[table],
            before.data[table],
            `Unexpected mutation: ${table}`
        );
    }

    const otherOrdersBefore = before.data.orders
        .map(JSON.parse)
        .filter(row => row.id !== 391);

    const otherOrdersAfter = after.data.orders
        .map(JSON.parse)
        .filter(row => row.id !== 391);

    assert.deepEqual(
        otherOrdersAfter,
        otherOrdersBefore
    );

    const otherPlantsBefore = before.data.plants
        .map(JSON.parse)
        .filter(row => row.id !== 1);

    const otherPlantsAfter = after.data.plants
        .map(JSON.parse)
        .filter(row => row.id !== 1);

    assert.deepEqual(
        otherPlantsAfter,
        otherPlantsBefore
    );

    assert.equal(after.data.orders.length, 7);

    assert.equal(
        after.data.order_fulfillments.length,
        6
    );

    const total = after.data.order_fulfillments
        .map(JSON.parse)
        .reduce(
            (sum, row) =>
                sum + BigInt(row.amount_paise),
            0n
        );

    assert.equal(total, 513700n);
}

async function main() {

    assert.equal(
        process.env.FULFILLMENT_CANCEL_APPROVAL,
        "COMMIT_LOCAL_CANCELLATION_391"
    );

    const pool = createFulfillmentPool();

    try {

        console.log("\n===== BASELINE VALIDATION =====");

        const before = await readDatabase(pool);

        validateBefore(before);

        console.log("Baseline SHA256:", before.hash);
        console.log("Baseline: PASSED");

        console.log("\n===== COMMITTED CANCELLATION =====");

        const result = await cancelOrder(
            pool,
            1,
            391
        );

        assert.equal(result.cancelled, true);
        assert.equal(result.replayed, false);
        assert.equal(result.order.id, 391);
        assert.equal(result.order.status, "cancelled");

        console.log("Cancellation service: SUCCESS");

        console.log("\n===== INDEPENDENT COMMITTED AUDIT =====");

        const committed = await readDatabase(pool);

        validateAfter(before, committed);

        console.log("Committed cancellation: VERIFIED");

        console.log("\n===== IDEMPOTENT REPLAY =====");

        const replay = await cancelOrder(
            pool,
            1,
            391
        );

        assert.equal(replay.cancelled, true);
        assert.equal(replay.replayed, true);
        assert.equal(replay.order.id, 391);

        const final = await readDatabase(pool);

        assert.deepEqual(
            final.data,
            committed.data
        );

        assert.equal(
            final.hash,
            committed.hash
        );

        console.log("Cancellation replay: PASSED");

        console.log("\n===== PHASE I.1.D PASSED =====");

        console.log("Order ID: 391");
        console.log("Order status: CANCELLED");
        console.log("Reservation status: RELEASED");
        console.log("Actual PostgreSQL COMMIT: VERIFIED");
        console.log("Physical stock: 1");
        console.log("Reserved stock: 0");
        console.log("Available stock: 1");
        console.log("Duplicate inventory release: NONE");
        console.log("Existing fulfillments: 6");
        console.log("Cart records: PRESERVED");
        console.log("Fulfilled financial total: INR 5137");

        console.log(
            "FINAL_BASELINE_SHA256=" + final.hash
        );

        console.log("Actual Razorpay requests: NONE");
        console.log("Production changes: NONE");

    } finally {

        await pool.end();
    }
}

main().catch(error => {

    console.error(
        "Committed cancellation test stopped:",
        error.code || error.name,
        error.message
    );

    console.error(
        "Inspect committed database state before retrying."
    );

    process.exitCode = 1;
});