"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const {
    createFulfillmentPool
} = require("../utils/fulfillmentDbSafety");

const {
    runTransaction
} = require("../utils/orderLifecycle");

const {
    assertReservationConsistency
} = require("../utils/inventoryReservation");

// ==================================================
// 1. VERIFIED BASELINE
// ==================================================

const EXPECTED_BASELINE =
    "5d702ce9f9da425e3dcc7fdcdfaebccae8e4e210ffb37bd3599a6178461ebeae";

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

const SCENARIOS = Object.freeze({
    ZERO_STOCK: {
        stock: 0,
        customers: [1, 2]
    },

    LAST_PLANT: {
        stock: 1,
        customers: [1, 2]
    },

    SUFFICIENT_STOCK: {
        stock: 2,
        customers: [1, 2]
    }
});

// ==================================================
// 2. DATABASE IDENTITY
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
// 4. BASELINE VALIDATION
// ==================================================

async function verifyBaseline(client) {

    await verifyIdentity(client);

    const before = await snapshot(client);

    assert.equal(
        hash(before),
        EXPECTED_BASELINE,
        "Verified Batch C baseline has changed."
    );

    for (const table of [
        "orders",
        "order_items",
        "payment_attempts",
        "payment_transactions",
        "order_fulfillments"
    ]) {

        assert.equal(before[table].length, 6);
    }

    assert.equal(before.cart_items.length, 0);

    assert.equal(
        before.payment_webhook_events.length,
        0
    );

    const customers = await client.query(`
        SELECT id, email
        FROM public.users
        ORDER BY id
    `);

    assert.deepEqual(customers.rows, [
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
        SELECT
            id,
            name,
            stock,
            reserved_stock,
            is_active
        FROM public.plants
        ORDER BY id
    `);

    assert.deepEqual(plants.rows, [
        {
            id: 1,
            name: "Test Monstera",
            stock: 0,
            reserved_stock: 0,
            is_active: true
        },
        {
            id: 2,
            name: "Test Snake Plant",
            stock: 0,
            reserved_stock: 0,
            is_active: true
        },
        {
            id: 3,
            name: "Test Archived Plant",
            stock: 5,
            reserved_stock: 0,
            is_active: false
        }
    ]);

    await assertReservationConsistency(client);

    console.log("Database identity: PASSED");
    console.log("Baseline SHA256: VERIFIED");
    console.log("Synthetic customers: VERIFIED");
    console.log("Existing fulfillments: 6");

    return before;
}

// ==================================================
// 5. PREPARE FIXTURES
// ==================================================

async function prepareFixtures(
    client,
    scenarioName,
    scenario
) {

    await verifyIdentity(client);

    await client.query(`
        SELECT pg_advisory_xact_lock(
            20261208,
            704
        )
    `);

    // Lock both synthetic customers in ascending order.

    for (const customerId of scenario.customers) {

        await client.query(`
            SELECT pg_advisory_xact_lock(
                90211,
                $1::integer
            )
        `, [customerId]);
    }

    await client.query(`
        LOCK TABLE
            public.users,
            public.categories,
            public.plants,
            public.orders,
            public.order_items,
            public.cart_items,
            public.payment_attempts,
            public.payment_transactions,
            public.order_fulfillments
        IN SHARE ROW EXCLUSIVE MODE
    `);

    const before = await verifyBaseline(client);

    // Only the synthetic Monstera may be restocked.

    const updated = await client.query(`
        UPDATE public.plants
        SET stock = $1
        WHERE id = 1
          AND name = 'Test Monstera'
          AND stock = 0
          AND reserved_stock = 0
          AND is_active = TRUE
        RETURNING id, stock, reserved_stock
    `, [scenario.stock]);

    assert.equal(updated.rowCount, 1);

    assert.deepEqual(updated.rows[0], {
        id: 1,
        stock: scenario.stock,
        reserved_stock: 0
    });

    // Synthetic carts intentionally compete for stock.
    // Checkout must independently validate availability.

    for (const customerId of scenario.customers) {

        const inserted = await client.query(`
            INSERT INTO public.cart_items (
                user_id,
                plant_id,
                quantity
            )
            VALUES ($1, 1, 1)
            RETURNING user_id, plant_id, quantity
        `, [customerId]);

        assert.equal(inserted.rowCount, 1);

        assert.deepEqual(inserted.rows[0], {
            user_id: customerId,
            plant_id: 1,
            quantity: 1
        });
    }

    await assertReservationConsistency(client);

    const after = await snapshot(client);

    // Only inventory and synthetic carts may change.

    for (const table of TABLES) {

        if (
            table === "plants" ||
            table === "cart_items"
        ) {
            continue;
        }

        assert.deepEqual(
            after[table],
            before[table],
            `Unexpected change: ${table}`
        );
    }

    const previousPlants =
        before.plants.map(JSON.parse);

    const currentPlants =
        after.plants.map(JSON.parse);

    for (const plant of previousPlants) {

        const current = currentPlants.find(
            row => row.id === plant.id
        );

        assert.ok(current);

        assert.deepEqual(
            current,
            plant.id === 1
                ? {
                    ...plant,
                    stock: scenario.stock
                }
                : plant
        );
    }

    assert.equal(after.cart_items.length, 2);

    console.log("Synthetic carts: CREATED");
    console.log("Existing financial records: PRESERVED");
    console.log("Existing fulfillments: PRESERVED");

    return {
        scenario: scenarioName,
        stock: scenario.stock,
        customers: scenario.customers,
        fixtureHash: hash(after)
    };
}

// ==================================================
// 6. INDEPENDENT POST-COMMIT VERIFICATION
// ==================================================

async function verifyCommitted(pool, fixture) {

    const client = await pool.connect();

    let discard = false;

    try {

        await client.query(`
            BEGIN ISOLATION LEVEL
            REPEATABLE READ READ ONLY
        `);

        await verifyIdentity(client);

        const current = await snapshot(client);

        assert.equal(
            hash(current),
            fixture.fixtureHash
        );

        const stock = await client.query(`
            SELECT
                stock,
                reserved_stock,
                stock - reserved_stock
                    AS available_stock
            FROM public.plants
            WHERE id = 1
        `);

        assert.deepEqual(stock.rows[0], {
            stock: fixture.stock,
            reserved_stock: 0,
            available_stock: fixture.stock
        });

        const carts = await client.query(`
            SELECT user_id, plant_id, quantity
            FROM public.cart_items
            ORDER BY user_id
        `);

        assert.deepEqual(carts.rows, [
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

        await assertReservationConsistency(client);

        console.table(stock.rows);
        console.table(carts.rows);

        console.log("Committed fixture: VERIFIED");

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
// 7. MAIN
// ==================================================

async function main() {

    assert.equal(
        process.env.FULFILLMENT_COMPETING_APPROVAL,
        "PREPARE_LOCAL_COMPETING_FIXTURE"
    );

    const scenarioName = process.argv[2];

    assert.ok(
        Object.hasOwn(SCENARIOS, scenarioName),
        "Invalid fixture scenario."
    );

    const scenario = SCENARIOS[scenarioName];

    const pool = createFulfillmentPool();

    try {

        const fixture = await runTransaction(
            pool,
            client => prepareFixtures(
                client,
                scenarioName,
                scenario
            )
        );

        console.log("Fixture transaction: COMMITTED");

        await verifyCommitted(pool, fixture);

        console.log(
            JSON.stringify(fixture, null, 2)
        );

        console.log(
            "\n===== COMPETING FIXTURE PREPARED ====="
        );

        console.log("Existing fulfillments: 6");
        console.log("Synthetic financial total: INR 5137");
        console.log("New orders: NONE");
        console.log("New payments: NONE");
        console.log("Actual Razorpay requests: NONE");
        console.log("Production changes: NONE");

    } finally {

        await pool.end();
    }
}

main().catch(error => {

    console.error(
        "Fixture preparation stopped:",
        error.code || error.name,
        error.message
    );

    console.error(
        "Inspect database state before retrying."
    );

    process.exitCode = 1;
});