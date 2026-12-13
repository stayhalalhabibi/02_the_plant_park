
"use strict";

const { test, before, after, beforeEach, afterEach } =
    require("node:test");

const assert = require("node:assert/strict");
const { randomUUID, randomBytes } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");

const express = require("express");
const jwt = require("jsonwebtoken");
const { Pool } = require("pg");

const {
    validateTestConfig,
    verifyTestDatabase
} = require("../utils/integrationDbSafety");

const {
    createOrder
} = require("../utils/orderLifecycle");

const {
    acquireCheckoutLock
} = require("../utils/checkoutIdempotency");

const {
    releaseReservation,
    assertReservationConsistency
} = require("../utils/inventoryReservation");

// ======================================================
// 1. DATABASE SAFETY
// ======================================================

if (
    process.env.NODE_ENV !== "test" ||
    process.env.RUN_REAL_INTEGRATION !== "yes"
) {
    throw new Error("Explicit test authorization required");
}

if (process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL must not be configured");
}

if (!process.env.INTEGRATION_DB_PASSWORD) {
    throw new Error("Local database password required");
}

const config = {
    host: "127.0.0.1",
    port: 5432,
    database: "plant_park_integration_test",
    user: "postgres",
    password: process.env.INTEGRATION_DB_PASSWORD,
    ssl: false,
    max: 6,
    connectionTimeoutMillis: 5000
};

validateTestConfig(config);

const pool = new Pool(config);

const prefix =
    "cartv2_" +
    randomUUID().replace(/-/g, "") +
    "_";

const BODY = {
    shipping_address: "Synthetic Cart V2 test address"
};

let guard;
let ready = false;
let server;
let baseUrl;

let customerA;
let customerB;

let monstera;
let snake;
let archived;

const customerIds = [];

// ======================================================
// 2. GUARDED CONNECTIONS
// ======================================================

const safePool = {

    async connect() {

        const client = await pool.connect();

        try {

            await verifyTestDatabase(client);

            await client.query(
                "SET statement_timeout = '15s'"
            );

            await client.query(
                "SET lock_timeout = '5s'"
            );

            return client;

        } catch (error) {

            client.release(true);
            throw error;
        }
    },

    async query(sql, params = []) {

        const client = await this.connect();

        try {

            return await client.query(sql, params);

        } finally {

            client.release();
        }
    }
};

async function transaction(operation) {

    const client = await safePool.connect();

    let discard = false;

    try {

        await client.query("BEGIN");

        const result = await operation(client);

        await client.query("COMMIT");

        return result;

    } catch (error) {

        discard = true;

        try {
            await client.query("ROLLBACK");
        } catch {
            // Destroy the connection.
        }

        throw error;

    } finally {

        client.release(discard);
    }
}

// ======================================================
// 3. ISOLATE DATABASE AND JWT CONFIGURATION
// ======================================================

const oldSecret = process.env.JWT_SECRET;

const testSecret =
    randomBytes(64).toString("hex");

process.env.JWT_SECRET = testSecret;

const dbPath = require.resolve("../config/db");

const routerPath = require.resolve(
    "../routes/cartRoutesV2"
);

const authPath = require.resolve(
    "../middleware/authMiddleware"
);

const previousCache = new Map(
    [dbPath, routerPath, authPath].map(
        path => [path, require.cache[path]]
    )
);

require.cache[dbPath] = {
    id: dbPath,
    filename: dbPath,
    loaded: true,
    exports: safePool
};

delete require.cache[routerPath];
delete require.cache[authPath];

const router = require(routerPath);

// ======================================================
// 4. HTTP REQUEST HELPERS
// ======================================================

function token(customer) {

    return jwt.sign(
        {
            id: customer.id,
            email: customer.email,
            type: "customer"
        },
        testSecret,
        {
            algorithm: "HS256",
            expiresIn: "10m"
        }
    );
}

async function request(
    customer,
    method,
    path = "",
    body
) {

    const headers = {
        Authorization: `Bearer ${token(customer)}`
    };

    const options = {
        method,
        headers,
        signal: AbortSignal.timeout(20000)
    };

    if (body !== undefined) {

        headers["Content-Type"] =
            "application/json";

        options.body = JSON.stringify(body);
    }

    const response = await fetch(
        baseUrl + path,
        options
    );

    return {
        status: response.status,
        body: await response.json()
    };
}

