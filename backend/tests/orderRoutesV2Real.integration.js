
"use strict";

const {
    test,
    before,
    after,
    beforeEach,
    afterEach
} = require("node:test");

const assert = require("node:assert/strict");
const { randomUUID, randomBytes } = require("node:crypto");

const express = require("express");
const jwt = require("jsonwebtoken");
const { Pool } = require("pg");

const {
    validateTestConfig,
    verifyTestDatabase
} = require("../utils/integrationDbSafety");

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
    "orderv2_" +
    randomUUID().replace(/-/g, "") +
    "_";

const ADDRESS =
    "Synthetic Order V2 integration address";

const SECRET =
    randomBytes(64).toString("hex");

let guard;
let server;
let baseUrl;
let ready = false;

let customerA;
let customerB;

let monstera;
let snake;
let archived;

const customerIds = [];
const cartIds = new Set();

// ======================================================
// 2. GUARDED DATABASE CONNECTIONS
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
            // Discard unsafe connection.
        }

        throw error;

    } finally {

        client.release(discard);
    }
}

// ======================================================
// 3. ISOLATE DATABASE MODULE
// ======================================================

const oldSecret = process.env.JWT_SECRET;

const dbPath = require.resolve("../config/db");

const routerPath =
    require.resolve("../routes/orderRoutesV2");

const authPath =
    require.resolve("../middleware/authMiddleware");

const savedModules = new Map(
    [dbPath, routerPath, authPath].map(
        path => [path, require.cache[path]]
    )
);

process.env.JWT_SECRET = SECRET;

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
// 4. HTTP HELPERS
// ======================================================

function createToken(customer) {

    return jwt.sign(
        {
            id: customer.id,
            email: customer.email,
            type: "customer"
        },
        SECRET,
        {
            algorithm: "HS256",
            expiresIn: "10m"
        }
    );
}

function newKey() {

    return prefix + randomUUID();
}

async function request(
    customer,
    method,
    path = "",
    body,
    key
) {

    const headers = {
        Authorization:
            `Bearer ${createToken(customer)}`
    };

    if (key !== undefined) {

        headers["Idempotency-Key"] = key;
    }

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
        headers: response.headers,
        body: await response.json()
    };
}

function checkout(
    customer,
    key = newKey(),
    address = ADDRESS
) {

    return request(
        customer,
        "POST",
        "",
        {
            shipping_address: address
        },
        key
    );
}

function history(customer, query = "") {

    return request(
        customer,
        "GET",
        query
    );
}

function details(customer, orderId) {

    return request(
        customer,
        "GET",
        `/${orderId}`
    );
}

// ======================================================
// 5. SYNTHETIC CART FIXTURES
// ======================================================

async function seedCart(
    customer,
    plant,
    quantity
) {

    assert.ok(
        customerIds.includes(customer.id)
    );

    assert.ok(
        [monstera.id, snake.id, archived.id]
            .includes(plant.id)
    );

    assert.ok(
        Number.isInteger(quantity) &&
        quantity > 0
    );

    const result = await transaction(
        async client => {

            await acquireCheckoutLock(
                client,
                customer.id
            );

            return client.query(
                `
                INSERT INTO public.cart_items
                    (user_id, plant_id, quantity)
                VALUES ($1, $2, $3)
                RETURNING id
                `,
                [
                    customer.id,
                    plant.id,
                    quantity
                ]
            );
        }
    );

    assert.equal(result.rows.length, 1);

    cartIds.add(result.rows[0].id);

    return result.rows[0].id;
}

async function createReservedOrder(
    customer = customerA,
    quantity = 4,
    key = newKey()
) {

    await seedCart(
        customer,
        monstera,
        quantity
    );

    const result = await checkout(
        customer,
        key
    );

    assert.equal(result.status, 201);
    assert.equal(result.body.replayed, false);

    return result;
}

// ======================================================
// 6. DATABASE INSPECTION
// ======================================================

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

async function storedOrder(orderId) {

    const result = await safePool.query(
        `
        SELECT *
        FROM public.orders
        WHERE id = $1
          AND LEFT(
              idempotency_key,
              LENGTH($2)
          ) = $2
        `,
        [orderId, prefix]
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

        await assertReservationConsistency(
            client
        );

    } finally {

        client.release();
    }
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
// 7. GUARDED CLEANUP
// ======================================================

async function cleanup() {

    if (!ready) return;

    await transaction(async client => {

        for (
            const id of [...customerIds]
                .sort((a, b) => a - b)
        ) {

            await acquireCheckoutLock(
                client,
                id
            );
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
                "Unexpected reservation state"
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
                [
                    order.id,
                    customerIds,
                    prefix
                ]
            );

            assert.equal(deleted.rowCount, 1);
        }

        if (cartIds.size > 0) {

            await client.query(
                `
                DELETE FROM public.cart_items
                WHERE id = ANY($1::integer[])
                  AND user_id = ANY($2::integer[])
                `,
                [
                    [...cartIds],
                    customerIds
                ]
            );
        }

        await assertReservationConsistency(
            client
        );
    });

    cartIds.clear();
}

