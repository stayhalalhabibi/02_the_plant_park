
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

let injectedFailure = null;
let failureHits = 0;
let mutationHits = 0;
let rollbackHits = 0;
let commitHits = 0;
let discardedConnections = 0;

const failurePool = {

    async connect() {

        const client = await safePool.connect();

        return {

            async query(sql, params = []) {

                const normalized = sql
                    .replace(/\s+/g, " ")
                    .trim()
                    .toUpperCase();

                const isInsert = normalized.startsWith(
                    "INSERT INTO PUBLIC.CART_ITEMS"
                );

                const isUpdate = normalized.startsWith(
                    "UPDATE PUBLIC.CART_ITEMS"
                );

                const isDelete = normalized.startsWith(
                    "DELETE FROM PUBLIC.CART_ITEMS"
                );

                const isLock = normalized.includes(
                    "PG_ADVISORY_XACT_LOCK"
                );

                const isMutation =
                    isInsert || isUpdate || isDelete;

                async function fail() {

                    failureHits++;

                    // A genuine PostgreSQL SQL error.
                    // SQLSTATE 22012: division by zero.

                    await client.query(
                        "SELECT 1 / 0"
                    );

                    throw new Error(
                        "Expected PostgreSQL error"
                    );
                }

                if (
                    injectedFailure === "before-insert" &&
                    isInsert
                ) {
                    await fail();
                }

                if (
                    injectedFailure === "before-lock" &&
                    isLock
                ) {
                    await fail();
                }

                if (
                    injectedFailure === "before-commit" &&
                    normalized === "COMMIT"
                ) {
                    await fail();
                }

                const result = await client.query(
                    sql,
                    params
                );

                if (isMutation) {
                    mutationHits++;
                }

                if (normalized === "ROLLBACK") {
                    rollbackHits++;
                }

                if (normalized === "COMMIT") {
                    commitHits++;
                }

                if (
                    injectedFailure === "after-insert" &&
                    isInsert
                ) {
                    await fail();
                }

                if (
                    injectedFailure === "after-update" &&
                    isUpdate
                ) {
                    await fail();
                }

                if (
                    injectedFailure === "after-delete" &&
                    isDelete
                ) {
                    await fail();
                }

                if (
                    injectedFailure === "timeout" &&
                    isInsert
                ) {

                    failureHits++;

                    await client.query(
                        "SET LOCAL statement_timeout = '25ms'"
                    );

                    await client.query(
                        "SELECT pg_sleep(1)"
                    );

                    throw new Error(
                        "Expected statement timeout"
                    );
                }

                return result;
            },

            release(discard) {

                if (discard) {
                    discardedConnections++;
                }

                client.release(discard);
            }
        };
    },

    async query(sql, params = []) {

        return safePool.query(sql, params);
    }
};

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
    exports: failurePool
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



const SNAPSHOT_TABLES = [
    "users",
    "categories",
    "plants",
    "cart_items",
    "favorites",
    "orders",
    "order_items",
    "payment_attempts",
    "payment_transactions",
    "payment_webhook_events",
    "order_fulfillments",
    "admins",
    "admin_permissions",
    "admin_permission_assignments",
    "admin_audit_logs",
    "admin_auth_verifications",
    "admin_invitations",
    "auth_verifications"
];

async function snapshot() {

    const client = await safePool.connect();

    let discard = false;

    try {

        await client.query(
            "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"
        );

        const state = {};

        for (const table of SNAPSHOT_TABLES) {

            const result = await client.query(`
                SELECT to_jsonb(t)::text AS record
                FROM public.${table} t
                ORDER BY to_jsonb(t)::text
            `);

            state[table] = result.rows.map(
                row => row.record
            );
        }

        await client.query("ROLLBACK");

        return state;

    } catch (error) {

        discard = true;

        try {
            await client.query("ROLLBACK");
        } catch {}

        throw error;

    } finally {

        client.release(discard);
    }
}

function resetFailureCounters() {

    failureHits = 0;
    mutationHits = 0;
    rollbackHits = 0;
    commitHits = 0;
    discardedConnections = 0;
}

async function verifyFailure(
    stage,
    operation,
    expectedStatus,
    expectedMutations
) {

    const original = await snapshot();

    resetFailureCounters();

    injectedFailure = stage;

    let response;

    try {

        response = await operation();

    } finally {

        injectedFailure = null;
    }

    assert.equal(
        response.status,
        expectedStatus
    );

    assert.equal(
        failureHits,
        1,
        "Failure must actually execute"
    );

    assert.equal(
        mutationHits,
        expectedMutations
    );

    assert.equal(
        rollbackHits,
        1,
        "Actual ROLLBACK must complete"
    );

    assert.equal(
        commitHits,
        0,
        "Failed transaction must not commit"
    );

    assert.equal(
        discardedConnections,
        1
    );

    assert.deepEqual(
        await snapshot(),
        original,
        "Database records changed after rollback"
    );

    await checkConsistency();

    if (expectedStatus === 503) {

        assert.equal(
            response.body.code,
            "CART_TEMPORARILY_BUSY"
        );
    }

    console.log(
        `PASS: ${stage}; all 18 table snapshots unchanged`
    );

    return response;
}