function add(customer, plant, quantity) {

    return request(
        customer,
        "POST",
        "",
        {
            plant_id: plant.id,
            quantity
        }
    );
}

function checkout(customer) {

    return createOrder(
        safePool,
        customer.id,
        prefix + randomUUID(),
        BODY
    );
}

async function cart(customer) {

    const result = await request(
        customer,
        "GET"
    );

    assert.equal(result.status, 200);

    return result.body;
}

async function inventory() {

    const result = await safePool.query(
        `
        SELECT
            stock,
            reserved_stock,
            stock - reserved_stock
                AS available_stock
        FROM public.plants
        WHERE id = $1
        `,
        [monstera.id]
    );

    assert.equal(result.rows.length, 1);

    return result.rows[0];
}

async function counts() {

    const result = await safePool.query(
        `
        SELECT
            (SELECT COUNT(*)::integer
             FROM public.orders) AS orders,

            (SELECT COUNT(*)::integer
             FROM public.order_items) AS items,

            (SELECT COUNT(*)::integer
             FROM public.cart_items) AS carts,

            (SELECT COUNT(*)::integer
             FROM public.favorites) AS favorites,

            (SELECT COALESCE(
                SUM(reserved_stock), 0
             )::integer
             FROM public.plants) AS reserved
        `
    );

    return result.rows[0];
}

async function checkConsistency() {

    const client = await safePool.connect();

    try {

        await assertReservationConsistency(client);

    } finally {

        client.release();
    }
}

async function reserveForA(quantity) {

    const added = await add(
        customerA,
        monstera,
        quantity
    );

    assert.equal(added.status, 201);

    return checkout(customerA);
}

// ======================================================
// 5. GUARDED CLEANUP
// ======================================================

async function cleanup() {

    if (!ready) return;

    await transaction(async client => {

        // All customers are synthetic.
        // Acquire locks in ascending customer ID order.

        for (const id of [...customerIds].sort(
            (a, b) => a - b
        )) {

            await acquireCheckoutLock(client, id);
        }

        const orders = await client.query(
            `
            SELECT id, reservation_status
            FROM public.orders
            WHERE user_id = ANY($1::integer[])
              AND LEFT(
                  idempotency_key,
                  LENGTH($2)
              ) = $2
            ORDER BY id
            FOR UPDATE
            `,
            [customerIds, prefix]
        );

        for (const order of orders.rows) {

            assert.equal(
                order.reservation_status,
                "active",
                "Unexpected test reservation state"
            );

            const items = await client.query(
                `
                SELECT plant_id, quantity
                FROM public.order_items
                WHERE order_id = $1
                ORDER BY plant_id
                `,
                [order.id]
            );

            assert.ok(items.rows.length > 0);

            await releaseReservation(
                client,
                items.rows
            );

            await client.query(
                `
                DELETE FROM public.order_items
                WHERE order_id = $1
                `,
                [order.id]
            );

            const deleted = await client.query(
                `
                DELETE FROM public.orders
                WHERE id = $1
                  AND user_id = ANY($2::integer[])
                  AND LEFT(
                      idempotency_key,
                      LENGTH($3)
                  ) = $3
                `,
                [order.id, customerIds, prefix]
            );

            assert.equal(deleted.rowCount, 1);
        }

        await client.query(
            `
            DELETE FROM public.cart_items
            WHERE user_id = ANY($1::integer[])
            `,
            [customerIds]
        );

        await assertReservationConsistency(client);
    });
}

async function assertClean() {

    assert.deepEqual(
        await counts(),
        {
            orders: 0,
            items: 0,
            carts: 0,
            favorites: 0,
            reserved: 0
        }
    );

    assert.deepEqual(
        await inventory(),
        {
            stock: 10,
            reserved_stock: 0,
            available_stock: 10
        }
    );

    await checkConsistency();
}

// ======================================================
// 6. BEFORE ALL TESTS
// ======================================================