// ======================================================
// 8. TEST SERVER SETUP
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
            id,
            name,
            price,
            stock,
            reserved_stock,
            is_active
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

    assert.ok(
        monstera && snake && archived
    );

    assert.equal(monstera.price, "499.00");
    assert.equal(monstera.stock, 10);
    assert.equal(monstera.is_active, true);

    assert.equal(snake.price, "299.00");
    assert.equal(snake.stock, 0);
    assert.equal(snake.is_active, true);

    assert.equal(archived.price, "399.00");
    assert.equal(archived.stock, 5);
    assert.equal(archived.is_active, false);

    assert.ok(
        plants.rows.every(
            plant => plant.reserved_stock === 0
        )
    );

    await assertClean();

    const app = express();

    app.use(express.json({
        limit: "100kb"
    }));

    app.use("/api/orders", router);

    await new Promise((resolve, reject) => {

        server = app.listen(
            0,
            "127.0.0.1",
            resolve
        );

        server.once("error", reject);
    });

    baseUrl =
        `http://127.0.0.1:${server.address().port}/api/orders`;

    ready = true;
});

beforeEach(async () => {

    assert.equal(ready, true);

    await assertClean();
});

afterEach(async () => {

    if (ready) {

        await cleanup();

        await assertClean();
    }
});

// ======================================================
// 9. CHECKOUT CREATION
// ======================================================

test("OR01: creates reserved checkout", async () => {

    const result =
        await createReservedOrder();

    assert.equal(
        result.body.order.status,
        "pending"
    );

    assert.equal(
        result.body.order.payment_status,
        "pending"
    );

    assert.equal(
        result.body.order.reservation_status,
        "active"
    );

    assert.equal(
        result.body.order.inventory_deducted,
        false
    );

    assert.equal(
        result.headers.get("cache-control"),
        "no-store"
    );

    assert.ok(
        Date.parse(
            result.body.order.reservation_expires_at
        ) >
        Date.parse(
            result.body.order.reserved_at
        )
    );
});

test("OR02: verifies trusted server pricing", async () => {

    const result =
        await createReservedOrder();

    const order = result.body.order;

    assert.equal(
        order.subtotal_amount,
        "1996.00"
    );

    assert.equal(
        order.bundle_discount,
        "797.00"
    );

    assert.equal(
        order.percentage_discount,
        "0.00"
    );

    assert.equal(
        order.shipping_fee,
        "0.00"
    );

    assert.equal(
        order.total_amount,
        "1199.00"
    );

    const stored =
        await storedOrder(order.id);

    assert.equal(
        stored.total_amount,
        "1199.00"
    );
});

test("OR03: persists correct order items", async () => {

    const result =
        await createReservedOrder();

    const orderId =
        result.body.order.id;

    const stored = await safePool.query(
        `
        SELECT plant_id, quantity, price
        FROM public.order_items
        WHERE order_id = $1
        `,
        [orderId]
    );

    assert.deepEqual(
        stored.rows,
        [{
            plant_id: monstera.id,
            quantity: 4,
            price: "499.00"
        }]
    );

    assert.equal(
        result.body.items.length,
        1
    );

    assert.equal(
        result.body.items[0].quantity,
        4
    );
});

test("OR04: reserves stock without deducting physical inventory", async () => {

    await createReservedOrder();

    assert.deepEqual(
        await inventory(),
        {
            stock: 10,
            reserved_stock: 4,
            available_stock: 6
        }
    );

    const state = await counts();

    assert.equal(state.orders, 1);
    assert.equal(state.items, 1);
    assert.equal(state.carts, 1);

    await checkConsistency();
});

// ======================================================
// 10. IDEMPOTENCY
// ======================================================

test("OR05: replays identical checkout", async () => {

    const key = newKey();

    const first =
        await createReservedOrder(
            customerA,
            4,
            key
        );

    const second =
        await checkout(customerA, key);

    assert.equal(second.status, 200);
    assert.equal(second.body.replayed, true);

    assert.equal(
        first.body.order.id,
        second.body.order.id
    );

    assert.equal(
        (await counts()).orders,
        1
    );

    assert.equal(
        (await inventory()).reserved_stock,
        4
    );
});

