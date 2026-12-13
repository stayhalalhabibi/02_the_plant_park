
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

test("R01: retrieves reservation-aware cart", async () => {

    await reserveForA(4);

    const items = await cart(customerA);

    assert.equal(items.length, 1);
    assert.equal(items[0].stock, 10);
    assert.equal(items[0].reserved_stock, 4);
    assert.equal(items[0].available_stock, 6);
});

test("R02: adds available plant", async () => {

    const result = await add(
        customerA,
        monstera,
        3
    );

    assert.equal(result.status, 201);
    assert.equal(result.body.cartItem.quantity, 3);

    assert.equal(
        (await inventory()).reserved_stock,
        0
    );
});

test("R03: merges existing quantities", async () => {

    assert.equal(
        (await add(customerA, monstera, 2)).status,
        201
    );

    const result = await add(
        customerA,
        monstera,
        3
    );

    assert.equal(result.status, 201);
    assert.equal(result.body.cartItem.quantity, 5);
    assert.equal((await cart(customerA)).length, 1);
});

test("R04: rejects quantity above available stock", async () => {

    await reserveForA(4);

    const result = await add(
        customerB,
        monstera,
        7
    );

    assert.equal(result.status, 409);
    assert.equal(result.body.available_stock, 6);
    assert.equal((await cart(customerB)).length, 0);
});

test("R05: accepts exact available stock", async () => {

    await reserveForA(4);

    const result = await add(
        customerB,
        monstera,
        6
    );

    assert.equal(result.status, 201);
    assert.equal(result.body.cartItem.quantity, 6);
});

test("R06: rejects fully reserved stock", async () => {

    await reserveForA(10);

    const result = await add(
        customerB,
        monstera,
        1
    );

    assert.equal(result.status, 409);
    assert.equal(result.body.available_stock, 0);
});

test("R07: rejects archived plant", async () => {

    const result = await add(
        customerA,
        archived,
        1
    );

    assert.equal(result.status, 409);
});

test("R08: rejects out-of-stock plant", async () => {

    const result = await add(
        customerA,
        snake,
        1
    );

    assert.equal(result.status, 409);
    assert.equal(result.body.available_stock, 0);
});

// ======================================================
// 8. UPDATE AND DELETE
// ======================================================

test("R09: updates cart quantity", async () => {

    const added = await add(
        customerA,
        monstera,
        2
    );

    assert.equal(added.status, 201);

    const result = await request(
        customerA,
        "PUT",
        `/${added.body.cartItem.id}`,
        { quantity: 5 }
    );

    assert.equal(result.status, 200);
    assert.equal(result.body.cartItem.quantity, 5);
});

test("R10: rejects excessive quantity update", async () => {

    await reserveForA(4);

    const added = await add(
        customerB,
        monstera,
        2
    );

    assert.equal(added.status, 201);

    const result = await request(
        customerB,
        "PUT",
        `/${added.body.cartItem.id}`,
        { quantity: 7 }
    );

    assert.equal(result.status, 409);
    assert.equal(result.body.available_stock, 6);
    assert.equal((await cart(customerB))[0].quantity, 2);
});

test("R11: prevents foreign cart update", async () => {

    const added = await add(
        customerA,
        monstera,
        2
    );

    assert.equal(added.status, 201);

    const result = await request(
        customerB,
        "PUT",
        `/${added.body.cartItem.id}`,
        { quantity: 5 }
    );

    assert.equal(result.status, 404);
    assert.equal((await cart(customerA))[0].quantity, 2);
});

test("R12: prevents foreign cart deletion", async () => {

    const added = await add(
        customerA,
        monstera,
        2
    );

    assert.equal(added.status, 201);

    const result = await request(
        customerB,
        "DELETE",
        `/${added.body.cartItem.id}`
    );

    assert.equal(result.status, 404);
    assert.equal((await cart(customerA)).length, 1);
});

test("R13: deletes owned cart item", async () => {

    const added = await add(
        customerA,
        monstera,
        2
    );

    assert.equal(added.status, 201);

    const result = await request(
        customerA,
        "DELETE",
        `/${added.body.cartItem.id}`
    );

    assert.equal(result.status, 200);
    assert.equal((await cart(customerA)).length, 0);
    assert.equal((await inventory()).stock, 10);
});

// ======================================================
// 9. CONCURRENT CART ADDITIONS
// ======================================================

test("R14: concurrent additions within stock limit", async () => {

    const results = await Promise.allSettled([
        add(customerA, monstera, 3),
        add(customerA, monstera, 3)
    ]);

    assert.ok(
        results.every(
            r => r.status === "fulfilled" &&
                 r.value.status === 201
        )
    );

    const items = await cart(customerA);

    assert.equal(items.length, 1);
    assert.equal(items[0].quantity, 6);
});

test("R15: concurrent additions exceeding stock limit", async () => {

    const results = await Promise.allSettled([
        add(customerA, monstera, 6),
        add(customerA, monstera, 6)
    ]);

    assert.ok(
        results.every(r => r.status === "fulfilled")
    );

    assert.deepEqual(
        results.map(r => r.value.status)
            .sort((a, b) => a - b),
        [201, 409]
    );

    assert.equal((await cart(customerA))[0].quantity, 6);
    assert.equal((await inventory()).reserved_stock, 0);
});