before(async () => {

    guard = await safePool.connect();

    const lock = await guard.query(
        `
        SELECT pg_try_advisory_lock(
            20261206,
            104
        ) AS acquired
        `
    );

    assert.equal(
        lock.rows[0].acquired,
        true,
        "Another integration suite is running"
    );

    const users = await safePool.query(
        `
        SELECT id, email
        FROM public.users
        ORDER BY email
        `
    );

    assert.deepEqual(
        users.rows.map(user => user.email),
        [
            "customer-a@example.test",
            "customer-b@example.test"
        ]
    );

    [customerA, customerB] = users.rows;

    customerIds.push(
        customerA.id,
        customerB.id
    );

    const plants = await safePool.query(
        `
        SELECT
            id, name, price, stock,
            reserved_stock, is_active
        FROM public.plants
        ORDER BY id
        `
    );

    assert.equal(plants.rows.length, 3);

    monstera = plants.rows.find(
        p => p.name === "Test Monstera"
    );

    snake = plants.rows.find(
        p => p.name === "Test Snake Plant"
    );

    archived = plants.rows.find(
        p => p.name === "Test Archived Plant"
    );

    assert.ok(monstera && snake && archived);

    assert.equal(monstera.price, "499.00");
    assert.equal(monstera.stock, 10);
    assert.equal(monstera.is_active, true);

    assert.equal(snake.stock, 0);
    assert.equal(snake.is_active, true);

    assert.equal(archived.stock, 5);
    assert.equal(archived.is_active, false);

    await assertClean();

    const app = express();

    app.use(express.json());
    app.use("/api/cart", router);

    await new Promise((resolve, reject) => {

        server = app.listen(
            0,
            "127.0.0.1",
            resolve
        );

        server.once("error", reject);
    });

    baseUrl =
        `http://127.0.0.1:${server.address().port}/api/cart`;

    ready = true;
});

beforeEach(async () => {

    assert.equal(ready, true);

    await assertClean();
});

afterEach(async () => {

    await cleanup();

    if (ready) {
        await assertClean();
    }
});

// ======================================================
// 7. REAL CART OPERATIONS
// ======================================================



async function runConcurrent(operations) {

    const settled = await Promise.allSettled(
        operations.map(operation =>
            Promise.resolve().then(operation)
        )
    );

    for (const result of settled) {

        if (result.status === "rejected") {
            throw result.reason;
        }
    }

    return settled.map(result => result.value);
}

function assertStatuses(responses, expected) {

    const actual = {};

    for (const response of responses) {

        actual[response.status] =
            (actual[response.status] || 0) + 1;
    }

    assert.deepEqual(actual, expected);

    console.log(
        "HTTP status distribution:",
        JSON.stringify(actual)
    );
}

async function assertInventoryUnchanged() {

    const state = await inventory();

    assert.equal(state.stock, 10);
    assert.equal(state.reserved_stock, 0);

    await checkConsistency();
}

async function assertQuantity(customer, quantity) {

    const items = await cart(customer);

    assert.equal(items.length, 1);
    assert.equal(items[0].quantity, quantity);
}

async function createCartItem(customer, quantity) {

    const result = await add(
        customer,
        monstera,
        quantity
    );

    assert.equal(result.status, 201);

    return result.body.cartItem;
}

async function assertCartEmpty(customer) {

    assert.equal(
        (await cart(customer)).length,
        0
    );
}

// ==========================================
// 1. CONCURRENT ADDITIONS
// ==========================================

test("C01: ten simultaneous additions", async () => {

    const results = await runConcurrent(
        Array.from(
            { length: 10 },
            () => () => add(customerA, monstera, 1)
        )
    );

    assertStatuses(results, { 201: 10 });

    await assertQuantity(customerA, 10);
    await assertCartEmpty(customerB);
    await assertInventoryUnchanged();
});

test("C02: twenty additions against stock ten", async () => {

    const results = await runConcurrent(
        Array.from(
            { length: 20 },
            () => () => add(customerA, monstera, 1)
        )
    );

    assertStatuses(results, {
        201: 10,
        409: 10
    });

    await assertQuantity(customerA, 10);
    await assertInventoryUnchanged();
});

