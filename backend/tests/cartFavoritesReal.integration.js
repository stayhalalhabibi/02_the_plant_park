
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const jwt = require("jsonwebtoken");
const crypto = require("node:crypto");
const { Pool } = require("pg");
const { once } = require("node:events");

const {
    TEST_DATABASE,
    validateTestConfig,
    verifyTestDatabase
} = require("../utils/integrationDbSafety");

// ========================================
// 1. MANDATORY SAFETY CONFIGURATION
// ========================================

if (process.env.NODE_ENV !== "test") {
    throw new Error("NODE_ENV must be test");
}

if (process.env.RUN_REAL_INTEGRATION !== "yes") {
    throw new Error("Explicit integration test approval required");
}

if (!process.env.INTEGRATION_DB_PASSWORD) {
    throw new Error("Integration database password required");
}

const config = {
    host: "127.0.0.1",
    port: 5432,
    database: TEST_DATABASE,
    user: "postgres",
    password: process.env.INTEGRATION_DB_PASSWORD,
    ssl: false,
    max: 5,
    connectionTimeoutMillis: 5000,
    statement_timeout: 10000,
    lock_timeout: 5000,
    idle_in_transaction_session_timeout: 15000
};

validateTestConfig(config);

process.env.JWT_SECRET =
    crypto.randomBytes(64).toString("hex");

const pool = new Pool(config);

// Verify every acquired connection before use.
async function safeConnect() {
    const client = await pool.connect();

    try {
        await verifyTestDatabase(client);
        return client;
    } catch (error) {
        client.release(error);
        throw error;
    }
}

const guardedPool = {
    connect: safeConnect,

    async query(sql, params) {
        const client = await safeConnect();

        try {
            return await client.query(sql, params);
        } finally {
            client.release();
        }
    }
};

// Inject the guarded real PostgreSQL pool.
// Do not load the application's normal DB configuration.

const dbPath = require.resolve("../config/db");

require.cache[dbPath] = {
    id: dbPath,
    filename: dbPath,
    loaded: true,
    exports: guardedPool
};

const cartRoutes = require("../routes/cartRoutes");
const favoriteRoutes = require("../routes/favoriteRoutes");

// ========================================
// 2. TEST HELPERS
// ========================================

let server;
let customerA;
let customerB;
let availablePlant;
let outOfStockPlant;
let archivedPlant;
let fixturesVerified = false;

function tokenFor(customer) {
    return jwt.sign(
        {
            id: customer.id,
            email: customer.email,
            type: "customer"
        },
        process.env.JWT_SECRET,
        {
            algorithm: "HS256",
            expiresIn: "5m"
        }
    );
}

