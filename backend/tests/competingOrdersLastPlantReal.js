"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const {
    createFulfillmentPool
} = require("../utils/fulfillmentDbSafety");

const {
    createOrder,
    runTransaction
} = require("../utils/orderLifecycle");

const {
    assertReservationConsistency
} = require("../utils/inventoryReservation");

// ==================================================
// 1. CONFIGURATION
// ==================================================

const EXPECTED_BASELINE =
    "150bc73a8cd8f81ce20bbc3659b5edd2a7b05ad11b2b301f0c1c20fe505de60a";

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
        key: "tpp_last_plant_customer_A",
        body: {
            shipping_address:
                "Synthetic last plant address A"
        }
    },
    {
        customerId: 2,
        key: "tpp_last_plant_customer_B",
        body: {
            shipping_address:
                "Synthetic last plant address B"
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
// 3. COMPLETE TABLE SNAPSHOT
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
// 4. READ-ONLY AUDIT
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

        return {
            data,
            hash: hash(data)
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
// 5. VALIDATE BASELINE
// ==================================================

function assertBaseline(state) {

    assert.equal(
        state.hash,
        EXPECTED_BASELINE,
        "Zero-stock baseline has changed."
    );

    for (const table of [
        "orders",
        "order_items",
        "payment_attempts",
        "payment_transactions",
        "order_fulfillments"
    ]) {

        assert.equal(
            state.data[table].length,
            6
        );
    }

    const plants = state.data.plants
        .map(JSON.parse);

    const plant = plants.find(
        row => row.id === 1
    );

    assert.ok(plant);

    assert.equal(
        plant.name,
        "Test Monstera"
    );

    assert.equal(plant.stock, 0);
    assert.equal(plant.reserved_stock, 0);
    assert.equal(plant.is_active, true);

    const carts = state.data.cart_items
        .map(JSON.parse)
        .map(row => ({
            user_id: row.user_id,
            plant_id: row.plant_id,
            quantity: row.quantity
        }))
        .sort(
            (a, b) => a.user_id - b.user_id
        );

    assert.deepEqual(carts, [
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

    assert.equal(
        state.data.payment_webhook_events.length,
        0
    );
}

// ==================================================
// 6. PREPARE ONE SYNTHETIC PLANT
// ==================================================

async function prepareFixture(pool) {

    return runTransaction(
        pool,
        async client => {

            await verifyIdentity(client);

            await client.query(`
                SELECT pg_advisory_xact_lock(
                    20261208,
                    704
                )
            `);

            for (const customerId of [1, 2]) {

                await client.query(`
                    SELECT pg_advisory_xact_lock(
                        90211,
                        $1::integer
                    )
                `, [customerId]);
            }

            await client.query(`
                LOCK TABLE
                    public.plants,
                    public.orders,
                    public.order_items,
                    public.cart_items,
                    public.payment_attempts,
                    public.payment_transactions,
                    public.order_fulfillments
                IN SHARE ROW EXCLUSIVE MODE
            `);

            const before = await snapshot(client);

            assertBaseline({
                data: before,
                hash: hash(before)
            });

            const result = await client.query(`
                UPDATE public.plants
                SET stock = 1
                WHERE id = 1
                  AND name = 'Test Monstera'
                  AND stock = 0
                  AND reserved_stock = 0
                  AND is_active = TRUE
                RETURNING
                    id,
                    stock,
                    reserved_stock
            `);

            assert.equal(result.rowCount, 1);

            assert.deepEqual(result.rows[0], {
                id: 1,
                stock: 1,
                reserved_stock: 0
            });

            await assertReservationConsistency(
                client
            );

            const after = await snapshot(client);

            for (const table of TABLES) {

                if (table === "plants") {
                    continue;
                }

                assert.deepEqual(
                    after[table],
                    before[table],
                    `Unexpected fixture change: ${table}`
                );
            }

            const oldPlants =
                before.plants.map(JSON.parse);

            const newPlants =
                after.plants.map(JSON.parse);

            for (const plant of oldPlants) {

                const current = newPlants.find(
                    row => row.id === plant.id
                );

                assert.deepEqual(
                    current,
                    plant.id === 1
                        ? { ...plant, stock: 1 }
                        : plant
                );
            }

            return {
                data: after,
                hash: hash(after)
            };
        }
    );
}

// ==================================================
// 7. COMPETING CHECKOUT REQUESTS
// ==================================================

async function executeRace(pool) {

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

    const winners = [];
    const losers = [];

    for (let i = 0; i < results.length; i++) {

        const result = results[i];

        if (result.status === "fulfilled") {

            winners.push({
                request: REQUESTS[i],
                result: result.value
            });

        } else {

            losers.push({
                request: REQUESTS[i],
                error: result.reason
            });
        }
    }

    console.table(
        results.map((result, index) => ({
            customer: REQUESTS[index].customerId,
            outcome: result.status,
            error:
                result.status === "rejected"
                    ? result.reason.code
                    : null
        }))
    );

    assert.equal(
        winners.length,
        1,
        "Exactly one checkout must succeed."
    );

    assert.equal(
        losers.length,
        1,
        "Exactly one checkout must be rejected."
    );

    assert.equal(
        losers[0].error.code,
        "INSUFFICIENT_STOCK"
    );

    assert.equal(
        losers[0].error.details?.plant_id,
        1
    );

    assert.equal(
        losers[0].error.details?.requested,
        1
    );

    assert.equal(
        losers[0].error.details?.available,
        0
    );

    return {
        winner: winners[0].request,
        loser: losers[0].request
    };
}

// ==================================================
// 8. INDEPENDENT POST-CHECKOUT AUDIT
// ==================================================

function auditResult(before, after, race) {

    const mutableTables = new Set([
        "plants",
        "orders",
        "order_items"
    ]);

    for (const table of TABLES) {

        if (mutableTables.has(table)) {
            continue;
        }

        assert.deepEqual(
            after.data[table],
            before.data[table],
            `Unexpected mutation: ${table}`
        );
    }

    assert.equal(
        after.data.orders.length,
        before.data.orders.length + 1
    );

    assert.equal(
        after.data.order_items.length,
        before.data.order_items.length + 1
    );

    for (const table of [
        "orders",
        "order_items"
    ]) {

        for (const record of before.data[table]) {

            assert.ok(
                after.data[table].includes(record),
                `Existing record changed: ${table}`
            );
        }
    }

    const oldPlants =
        before.data.plants.map(JSON.parse);

    const newPlants =
        after.data.plants.map(JSON.parse);

    for (const plant of oldPlants) {

        const current = newPlants.find(
            row => row.id === plant.id
        );

        assert.deepEqual(
            current,
            plant.id === 1
                ? {
                    ...plant,
                    reserved_stock: 1
                }
                : plant
        );
    }

    const orders =
        after.data.orders.map(JSON.parse);

    const activeOrders = orders.filter(
        row => row.reservation_status === "active"
    );

    assert.equal(activeOrders.length, 1);

    const order = activeOrders[0];

    assert.equal(
        order.user_id,
        race.winner.customerId
    );

    assert.equal(
        order.idempotency_key,
        race.winner.key
    );

    assert.equal(order.status, "pending");

    assert.equal(
        order.payment_status,
        "pending"
    );

    assert.equal(
        order.inventory_deducted,
        false
    );

    assert.equal(
        Number(order.total_amount),
        548
    );

    assert.ok(
        Date.parse(order.reservation_expires_at) >
        Date.parse(order.reserved_at)
    );

    assert.equal(
        orders.some(
            row =>
                row.idempotency_key ===
                race.loser.key
        ),
        false
    );

    const items =
        after.data.order_items
            .map(JSON.parse)
            .filter(
                row => row.order_id === order.id
            );

    assert.equal(items.length, 1);

    assert.equal(items[0].plant_id, 1);
    assert.equal(items[0].quantity, 1);

    const plant = newPlants.find(
        row => row.id === 1
    );

    assert.equal(plant.stock, 1);
    assert.equal(plant.reserved_stock, 1);

    assert.equal(
        plant.stock - plant.reserved_stock,
        0
    );

    const fulfillmentTotal =
        after.data.order_fulfillments
            .map(JSON.parse)
            .reduce(
                (sum, row) =>
                    sum + BigInt(row.amount_paise),
                0n
            );

    assert.equal(
        fulfillmentTotal,
        513700n
    );

    return order;
}

// ==================================================
// 9. MAIN TEST
// ==================================================

async function main() {

    assert.equal(
        process.env.FULFILLMENT_COMPETING_APPROVAL,
        "EXECUTE_LOCAL_LAST_PLANT_TEST"
    );

    const pool = createFulfillmentPool();

    try {

        console.log(
            "\n===== BASELINE VALIDATION ====="
        );

        const baseline = await readDatabase(pool);

        assertBaseline(baseline);

        console.log(
            "Baseline SHA256:",
            baseline.hash
        );

        console.log("Baseline: VERIFIED");

        console.log(
            "\n===== PREPARE LAST-PLANT FIXTURE ====="
        );

        const prepared = await prepareFixture(pool);

        const committed = await readDatabase(pool);

        assert.equal(
            committed.hash,
            prepared.hash
        );

        console.log(
            "Fixture transaction: COMMITTED"
        );

        console.log(
            "Fixture SHA256:",
            committed.hash
        );

        console.log(
            "\n===== CONCURRENT CHECKOUT RACE ====="
        );

        const race = await executeRace(pool);

        console.log(
            "\n===== INDEPENDENT DATABASE AUDIT ====="
        );

        const after = await readDatabase(pool);

        const order = auditResult(
            committed,
            after,
            race
        );

        console.table([{
            order_id: order.id,
            winning_customer:
                race.winner.customerId,
            rejected_customer:
                race.loser.customerId,
            total: order.total_amount,
            status: order.status,
            reservation:
                order.reservation_status
        }]);

        console.log(
            "\n===== LAST-PLANT RACE PASSED ====="
        );

        console.log("Concurrent checkouts: 2");
        console.log("Successful checkouts: 1");
        console.log("Correct rejections: 1");
        console.log("Overselling: NONE");
        console.log("Physical stock: 1");
        console.log("Reserved stock: 1");
        console.log("Available stock: 0");
        console.log("New active reservations: 1");
        console.log("Existing fulfillments: 6");
        console.log("New payment records: 0");
        console.log("Fulfilled total: INR 5137");
        console.log("Pending order total: INR 548");
        console.log("Unchanged tables: 15/18");

        console.log(
            `WINNING_ORDER_ID=${order.id}`
        );

        console.log(
            `WINNING_CUSTOMER_ID=${race.winner.customerId}`
        );

        console.log(
            `FINAL_FIXTURE_SHA256=${after.hash}`
        );

        console.log("Actual Razorpay requests: NONE");
        console.log("Production changes: NONE");

    } finally {

        await pool.end();
    }
}

main().catch(error => {

    console.error(
        "Last-plant test stopped:",
        error.code || error.name,
        error.message
    );

    console.error(
        "Inspect database state before retrying."
    );

    process.exitCode = 1;
});