test("C03: fifty additions against stock ten", async () => {

    const results = await runConcurrent(
        Array.from(
            { length: 50 },
            () => () => add(customerA, monstera, 1)
        )
    );

    assertStatuses(results, {
        201: 10,
        409: 40
    });

    await assertQuantity(customerA, 10);
    await assertInventoryUnchanged();
});

test("C04: concurrent increments of existing cart", async () => {

    await createCartItem(customerA, 5);

    const results = await runConcurrent(
        Array.from(
            { length: 10 },
            () => () => add(customerA, monstera, 1)
        )
    );

    assertStatuses(results, {
        201: 5,
        409: 5
    });

    await assertQuantity(customerA, 10);
    await assertInventoryUnchanged();
});

// ==========================================
// 2. CUSTOMER ISOLATION
// ==========================================

test("C05: independent concurrent customer carts", async () => {

    const operations = [];

    for (let index = 0; index < 10; index++) {

        operations.push(
            () => add(customerA, monstera, 1)
        );

        operations.push(
            () => add(customerB, monstera, 1)
        );
    }

    const results = await runConcurrent(operations);

    assertStatuses(results, { 201: 20 });

    await assertQuantity(customerA, 10);
    await assertQuantity(customerB, 10);
    await assertInventoryUnchanged();
});

test("C06: both customers exceed individual limits", async () => {

    const operations = [];

    for (let index = 0; index < 20; index++) {

        operations.push(
            () => add(customerA, monstera, 1)
        );

        operations.push(
            () => add(customerB, monstera, 1)
        );
    }

    const results = await runConcurrent(operations);

    assertStatuses(results, {
        201: 20,
        409: 20
    });

    await assertQuantity(customerA, 10);
    await assertQuantity(customerB, 10);
    await assertInventoryUnchanged();
});

// ==========================================
// 3. CONCURRENT QUANTITY REPLACEMENT
// ==========================================

test("C07: ten simultaneous quantity replacements", async () => {

    const item = await createCartItem(customerA, 1);

    const quantities = [
        1, 2, 3, 4, 5,
        6, 7, 8, 9, 10
    ];

    const results = await runConcurrent(
        quantities.map(quantity => () =>
            request(
                customerA,
                "PUT",
                `/${item.id}`,
                { quantity }
            )
        )
    );

    assertStatuses(results, { 200: 10 });

    for (let index = 0; index < results.length; index++) {

        assert.equal(
            results[index].body.cartItem.quantity,
            quantities[index]
        );
    }

    const items = await cart(customerA);

    assert.equal(items.length, 1);
    assert.ok(quantities.includes(items[0].quantity));

    await assertInventoryUnchanged();
});

test("C08: valid and excessive concurrent updates", async () => {

    const item = await createCartItem(customerA, 2);

    const quantities = [
        3, 4, 5, 6, 7,
        11, 12, 13, 14, 15
    ];

    const results = await runConcurrent(
        quantities.map(quantity => () =>
            request(
                customerA,
                "PUT",
                `/${item.id}`,
                { quantity }
            )
        )
    );

    assertStatuses(results, {
        200: 5,
        409: 5
    });

    const items = await cart(customerA);

    assert.equal(items.length, 1);

    assert.ok(
        [3, 4, 5, 6, 7].includes(
            items[0].quantity
        )
    );

    await assertInventoryUnchanged();
});

// ==========================================
// 4. CONCURRENT DELETION
// ==========================================

test("C09: ten simultaneous deletions of same item", async () => {

    const item = await createCartItem(customerA, 3);

    const results = await runConcurrent(
        Array.from(
            { length: 10 },
            () => () => request(
                customerA,
                "DELETE",
                `/${item.id}`
            )
        )
    );

    assertStatuses(results, {
        200: 1,
        404: 9
    });

    await assertCartEmpty(customerA);
    await assertInventoryUnchanged();
});