test("OR06: rejects conflicting checkout key", async () => {

    const key = newKey();

    await createReservedOrder(
        customerA,
        4,
        key
    );

    const result = await checkout(
        customerA,
        key,
        "Different synthetic address"
    );

    assert.equal(result.status, 409);

    assert.equal(
        result.body.code,
        "IDEMPOTENCY_CONFLICT"
    );

    assert.equal(
        (await counts()).orders,
        1
    );
});

test("OR07: blocks second unresolved checkout", async () => {

    await createReservedOrder();

    const result =
        await checkout(customerA);

    assert.equal(result.status, 409);

    assert.equal(
        result.body.code,
        "PENDING_CHECKOUT_EXISTS"
    );

    assert.equal(
        (await inventory()).reserved_stock,
        4
    );
});

// ======================================================
// 11. HISTORY AND OWNERSHIP
// ======================================================

test("OR08: retrieves customer order history", async () => {

    const created =
        await createReservedOrder();

    const result =
        await history(customerA);

    assert.equal(result.status, 200);
    assert.ok(Array.isArray(result.body));

    assert.equal(result.body.length, 1);

    assert.equal(
        result.body[0].id,
        created.body.order.id
    );

    for (const field of [
        "user_id",
        "idempotency_key",
        "checkout_fingerprint",
        "razorpay_signature"
    ]) {

        assert.equal(
            Object.hasOwn(
                result.body[0],
                field
            ),
            false
        );
    }
});

test("OR09: retrieves owned order details", async () => {

    const created =
        await createReservedOrder();

    const result = await details(
        customerA,
        created.body.order.id
    );

    assert.equal(result.status, 200);

    assert.deepEqual(
        result.body.order,
        created.body.order
    );

    assert.deepEqual(
        result.body.items,
        created.body.items
    );
});

test("OR10: rejects foreign order access", async () => {

    const created =
        await createReservedOrder();

    const result = await details(
        customerB,
        created.body.order.id
    );

    assert.equal(result.status, 404);

    assert.equal(
        result.body.code,
        "ORDER_NOT_FOUND"
    );

    assert.equal(
        Object.hasOwn(result.body, "items"),
        false
    );
});

test("OR11: isolates customer order histories", async () => {

    const first =
        await createReservedOrder(
            customerA,
            3
        );

    const second =
        await createReservedOrder(
            customerB,
            3
        );

    const a = await history(customerA);
    const b = await history(customerB);

    assert.equal(a.status, 200);
    assert.equal(b.status, 200);

    assert.deepEqual(
        a.body.map(order => order.id),
        [first.body.order.id]
    );

    assert.deepEqual(
        b.body.map(order => order.id),
        [second.body.order.id]
    );
});

test("OR12: applies real database pagination", async () => {

    await createReservedOrder();

    const first = await history(
        customerA,
        "?page=1&limit=1"
    );

    assert.equal(first.status, 200);
    assert.equal(first.body.length, 1);

    assert.equal(
        first.headers.get("x-page"),
        "1"
    );

    assert.equal(
        first.headers.get("x-limit"),
        "1"
    );

    assert.equal(
        first.headers.get("x-has-more"),
        "false"
    );

    const second = await history(
        customerA,
        "?page=2&limit=1"
    );

    assert.equal(second.status, 200);
    assert.deepEqual(second.body, []);
});

// ======================================================
// 12. INVENTORY VALIDATION
// ======================================================

test("OR13: rejects empty cart", async () => {

    const result =
        await checkout(customerA);

    assert.equal(result.status, 400);

    assert.equal(
        result.body.code,
        "EMPTY_CART"
    );

    assert.equal(
        (await counts()).orders,
        0
    );
});

test("OR14: rejects archived plant", async () => {

    await seedCart(
        customerA,
        archived,
        1
    );

    const result =
        await checkout(customerA);

    assert.equal(result.status, 409);

    assert.equal(
        result.body.code,
        "PLANT_UNAVAILABLE"
    );

    assert.equal(
        (await counts()).orders,
        0
    );
});

test("OR15: rejects insufficient inventory", async () => {

    await seedCart(
        customerA,
        monstera,
        11
    );

    const result =
        await checkout(customerA);

    assert.equal(result.status, 409);

    assert.equal(
        result.body.code,
        "INSUFFICIENT_STOCK"
    );

    assert.deepEqual(
        await inventory(),
        {
            stock: 10,
            reserved_stock: 0,
            available_stock: 10
        }
    );

    assert.equal(
        (await counts()).orders,
        0
    );
});

// ======================================================
// 13. CONCURRENT HTTP CHECKOUT
// ======================================================

