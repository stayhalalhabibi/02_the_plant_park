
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

const orderRouterPath = require.resolve(
    "../routes/orderRoutesV2"
);

previousCache.set(
    orderRouterPath,
    require.cache[orderRouterPath]
);

delete require.cache[orderRouterPath];

const orderRouter = require(orderRouterPath);

const {
    createCandidateApp
} = require("./helpers/createCandidateApp");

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

    const app = createCandidateApp({
        routers: {
            cart: router,
            orders: orderRouter
        }
    });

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



async function checkoutHttp(
    customer,
    key = prefix + randomUUID(),
    body = BODY
) {
    const orderUrl = baseUrl.replace(
        /\/api\/cart$/,
        "/api/orders"
    );

    assert.notEqual(orderUrl, baseUrl);

    const response = await fetch(orderUrl, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${token(customer)}`,
            "Content-Type": "application/json",
            "Idempotency-Key": key
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(20000)
    });

    return {
        status: response.status,
        body: await response.json()
    };
}

async function persistedOrders() {
    const result = await safePool.query(`
        SELECT
            o.id,
            o.user_id,
            o.status,
            o.payment_status,
            o.reservation_status,
            o.inventory_deducted,
            o.total_amount,
            oi.plant_id,
            oi.quantity
        FROM public.orders o
        JOIN public.order_items oi
            ON oi.order_id = o.id
        ORDER BY o.id, oi.plant_id
    `);

    return result.rows;
}

async function assertReserved(quantity) {
    assert.deepEqual(await inventory(), {
        stock: 10,
        reserved_stock: quantity,
        available_stock: 10 - quantity
    });

    await checkConsistency();
}

async function assertSingleOrder(customer, quantity) {
    const rows = await persistedOrders();

    assert.equal(rows.length, 1);

    const order = rows[0];

    assert.equal(order.user_id, customer.id);
    assert.equal(order.plant_id, monstera.id);
    assert.equal(order.quantity, quantity);
    assert.equal(order.status, "pending");
    assert.equal(order.payment_status, "pending");
    assert.equal(order.reservation_status, "active");
    assert.equal(order.inventory_deducted, false);

    const pricing = require("../utils/pricing")
        .calculatePricing([{
            price: monstera.price,
            quantity
        }]);

    assert.equal(
        order.total_amount,
        pricing.total_amount
    );

    await assertReserved(quantity);

    return order;
}

// ==========================================
// 1. BASIC COMBINED HTTP CHECKOUT
// ==========================================

test("X01: cart and checkout HTTP integration", async () => {

    await createCartItem(customerA, 3);

    const response = await checkoutHttp(customerA);

    assert.equal(response.status, 201);
    assert.equal(response.body.replayed, false);

    const order = await assertSingleOrder(
        customerA, 3
    );

    assert.equal(response.body.order.id, order.id);
    assert.equal(response.body.items.length, 1);
    assert.equal(response.body.items[0].quantity, 3);

    await assertQuantity(customerA, 3);
});

// ==========================================
// 2. SAME CUSTOMER CONCURRENCY
// ==========================================

test("X02: simultaneous addition and checkout", async () => {

    await createCartItem(customerA, 2);

    const [added, checked] = await runConcurrent([
        () => add(customerA, monstera, 1),
        () => checkoutHttp(customerA)
    ]);

    assert.equal(added.status, 201);
    assert.equal(checked.status, 201);

    const quantity = checked.body.items[0].quantity;

    assert.ok([2, 3].includes(quantity));

    await assertSingleOrder(customerA, quantity);
    await assertQuantity(customerA, 3);
});

test("X03: simultaneous quantity update and checkout", async () => {

    const item = await createCartItem(customerA, 2);

    const [updated, checked] = await runConcurrent([
        () => request(
            customerA,
            "PUT",
            `/${item.id}`,
            { quantity: 4 }
        ),
        () => checkoutHttp(customerA)
    ]);

    assert.equal(updated.status, 200);
    assert.equal(checked.status, 201);

    const quantity = checked.body.items[0].quantity;

    assert.ok([2, 4].includes(quantity));

    await assertSingleOrder(customerA, quantity);
    await assertQuantity(customerA, 4);
});

test("X04: simultaneous deletion and checkout", async () => {

    const item = await createCartItem(customerA, 3);

    const [deleted, checked] = await runConcurrent([
        () => request(
            customerA,
            "DELETE",
            `/${item.id}`
        ),
        () => checkoutHttp(customerA)
    ]);

    assert.equal(deleted.status, 200);
    await assertCartEmpty(customerA);

    if (checked.status === 201) {

        await assertSingleOrder(customerA, 3);

    } else {

        assert.equal(checked.status, 400);
        assert.equal(checked.body.code, "EMPTY_CART");

        assert.equal(
            (await persistedOrders()).length,
            0
        );

        await assertReserved(0);
    }
});

// ==========================================
// 3. IDEMPOTENCY AND DUPLICATE PROTECTION
// ==========================================

test("X05: ten simultaneous identical checkout requests", async () => {

    await createCartItem(customerA, 3);

    const key = prefix + randomUUID();

    const responses = await runConcurrent(
        Array.from(
            { length: 10 },
            () => () => checkoutHttp(customerA, key)
        )
    );

    assertStatuses(responses, {
        201: 1,
        200: 9
    });

    const ids = new Set(
        responses.map(r => r.body.order.id)
    );

    assert.equal(ids.size, 1);

    await assertSingleOrder(customerA, 3);
});

test("X06: fifty simultaneous identical checkout requests", async () => {

    await createCartItem(customerA, 2);

    const key = prefix + randomUUID();

    const responses = await runConcurrent(
        Array.from(
            { length: 50 },
            () => () => checkoutHttp(customerA, key)
        )
    );

    assertStatuses(responses, {
        201: 1,
        200: 49
    });

    assert.equal(
        new Set(
            responses.map(r => r.body.order.id)
        ).size,
        1
    );

    await assertSingleOrder(customerA, 2);
});

test("X07: ten different checkout keys for one customer", async () => {

    await createCartItem(customerA, 2);

    const responses = await runConcurrent(
        Array.from(
            { length: 10 },
            () => () => checkoutHttp(customerA)
        )
    );

    assertStatuses(responses, {
        201: 1,
        409: 9
    });

    for (const response of responses) {
        if (response.status === 409) {
            assert.equal(
                response.body.code,
                "PENDING_CHECKOUT_EXISTS"
            );
        }
    }

    await assertSingleOrder(customerA, 2);
});

test("X08: identical key with conflicting addresses", async () => {

    await createCartItem(customerA, 2);

    const key = prefix + randomUUID();

    const responses = await runConcurrent([
        () => checkoutHttp(customerA, key, {
            shipping_address: "Synthetic Address A"
        }),
        () => checkoutHttp(customerA, key, {
            shipping_address: "Synthetic Address B"
        })
    ]);

    assertStatuses(responses, {
        201: 1,
        409: 1
    });

    const rejected = responses.find(
        r => r.status === 409
    );

    assert.equal(
        rejected.body.code,
        "IDEMPOTENCY_CONFLICT"
    );

    await assertSingleOrder(customerA, 2);
});

// ==========================================
// 4. CROSS-CUSTOMER INVENTORY COMPETITION
// ==========================================

test("X09: two customers compete for seven units each", async () => {

    await createCartItem(customerA, 7);
    await createCartItem(customerB, 7);

    const responses = await runConcurrent([
        () => checkoutHttp(customerA),
        () => checkoutHttp(customerB)
    ]);

    assertStatuses(responses, {
        201: 1,
        409: 1
    });

    const winner = responses[0].status === 201
        ? customerA
        : customerB;

    const rejected = responses.find(
        r => r.status === 409
    );

    assert.equal(
        rejected.body.code,
        "INSUFFICIENT_STOCK"
    );

    await assertSingleOrder(winner, 7);

    await assertQuantity(customerA, 7);
    await assertQuantity(customerB, 7);
});

test("X10: two customers reserve exactly all ten units", async () => {

    await createCartItem(customerA, 6);
    await createCartItem(customerB, 4);

    const responses = await runConcurrent([
        () => checkoutHttp(customerA),
        () => checkoutHttp(customerB)
    ]);

    assertStatuses(responses, { 201: 2 });

    const rows = await persistedOrders();

    assert.equal(rows.length, 2);

    assert.equal(
        rows.find(r => r.user_id === customerA.id)
            .quantity,
        6
    );

    assert.equal(
        rows.find(r => r.user_id === customerB.id)
            .quantity,
        4
    );

    await assertReserved(10);
});

test("X11: two customers compete for all ten units", async () => {

    await createCartItem(customerA, 10);
    await createCartItem(customerB, 10);

    const responses = await runConcurrent([
        () => checkoutHttp(customerA),
        () => checkoutHttp(customerB)
    ]);

    assertStatuses(responses, {
        201: 1,
        409: 1
    });

    const winner = responses[0].status === 201
        ? customerA
        : customerB;

    await assertSingleOrder(winner, 10);
});

test("X12: same idempotency key belongs to separate customers", async () => {

    await createCartItem(customerA, 2);
    await createCartItem(customerB, 3);

    const key = prefix + randomUUID();

    const responses = await runConcurrent([
        () => checkoutHttp(customerA, key),
        () => checkoutHttp(customerB, key)
    ]);

    assertStatuses(responses, { 201: 2 });

    assert.notEqual(
        responses[0].body.order.id,
        responses[1].body.order.id
    );

    const rows = await persistedOrders();

    assert.equal(rows.length, 2);

    assert.equal(
        rows.find(r => r.user_id === customerA.id)
            .quantity,
        2
    );

    assert.equal(
        rows.find(r => r.user_id === customerB.id)
            .quantity,
        3
    );

    await assertReserved(5);
});

// ==========================================
// 5. RESERVATION-AWARE CART SAFETY
// ==========================================

test("X13: cart addition cannot exceed remaining stock", async () => {

    await createCartItem(customerA, 8);

    const checked = await checkoutHttp(customerA);

    assert.equal(checked.status, 201);

    const responses = await runConcurrent(
        Array.from(
            { length: 10 },
            () => () => add(customerB, monstera, 1)
        )
    );

    assertStatuses(responses, {
        201: 2,
        409: 8
    });

    await assertQuantity(customerB, 2);
    await assertSingleOrder(customerA, 8);
});

test("X14: replay preserves original order after cart mutation", async () => {

    await createCartItem(customerA, 2);

    const key = prefix + randomUUID();

    const original = await checkoutHttp(
        customerA, key
    );

    assert.equal(original.status, 201);

    const added = await add(
        customerA, monstera, 1
    );

    assert.equal(added.status, 201);

    const replay = await checkoutHttp(
        customerA, key
    );

    assert.equal(replay.status, 200);
    assert.equal(replay.body.replayed, true);

    assert.equal(
        replay.body.order.id,
        original.body.order.id
    );

    assert.deepEqual(
        replay.body.items,
        original.body.items
    );

    await assertQuantity(customerA, 3);
    await assertSingleOrder(customerA, 2);
});

test("X15: foreign cart deletion cannot alter checkout", async () => {

    const item = await createCartItem(customerA, 4);

    const [foreignDelete, checked] =
        await runConcurrent([
            () => request(
                customerB,
                "DELETE",
                `/${item.id}`
            ),
            () => checkoutHttp(customerA)
        ]);

    assert.equal(foreignDelete.status, 404);
    assert.equal(checked.status, 201);

    await assertQuantity(customerA, 4);
    await assertCartEmpty(customerB);
    await assertSingleOrder(customerA, 4);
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
