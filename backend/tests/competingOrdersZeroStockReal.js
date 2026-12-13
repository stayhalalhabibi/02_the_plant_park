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

// ==================================================
// 1. TABLES AND TEST CONFIGURATION
// ==================================================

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

const REQUESTS = [
    {
        customerId: 1,
        key: "tpp_zero_stock_customer_A",
        body: {
            shipping_address:
                "Synthetic test address for Customer A"
        }
    },
    {
        customerId: 2,
        key: "tpp_zero_stock_customer_B",
        body: {
            shipping_address:
                "Synthetic test address for Customer B"
        }
    }
];

// ==================================================
// 2. DATABASE SAFETY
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
// 3. COMPLETE DATABASE SNAPSHOT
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
// 4. INDEPENDENT READ-ONLY AUDIT
// ==================================================

async function readDatabase(pool) {

    const client = await pool.connect();

    let discard = false;

    try {

        await client.query(`
            BEGIN ISOLATION LEVEL
            REPEATABLE READ READ ONLY
        `);

        await verifyIdentity(client);

        await assertReservationConsistency(client);

        const data = await snapshot(client);

        const inventory = await client.query(`
            SELECT
                id,
                stock,
                reserved_stock,
                stock - reserved_stock
                    AS available_stock
            FROM public.plants
            WHERE id = 1
        `);

        const carts = await client.query(`
            SELECT
                user_id,
                plant_id,
                quantity
            FROM public.cart_items
            ORDER BY user_id
        `);

        const totals = await client.query(`
            SELECT
                (
                    SELECT SUM(total_amount)
                    FROM public.orders
                ) AS order_total,

                (
                    SELECT SUM(amount_paise)
                    FROM public.payment_transactions
                ) AS payment_total,

                (
                    SELECT SUM(amount_paise)
                    FROM public.order_fulfillments
                ) AS fulfillment_total
        `);

        return {
            data,
            hash: hash(data),
            inventory: inventory.rows[0],
            carts: carts.rows,
            totals: totals.rows[0]
        };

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

// ==================================================
// 5. FIXTURE ASSERTIONS
// ==================================================

function assertFixture(state) {

    assert.deepEqual(state.inventory, {
        id: 1,
        stock: 0,
        reserved_stock: 0,
        available_stock: 0
    });

    assert.deepEqual(state.carts, [
        {
            user_id: 1,
            plant_id: 1,
            quantity: 1
        },
        {
            user_id: 2,
            plant_id: 1,
            quantity: 1
        }
    ]);

    for (const table of [
        "orders",
        "order_items",
        "payment_attempts",
        "payment_transactions",
        "order_fulfillments"
    ]) {

        assert.equal(
            state.data[table].length,
            6,
            `Unexpected count: ${table}`
        );
    }

    assert.equal(
        state.data.payment_webhook_events.length,
        0
    );

    assert.equal(
        Number(state.totals.order_total),
        5137
    );

    assert.equal(
        Number(state.totals.payment_total),
        513700
    );

    assert.equal(
        Number(state.totals.fulfillment_total),
        513700
    );
}

// ==================================================
// 6. CONCURRENT CHECKOUT EXECUTION
// ==================================================

async function executeCheckouts(pool) {

    console.log(
        "\n===== CONCURRENT ZERO-STOCK CHECKOUTS ====="
    );

    const results = await Promise.allSettled(
        REQUESTS.map(request =>
            createOrder(
                pool,
                request.customerId,
                request.key,
                request.body
            )
        )
    );

    const report = [];

    for (let i = 0; i < results.length; i++) {

        const result = results[i];

        assert.equal(
            result.status,
            "rejected",
            "Zero-stock checkout unexpectedly succeeded."
        );

        assert.equal(
            result.reason.code,
            "INSUFFICIENT_STOCK",
            "Unexpected rejection reason."
        );

        assert.equal(
            result.reason.details?.plant_id,
            1
        );

        assert.equal(
            result.reason.details?.requested,
            1
        );

        assert.equal(
            result.reason.details?.available,
            0
        );

        report.push({
            customer: REQUESTS[i].customerId,
            outcome: "REJECTED",
            error: result.reason.code,
            requested: 1,
            available: 0
        });
    }

    console.table(report);

    console.log("Correct stock rejections: 2/2");
    console.log("Successful checkouts: 0");
}

// ==================================================
// 7. MAIN TEST
// ==================================================

async function main() {

    assert.equal(
        process.env.FULFILLMENT_COMPETING_APPROVAL,
        "EXECUTE_LOCAL_ZERO_STOCK_TEST"
    );

    const expectedHash =
        process.env.FULFILLMENT_FIXTURE_HASH;

    assert.match(
        expectedHash || "",
        /^[a-f0-9]{64}$/
    );

    const pool = createFulfillmentPool();

    try {

        console.log(
            "\n===== BASELINE VALIDATION ====="
        );

        const before = await readDatabase(pool);

        assert.equal(
            before.hash,
            expectedHash,
            "Committed fixture hash mismatch."
        );

        assertFixture(before);

        console.log(
            "Fixture SHA256:",
            before.hash
        );

        console.log("Fixture validation: PASSED");

        await executeCheckouts(pool);

        console.log(
            "\n===== INDEPENDENT POST-TEST AUDIT ====="
        );

        const after = await readDatabase(pool);

        assertFixture(after);

        for (const table of TABLES) {

            assert.deepEqual(
                after.data[table],
                before.data[table],
                `Unexpected mutation: ${table}`
            );
        }

        assert.equal(
            after.hash,
            before.hash
        );

        console.table([after.inventory]);

        console.log(
            "Before SHA256:",
            before.hash
        );

        console.log(
            "After SHA256:",
            after.hash
        );

        console.log(
            "\n===== ZERO-STOCK TEST PASSED ====="
        );

        console.log("Concurrent requests: 2/2");
        console.log("Correct rejections: 2/2");
        console.log("Successful checkouts: 0");
        console.log("New orders: 0");
        console.log("New reservations: 0");
        console.log("New payment records: 0");
        console.log("Existing fulfillments: 6");
        console.log("Physical stock: 0");
        console.log("Reserved stock: 0");
        console.log("Available stock: 0");
        console.log("All 18 table snapshots: UNCHANGED");
        console.log("Financial total: INR 5137");
        console.log("Actual Razorpay requests: NONE");
        console.log("Production changes: NONE");

        console.log(
            `FINAL_FIXTURE_SHA256=${after.hash}`
        );

    } finally {

        await pool.end();
    }
}

main().catch(error => {

    console.error(
        "Zero-stock test stopped:",
        error.code || error.name,
        error.message
    );

    console.error(
        "Inspect database state before retrying."
    );

    process.exitCode = 1;
});