test("OR16: concurrent identical checkout requests", async () => {

    await seedCart(
        customerA,
        monstera,
        4
    );

    const key = newKey();

    const settled = await Promise.allSettled([
        checkout(customerA, key),
        checkout(customerA, key)
    ]);

    assert.ok(
        settled.every(
            result =>
                result.status === "fulfilled"
        )
    );

    const results =
        settled.map(result => result.value);

    assert.deepEqual(
        results.map(result => result.status)
            .sort((a, b) => a - b),
        [200, 201]
    );

    assert.equal(
        results[0].body.order.id,
        results[1].body.order.id
    );

    assert.equal(
        (await counts()).orders,
        1
    );

    assert.equal(
        (await inventory()).reserved_stock,
        4
    );
});

test("OR17: concurrent conflicting checkout requests", async () => {

    await seedCart(
        customerA,
        monstera,
        4
    );

    const key = newKey();

    const settled = await Promise.allSettled([
        checkout(
            customerA,
            key,
            "Synthetic address A"
        ),
        checkout(
            customerA,
            key,
            "Synthetic address B"
        )
    ]);

    assert.ok(
        settled.every(
            result =>
                result.status === "fulfilled"
        )
    );

    const results =
        settled.map(result => result.value);

    assert.deepEqual(
        results.map(result => result.status)
            .sort((a, b) => a - b),
        [201, 409]
    );

    const rejected = results.find(
        result => result.status === 409
    );

    assert.equal(
        rejected.body.code,
        "IDEMPOTENCY_CONFLICT"
    );

    assert.equal(
        (await counts()).orders,
        1
    );

    assert.equal(
        (await inventory()).reserved_stock,
        4
    );
});

test("OR18: prevents overselling across customers", async () => {

    await seedCart(
        customerA,
        monstera,
        6
    );

    await seedCart(
        customerB,
        monstera,
        6
    );

    const settled = await Promise.allSettled([
        checkout(customerA),
        checkout(customerB)
    ]);

    assert.ok(
        settled.every(
            result =>
                result.status === "fulfilled"
        )
    );

    const results =
        settled.map(result => result.value);

    assert.deepEqual(
        results.map(result => result.status)
            .sort((a, b) => a - b),
        [201, 409]
    );

    const rejected = results.find(
        result => result.status === 409
    );

    assert.equal(
        rejected.body.code,
        "INSUFFICIENT_STOCK"
    );

    assert.deepEqual(
        await inventory(),
        {
            stock: 10,
            reserved_stock: 6,
            available_stock: 4
        }
    );

    assert.equal(
        (await counts()).orders,
        1
    );

    await checkConsistency();
});

// ======================================================
// 14. CONSISTENCY AND CLEANUP
// ======================================================

test("OR19: maintains reservation consistency across customers", async () => {

    await seedCart(
        customerA,
        monstera,
        5
    );

    await seedCart(
        customerB,
        monstera,
        5
    );

    const settled = await Promise.allSettled([
        checkout(customerA),
        checkout(customerB)
    ]);

    assert.ok(
        settled.every(
            result =>
                result.status === "fulfilled" &&
                result.value.status === 201
        )
    );

    assert.deepEqual(
        await inventory(),
        {
            stock: 10,
            reserved_stock: 10,
            available_stock: 0
        }
    );

    const state = await counts();

    assert.equal(state.orders, 2);
    assert.equal(state.items, 2);
    assert.equal(state.reserved, 10);

    await checkConsistency();
});

test("OR20: restores synthetic fixtures", async () => {

    await createReservedOrder(
        customerA,
        4
    );

    await createReservedOrder(
        customerB,
        3
    );

    await cleanup();

    await assertClean();
});

// ======================================================
// 15. FINAL TEARDOWN
// ======================================================

after(async () => {

    try {

        if (server) {

            await new Promise(
                (resolve, reject) => {

                    server.close(error => {

                        if (error) {
                            reject(error);
                        } else {
                            resolve();
                        }
                    });
                }
            );
        }

        if (ready) {

            await cleanup();

            await assertClean();

            console.log(
                "PASS: Order V2 integration fixtures restored."
            );
        }

    } finally {

        if (guard) {
            guard.release(true);
        }

        try {

            await pool.end();

        } finally {

            for (
                const [path, cached]
                of savedModules
            ) {

                if (cached) {

                    require.cache[path] =
                        cached;

                } else {

                    delete require.cache[path];
                }
            }

            if (oldSecret === undefined) {

                delete process.env.JWT_SECRET;

            } else {

                process.env.JWT_SECRET =
                    oldSecret;
            }
        }
    }
});