async function seedOwnedCart(quantity = 2) {

    const response = await add(
        customerA,
        monstera,
        quantity
    );

    assert.equal(response.status, 201);

    return response.body.cartItem;
}

async function seedOtherCustomer() {

    const response = await add(
        customerB,
        monstera,
        3
    );

    assert.equal(response.status, 201);

    return response.body.cartItem;
}

async function updateItem(item, quantity) {

    return request(
        customerA,
        "PUT",
        `/${item.id}`,
        { quantity }
    );
}

async function deleteItem(item) {

    return request(
        customerA,
        "DELETE",
        `/${item.id}`
    );
}

test("F01: failure before actual insertion", async () => {

    await seedOtherCustomer();

    await verifyFailure(
        "before-insert",
        () => add(customerA, monstera, 2),
        500,
        0
    );

    assert.equal(
        (await cart(customerA)).length,
        0
    );
});

test("F02: rollback actual cart insertion", async () => {

    await seedOtherCustomer();

    await verifyFailure(
        "after-insert",
        () => add(customerA, monstera, 2),
        500,
        1
    );

    assert.equal(
        (await cart(customerA)).length,
        0
    );
});

test("F03: rollback existing quantity increment", async () => {

    await seedOwnedCart(2);
    await seedOtherCustomer();

    await verifyFailure(
        "after-insert",
        () => add(customerA, monstera, 3),
        500,
        1
    );

    assert.equal(
        (await cart(customerA))[0].quantity,
        2
    );
});

test("F04: rollback actual quantity replacement", async () => {

    const item = await seedOwnedCart(2);

    await seedOtherCustomer();

    await verifyFailure(
        "after-update",
        () => updateItem(item, 5),
        500,
        1
    );

    assert.equal(
        (await cart(customerA))[0].quantity,
        2
    );
});

test("F05: rollback actual cart deletion", async () => {

    const item = await seedOwnedCart(2);

    await seedOtherCustomer();

    await verifyFailure(
        "after-delete",
        () => deleteItem(item),
        500,
        1
    );

    assert.equal(
        (await cart(customerA))[0].id,
        item.id
    );
});

test("F06: failure before advisory lock", async () => {

    await seedOtherCustomer();

    await verifyFailure(
        "before-lock",
        () => add(customerA, monstera, 2),
        500,
        0
    );
});

test("F07: rollback immediately before COMMIT", async () => {

    await seedOtherCustomer();

    await verifyFailure(
        "before-commit",
        () => add(customerA, monstera, 2),
        500,
        1
    );
});

test("F08: actual PostgreSQL statement timeout", async () => {

    await seedOtherCustomer();

    await verifyFailure(
        "timeout",
        () => add(customerA, monstera, 2),
        503,
        1
    );
});

test("F09: successful insertion retry", async () => {

    await seedOtherCustomer();

    await verifyFailure(
        "after-insert",
        () => add(customerA, monstera, 2),
        500,
        1
    );

    const recovered = await add(
        customerA,
        monstera,
        2
    );

    assert.equal(recovered.status, 201);

    const items = await cart(customerA);

    assert.equal(items.length, 1);
    assert.equal(items[0].quantity, 2);

    assert.equal(
        (await cart(customerB))[0].quantity,
        3
    );

    assert.equal((await inventory()).stock, 10);
});

test("F10: successful quantity update retry", async () => {

    const item = await seedOwnedCart(2);

    await seedOtherCustomer();

    await verifyFailure(
        "after-update",
        () => updateItem(item, 5),
        500,
        1
    );

    const recovered = await updateItem(
        item,
        5
    );

    assert.equal(recovered.status, 200);

    assert.equal(
        (await cart(customerA))[0].quantity,
        5
    );

    assert.equal(
        (await cart(customerB))[0].quantity,
        3
    );

    assert.equal((await inventory()).stock, 10);
});

test("F11: successful deletion retry", async () => {

    const item = await seedOwnedCart(2);

    await seedOtherCustomer();

    await verifyFailure(
        "after-delete",
        () => deleteItem(item),
        500,
        1
    );

    const recovered = await deleteItem(item);

    assert.equal(recovered.status, 200);

    assert.equal(
        (await cart(customerA)).length,
        0
    );

    assert.equal(
        (await cart(customerB))[0].quantity,
        3
    );

    assert.equal((await inventory()).stock, 10);
    assert.equal((await inventory()).reserved_stock, 0);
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