async function request(
    method,
    path,
    customer,
    body
) {
    const response = await fetch(
        `http://127.0.0.1:${server.address().port}${path}`,
        {
            method,
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${tokenFor(customer)}`
            },
            body: body === undefined
                ? undefined
                : JSON.stringify(body),
            signal: AbortSignal.timeout(15000)
        }
    );

    return {
        status: response.status,
        data: await response.json()
    };
}

async function resetTestItems() {
    assert.equal(fixturesVerified, true);

    const ids = [customerA.id, customerB.id];

    await guardedPool.query(
        "DELETE FROM cart_items WHERE user_id = ANY($1::int[])",
        [ids]
    );

    await guardedPool.query(
        "DELETE FROM favorites WHERE user_id = ANY($1::int[])",
        [ids]
    );
}

async function getCartRows(customer) {
    const result = await guardedPool.query(
        `SELECT *
         FROM cart_items
         WHERE user_id = $1
         ORDER BY id`,
        [customer.id]
    );

    return result.rows;
}

async function getFavoriteRows(customer) {
    const result = await guardedPool.query(
        `SELECT *
         FROM favorites
         WHERE user_id = $1
         ORDER BY id`,
        [customer.id]
    );

    return result.rows;
}

// ========================================
// 3. VERIFY SYNTHETIC FIXTURES
// ========================================

async function verifyFixtures() {
    const users = await guardedPool.query(
        "SELECT id, name, email FROM users ORDER BY id"
    );

    assert.equal(users.rows.length, 2);

    customerA = users.rows.find(
        user => user.email === "customer-a@example.test"
    );

    customerB = users.rows.find(
        user => user.email === "customer-b@example.test"
    );

    assert.ok(customerA);
    assert.ok(customerB);

    assert.equal(
        customerA.name,
        "Integration Customer A"
    );

    assert.equal(
        customerB.name,
        "Integration Customer B"
    );

    const categories = await guardedPool.query(
        "SELECT id, name FROM categories"
    );

    assert.equal(categories.rows.length, 1);

    assert.equal(
        categories.rows[0].name,
        "Integration Test Plants"
    );

    const plants = await guardedPool.query(
        `SELECT id, name, price, stock,
                is_active, category_id
         FROM plants`
    );

    assert.equal(plants.rows.length, 3);

    availablePlant = plants.rows.find(
        plant => plant.name === "Test Monstera"
    );

    outOfStockPlant = plants.rows.find(
        plant => plant.name === "Test Snake Plant"
    );

    archivedPlant = plants.rows.find(
        plant => plant.name === "Test Archived Plant"
    );

    assert.ok(availablePlant);
    assert.ok(outOfStockPlant);
    assert.ok(archivedPlant);

    assert.equal(availablePlant.stock, 10);
    assert.equal(availablePlant.is_active, true);
    assert.equal(Number(availablePlant.price), 499);

    assert.equal(outOfStockPlant.stock, 0);
    assert.equal(outOfStockPlant.is_active, true);

    assert.equal(archivedPlant.stock, 5);
    assert.equal(archivedPlant.is_active, false);

    for (const plant of plants.rows) {
        assert.equal(
            plant.category_id,
            categories.rows[0].id
        );
    }

    const counts = await guardedPool.query(`
        SELECT
            (SELECT COUNT(*) FROM cart_items)::int
                AS cart_count,
            (SELECT COUNT(*) FROM favorites)::int
                AS favorite_count
    `);

    assert.equal(counts.rows[0].cart_count, 0);
    assert.equal(counts.rows[0].favorite_count, 0);

    fixturesVerified = true;
}

// ========================================
// 4. REAL INTEGRATION TEST SUITE
// ========================================

test(
    "Real PostgreSQL cart and favorites integration",
    { timeout: 180000 },
    async t => {
        try {
            await verifyFixtures();

            const app = express();

            app.use(express.json());

            app.use("/api/cart", cartRoutes);
            app.use("/api/favorites", favoriteRoutes);

            server = app.listen(0, "127.0.0.1");

            await once(server, "listening");

            // TEST 1
            await t.test("Cart insertion persists", async () => {
                await resetTestItems();

                const response = await request(
                    "POST", "/api/cart", customerA,
                    {
                        plant_id: availablePlant.id,
                        quantity: 2
                    }
                );

                assert.equal(response.status, 201);

                const rows = await getCartRows(customerA);

                assert.equal(rows.length, 1);
                assert.equal(rows[0].quantity, 2);
            });

            // TEST 2
            await t.test("Cart merges existing quantity", async () => {
                await resetTestItems();

                for (const quantity of [2, 3]) {
                    const response = await request(
                        "POST", "/api/cart", customerA,
                        {
                            plant_id: availablePlant.id,
                            quantity
                        }
                    );

                    assert.equal(response.status, 201);
                }

                const rows = await getCartRows(customerA);

                assert.equal(rows.length, 1);
                assert.equal(rows[0].quantity, 5);
            });

            // TEST 3
            await t.test("Cart quantity update persists", async () => {
                await resetTestItems();

                const added = await request(
                    "POST", "/api/cart", customerA,
                    {
                        plant_id: availablePlant.id,
                        quantity: 2
                    }
                );

                assert.equal(added.status, 201);

                const id = added.data.cartItem.id;

                const updated = await request(
                    "PUT", `/api/cart/${id}`, customerA,
                    { quantity: 4 }
                );

                assert.equal(updated.status, 200);

                const rows = await getCartRows(customerA);

                assert.equal(rows[0].quantity, 4);
            });

            // TEST 4
            await t.test("Cart deletion persists", async () => {
                await resetTestItems();

                const added = await request(
                    "POST", "/api/cart", customerA,
                    {
                        plant_id: availablePlant.id,
                        quantity: 1
                    }
                );

                assert.equal(added.status, 201);

                const removed = await request(
                    "DELETE",
                    `/api/cart/${added.data.cartItem.id}`,
                    customerA
                );

                assert.equal(removed.status, 200);

                assert.equal(
                    (await getCartRows(customerA)).length,
                    0
                );
            });

            // TEST 5
            await t.test("Customer cart ownership isolation", async () => {
                await resetTestItems();

                const added = await request(
                    "POST", "/api/cart", customerA,
                    {
                        plant_id: availablePlant.id,
                        quantity: 2
                    }
                );

                assert.equal(added.status, 201);

                const path = `/api/cart/${added.data.cartItem.id}`;

                const update = await request(
                    "PUT", path, customerB,
                    { quantity: 5 }
                );

                const remove = await request(
                    "DELETE", path, customerB
                );

                const read = await request(
                    "GET", "/api/cart", customerB
                );

                assert.equal(update.status, 404);
                assert.equal(remove.status, 404);
                assert.equal(read.status, 200);
                assert.deepEqual(read.data, []);

                const rows = await getCartRows(customerA);

                assert.equal(rows.length, 1);
                assert.equal(rows[0].quantity, 2);
            });

            // TEST 6
            await t.test("Concurrent additions merge correctly", async () => {
                await resetTestItems();

                const add = () => request(
                    "POST", "/api/cart", customerA,
                    {
                        plant_id: availablePlant.id,
                        quantity: 3
                    }
                );

                const results = await Promise.all([
                    add(),
                    add()
                ]);

                assert.deepEqual(
                    results.map(r => r.status),
                    [201, 201]
                );

                const rows = await getCartRows(customerA);

                assert.equal(rows.length, 1);
                assert.equal(rows[0].quantity, 6);
            });

            // TEST 7
            await t.test("Concurrent additions respect stock limit", async () => {
                await resetTestItems();

                const add = () => request(
                    "POST", "/api/cart", customerA,
                    {
                        plant_id: availablePlant.id,
                        quantity: 6
                    }
                );

                const results = await Promise.all([
                    add(),
                    add()
                ]);

                assert.deepEqual(
                    results.map(r => r.status).sort(),
                    [201, 409]
                );

                const rows = await getCartRows(customerA);

                assert.equal(rows.length, 1);
                assert.equal(rows[0].quantity, 6);
            });

            // TEST 8
            await t.test("Concurrent POST and PUT remain consistent", async () => {
                await resetTestItems();

                const added = await request(
                    "POST", "/api/cart", customerA,
                    {
                        plant_id: availablePlant.id,
                        quantity: 2
                    }
                );

                assert.equal(added.status, 201);

                const results = await Promise.all([
                    request(
                        "POST", "/api/cart", customerA,
                        {
                            plant_id: availablePlant.id,
                            quantity: 2
                        }
                    ),
                    request(
                        "PUT",
                        `/api/cart/${added.data.cartItem.id}`,
                        customerA,
                        { quantity: 3 }
                    )
                ]);

                assert.deepEqual(
                    results.map(r => r.status),
                    [201, 200]
                );

                const rows = await getCartRows(customerA);

                assert.equal(rows.length, 1);

                assert.ok(
                    [3, 5].includes(rows[0].quantity)
                );
            });

            // TEST 9
            await t.test("Archived plant cannot enter cart", async () => {
                await resetTestItems();

                const response = await request(
                    "POST", "/api/cart", customerA,
                    {
                        plant_id: archivedPlant.id,
                        quantity: 1
                    }
                );

                assert.equal(response.status, 409);

                assert.equal(
                    (await getCartRows(customerA)).length,
                    0
                );
            });

            // TEST 10
            await t.test("Out-of-stock plant cannot enter cart", async () => {
                await resetTestItems();

                const response = await request(
                    "POST", "/api/cart", customerA,
                    {
                        plant_id: outOfStockPlant.id,
                        quantity: 1
                    }
                );

                assert.equal(response.status, 409);

                assert.equal(
                    (await getCartRows(customerA)).length,
                    0
                );
            });

            // TEST 11
            await t.test("Rejected update preserves existing quantity", async () => {
                await resetTestItems();

                const added = await request(
                    "POST", "/api/cart", customerA,
                    {
                        plant_id: availablePlant.id,
                        quantity: 2
                    }
                );

                assert.equal(added.status, 201);

                const rejected = await request(
                    "PUT",
                    `/api/cart/${added.data.cartItem.id}`,
                    customerA,
                    { quantity: 11 }
                );

                assert.equal(rejected.status, 409);

                const rows = await getCartRows(customerA);

                assert.equal(rows[0].quantity, 2);
            });

            // TEST 12
            await t.test("Cart pricing endpoint uses real database", async () => {
                await resetTestItems();

                const added = await request(
                    "POST", "/api/cart", customerA,
                    {
                        plant_id: availablePlant.id,
                        quantity: 1
                    }
                );

                assert.equal(added.status, 201);

                const response = await request(
                    "GET", "/api/cart/pricing", customerA
                );

                assert.equal(response.status, 200);
                assert.ok(response.data.pricing);
                assert.equal(
                    typeof response.data.pricing,
                    "object"
                );
            });

            // TEST 13
            await t.test("Favorite insertion persists", async () => {
                await resetTestItems();

                const response = await request(
                    "POST", "/api/favorites", customerA,
                    { plant_id: availablePlant.id }
                );

                assert.equal(response.status, 201);

                const rows = await getFavoriteRows(customerA);

                assert.equal(rows.length, 1);

                assert.equal(
                    rows[0].plant_id,
                    availablePlant.id
                );
            });

            // TEST 14
            await t.test("Concurrent duplicate favorites are rejected", async () => {
                await resetTestItems();

                const add = () => request(
                    "POST", "/api/favorites", customerA,
                    { plant_id: availablePlant.id }
                );

                const results = await Promise.all([
                    add(),
                    add()
                ]);

                assert.deepEqual(
                    results.map(r => r.status).sort(),
                    [201, 409]
                );

                assert.equal(
                    (await getFavoriteRows(customerA)).length,
                    1
                );
            });

            // TEST 15
            await t.test("Favorite ownership isolation", async () => {
                await resetTestItems();

                const added = await request(
                    "POST", "/api/favorites", customerA,
                    { plant_id: availablePlant.id }
                );

                assert.equal(added.status, 201);

                const removed = await request(
                    "DELETE",
                    `/api/favorites/${added.data.favorite.id}`,
                    customerB
                );

                assert.equal(removed.status, 404);

                const read = await request(
                    "GET", "/api/favorites", customerB
                );

                assert.equal(read.status, 200);
                assert.deepEqual(read.data, []);

                assert.equal(
                    (await getFavoriteRows(customerA)).length,
                    1
                );
            });

            // TEST 16
            await t.test("Archived plant cannot enter favorites", async () => {
                await resetTestItems();

                const response = await request(
                    "POST", "/api/favorites", customerA,
                    { plant_id: archivedPlant.id }
                );

                assert.equal(response.status, 409);

                assert.equal(
                    (await getFavoriteRows(customerA)).length,
                    0
                );
            });

            // TEST 17
            await t.test("Active out-of-stock plant can enter favorites", async () => {
                await resetTestItems();

                const response = await request(
                    "POST", "/api/favorites", customerA,
                    { plant_id: outOfStockPlant.id }
                );

                assert.equal(response.status, 201);

                assert.equal(
                    (await getFavoriteRows(customerA)).length,
                    1
                );
            });

            // TEST 18
            await t.test("Favorite deletion persists", async () => {
                await resetTestItems();

                const added = await request(
                    "POST", "/api/favorites", customerA,
                    { plant_id: availablePlant.id }
                );

                assert.equal(added.status, 201);

                const removed = await request(
                    "DELETE",
                    `/api/favorites/${added.data.favorite.id}`,
                    customerA
                );

                assert.equal(removed.status, 200);

                assert.equal(
                    (await getFavoriteRows(customerA)).length,
                    0
                );
            });

            // TEST 19
            await t.test("Different customers can favorite the same plant", async () => {
                await resetTestItems();

                const results = await Promise.all([
                    request(
                        "POST", "/api/favorites", customerA,
                        { plant_id: availablePlant.id }
                    ),
                    request(
                        "POST", "/api/favorites", customerB,
                        { plant_id: availablePlant.id }
                    )
                ]);

                assert.deepEqual(
                    results.map(r => r.status),
                    [201, 201]
                );

                assert.equal(
                    (await getFavoriteRows(customerA)).length,
                    1
                );

                assert.equal(
                    (await getFavoriteRows(customerB)).length,
                    1
                );
            });

            // TEST 20
            await t.test("Cart operations do not deduct inventory", async () => {
                await resetTestItems();

                const response = await request(
                    "POST", "/api/cart", customerA,
                    {
                        plant_id: availablePlant.id,
                        quantity: 5
                    }
                );

                assert.equal(response.status, 201);

                const result = await guardedPool.query(
                    "SELECT stock FROM plants WHERE id = $1",
                    [availablePlant.id]
                );

                assert.equal(result.rows[0].stock, 10);
            });

        } finally {
            try {
                if (server) {
                    await new Promise(resolve => {
                        server.close(resolve);
                    });
                }

                if (fixturesVerified) {
                    await resetTestItems();

                    const result = await guardedPool.query(`
                        SELECT
                            (SELECT COUNT(*) FROM cart_items)::int
                                AS cart_count,
                            (SELECT COUNT(*) FROM favorites)::int
                                AS favorite_count
                    `);

                    assert.equal(result.rows[0].cart_count, 0);
                    assert.equal(result.rows[0].favorite_count, 0);

                    console.log("Test cart and favorite records cleaned.");
                }
            } finally {
                await pool.end();
            }
        }
    }
);