// ======================================================
// 10. CART VERSUS CHECKOUT CONCURRENCY
// ======================================================

test("R16: concurrent cart update and checkout", async () => {

    const added = await add(
        customerA,
        monstera,
        2
    );

    assert.equal(added.status, 201);

    const [updated, ordered] =
        await Promise.allSettled([

            request(
                customerA,
                "PUT",
                `/${added.body.cartItem.id}`,
                { quantity: 4 }
            ),

            checkout(customerA)
        ]);

    assert.equal(updated.status, "fulfilled");
    assert.equal(ordered.status, "fulfilled");
    assert.equal(updated.value.status, 200);

    const quantity =
        ordered.value.items[0].quantity;

    // Either valid serialization order is accepted.

    assert.ok([2, 4].includes(quantity));

    assert.equal(
        (await inventory()).reserved_stock,
        quantity
    );

    assert.equal((await cart(customerA))[0].quantity, 4);

    await checkConsistency();
});

test("R17: concurrent cart addition and checkout", async () => {

    assert.equal(
        (await add(customerA, monstera, 2)).status,
        201
    );

    const [added, ordered] =
        await Promise.allSettled([
            add(customerA, monstera, 2),
            checkout(customerA)
        ]);

    assert.equal(added.status, "fulfilled");
    assert.equal(ordered.status, "fulfilled");
    assert.equal(added.value.status, 201);

    const quantity =
        ordered.value.items[0].quantity;

    assert.ok([2, 4].includes(quantity));

    assert.equal(
        (await inventory()).reserved_stock,
        quantity
    );

    assert.equal((await cart(customerA))[0].quantity, 4);

    await checkConsistency();
});

test("R18: concurrent cart deletion and checkout", async () => {

    const added = await add(
        customerA,
        monstera,
        2
    );

    assert.equal(added.status, 201);

    const [deleted, ordered] =
        await Promise.allSettled([

            request(
                customerA,
                "DELETE",
                `/${added.body.cartItem.id}`
            ),

            checkout(customerA)
        ]);

    assert.equal(deleted.status, "fulfilled");
    assert.equal(deleted.value.status, 200);

    assert.equal((await cart(customerA)).length, 0);

    if (ordered.status === "fulfilled") {

        // Checkout completed before deletion.

        assert.equal(
            ordered.value.items[0].quantity,
            2
        );

        assert.equal(
            (await inventory()).reserved_stock,
            2
        );

    } else {

        // Deletion completed before checkout.

        assert.equal(
            ordered.reason.code,
            "EMPTY_CART"
        );

        assert.equal(
            (await inventory()).reserved_stock,
            0
        );
    }

    await checkConsistency();
});

// ======================================================
// 11. ACTUAL POSTGRESQL LOCK CONTENTION
// ======================================================

test("R19: verifies actual advisory lock blocking", async () => {

    const blocker = await safePool.connect();

    let observer;
    let pending;
    let committed = false;

    try {

        observer = await safePool.connect();

        await blocker.query("BEGIN");

        await acquireCheckoutLock(
            blocker,
            customerA.id
        );

        const pidResult = await blocker.query(
            "SELECT pg_backend_pid() AS pid"
        );

        const blockerPid =
            pidResult.rows[0].pid;

        // Attach rejection handler immediately.

        pending = add(
            customerA,
            monstera,
            3
        ).then(
            value => ({
                success: true,
                value
            }),
            error => ({
                success: false,
                error
            })
        );

        let observed = false;

        const deadline = Date.now() + 3000;

        while (Date.now() < deadline) {

            const waiting = await observer.query(
                `
                SELECT pid
                FROM pg_stat_activity
                WHERE datname = current_database()
                  AND wait_event_type = 'Lock'
                  AND wait_event = 'advisory'
                  AND $1::integer =
                      ANY(pg_blocking_pids(pid))
                `,
                [blockerPid]
            );

            if (waiting.rows.length > 0) {

                observed = true;
                break;
            }

            await delay(25);
        }

        assert.equal(
            observed,
            true,
            "Expected real advisory lock contention"
        );

        await blocker.query("COMMIT");

        committed = true;

        const result = await pending;

        assert.equal(result.success, true);
        assert.equal(result.value.status, 201);

        assert.equal(
            (await cart(customerA))[0].quantity,
            3
        );

    } finally {

        // Release the blocking transaction before
        // waiting for the pending HTTP request.

        blocker.release(!committed);

        if (observer) {
            observer.release();
        }

        if (pending) {
            await pending;
        }
    }
});

// ======================================================
// 12. FIXTURE CLEANUP VALIDATION
// ======================================================

test("R20: restores inventory and synthetic fixtures", async () => {

    await reserveForA(4);

    const added = await add(
        customerB,
        monstera,
        3
    );

    assert.equal(added.status, 201);

    await cleanup();

    await assertClean();
});

// ======================================================
// 13. FINAL TEARDOWN
// ======================================================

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