test("C10: concurrent owned and foreign deletion", async () => {

    const item = await createCartItem(customerA, 3);

    await createCartItem(customerB, 4);

    const operations = [
        () => request(
            customerA,
            "DELETE",
            `/${item.id}`
        )
    ];

    for (let index = 0; index < 10; index++) {

        operations.push(
            () => request(
                customerB,
                "DELETE",
                `/${item.id}`
            )
        );
    }

    const results = await runConcurrent(operations);

    assert.equal(results[0].status, 200);

    assertStatuses(results, {
        200: 1,
        404: 10
    });

    await assertCartEmpty(customerA);
    await assertQuantity(customerB, 4);
    await assertInventoryUnchanged();
});

// ==========================================
// 5. MIXED MUTATIONS
// ==========================================

test("C11: concurrent addition and replacement", async () => {

    const item = await createCartItem(customerA, 2);

    const results = await runConcurrent([
        () => add(customerA, monstera, 1),
        () => request(
            customerA,
            "PUT",
            `/${item.id}`,
            { quantity: 5 }
        )
    ]);

    assert.equal(results[0].status, 201);
    assert.equal(results[1].status, 200);

    const items = await cart(customerA);

    assert.equal(items.length, 1);

    // Add then replace = 5.
    // Replace then add = 6.

    assert.ok(
        [5, 6].includes(items[0].quantity)
    );

    await assertInventoryUnchanged();
});

test("C12: concurrent addition and deletion", async () => {

    const item = await createCartItem(customerA, 2);

    const results = await runConcurrent([
        () => add(customerA, monstera, 1),
        () => request(
            customerA,
            "DELETE",
            `/${item.id}`
        )
    ]);

    assert.equal(results[0].status, 201);
    assert.equal(results[1].status, 200);

    const items = await cart(customerA);

    // Add then delete = empty.
    // Delete then add = new row with quantity 1.

    assert.ok(
        items.length === 0 ||
        (
            items.length === 1 &&
            items[0].quantity === 1
        )
    );

    await assertInventoryUnchanged();
});

// ==========================================
// 6. UNAVAILABLE INVENTORY
// ==========================================

test("C13: concurrent archived plant requests", async () => {

    const results = await runConcurrent(
        Array.from(
            { length: 20 },
            () => () => add(customerA, archived, 1)
        )
    );

    assertStatuses(results, { 409: 20 });

    await assertCartEmpty(customerA);
    await assertInventoryUnchanged();
});

test("C14: concurrent out-of-stock requests", async () => {

    const results = await runConcurrent(
        Array.from(
            { length: 20 },
            () => () => add(customerA, snake, 1)
        )
    );

    assertStatuses(results, { 409: 20 });

    await assertCartEmpty(customerA);
    await assertInventoryUnchanged();
});

// ==========================================
// 7. REPEATED CONCURRENCY BATCHES
// ==========================================

test("C15: repeated concurrent cart lifecycle", async () => {

    for (let round = 1; round <= 5; round++) {

        const added = await runConcurrent(
            Array.from(
                { length: 10 },
                () => () => add(customerA, monstera, 1)
            )
        );

        assertStatuses(added, { 201: 10 });

        await assertQuantity(customerA, 10);

        const items = await cart(customerA);

        const deleted = await runConcurrent(
            Array.from(
                { length: 10 },
                () => () => request(
                    customerA,
                    "DELETE",
                    `/${items[0].id}`
                )
            )
        );

        assertStatuses(deleted, {
            200: 1,
            404: 9
        });

        await assertCartEmpty(customerA);
        await assertInventoryUnchanged();

        console.log(
            `PASS: concurrency lifecycle round ${round}`
        );
    }
});

after(async () => {

    try {

        if (server) {

            await new Promise((resolve, reject) => {

                server.close(error => {

                    if (error) reject(error);
                    else resolve();
                });
            });
        }

        if (ready) {

            await cleanup();

            await assertClean();

            console.log(
                "PASS: Cart V2 integration fixtures restored."
            );
        }

    } finally {

        if (guard) {
            guard.release(true);
        }

        try {

            await pool.end();

        } finally {

            for (const [path, cached] of previousCache) {

                if (cached) {
                    require.cache[path] = cached;
                } else {
                    delete require.cache[path];
                }
            }

            if (oldSecret === undefined) {

                delete process.env.JWT_SECRET;

            } else {

                process.env.JWT_SECRET = oldSecret;
            }
        }
    }
});
