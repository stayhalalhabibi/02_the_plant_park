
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



// ======================================================
// REAL HTTP LOCK TIMEOUT AND RECOVERY
// ======================================================

const HTTP_LOCK_TABLES = [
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

async function httpLockSnapshot() {

    const client = await safePool.connect();

    try {

        await client.query(
            "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"
        );

        const snapshot = {};

        for (const table of HTTP_LOCK_TABLES) {

            const result = await client.query(`
                SELECT to_jsonb(t)::text AS record
                FROM public.${table} t
                ORDER BY to_jsonb(t)::text
            `);

            snapshot[table] = result.rows.map(
                row => row.record
            );
        }

        await client.query("COMMIT");

        return snapshot;

    } catch (error) {

        await client.query("ROLLBACK").catch(() => {});
        throw error;

    } finally {

        client.release();
    }
}

async function holdCustomerLock(customer) {

    const client = await safePool.connect();

    try {

        await client.query("BEGIN READ ONLY");

        await acquireCheckoutLock(
            client,
            customer.id
        );

        const result = await client.query(
            "SELECT pg_backend_pid() AS pid"
        );

        let released = false;

        return {
            pid: result.rows[0].pid,

            async release() {

                if (released) return;

                released = true;

                let discard = false;

                try {

                    await client.query("ROLLBACK");

                } catch (error) {

                    discard = true;
                    throw error;

                } finally {

                    client.release(discard);
                }
            }
        };

    } catch (error) {

        await client.query("ROLLBACK").catch(() => {});
        client.release(true);

        throw error;
    }
}

async function waitForHttpLock(holder) {

    const deadline = Date.now() + 3500;

    while (Date.now() < deadline) {

        const result = await safePool.query(
            `
            SELECT EXISTS (
                SELECT 1
                FROM pg_locks l
                WHERE l.locktype = 'advisory'
                  AND NOT l.granted
                  AND $1::integer =
                      ANY(pg_blocking_pids(l.pid))
            ) AS waiting
            `,
            [holder.pid]
        );

        if (result.rows[0].waiting) {

            console.log(
                "PASS: Actual HTTP transaction waiting for lock"
            );

            return;
        }

        await delay(25);
    }

    throw new Error(
        "HTTP transaction was not observed waiting"
    );
}

async function requestAfterLockRelease(
    customer,
    operation
) {

    const holder = await holdCustomerLock(customer);

    let pending;

    try {

        pending = Promise.resolve().then(operation);

        // Prevent an early rejected request from
        // becoming an unhandled promise rejection.
        pending.catch(() => {});

        await waitForHttpLock(holder);

        await holder.release();

        return await pending;

    } finally {

        await holder.release();

        if (pending) {
            await pending.catch(() => {});
        }
    }
}

async function expectHttpLockTimeout(
    customer,
    operation,
    expectedCode
) {

    const original = await httpLockSnapshot();

    const holder = await holdCustomerLock(customer);

    let pending;
    let response;

    const started = Date.now();

    try {

        pending = Promise.resolve().then(operation);

        pending.catch(() => {});

        await waitForHttpLock(holder);

        // Keep the lock occupied until PostgreSQL's
        // actual five-second lock timeout occurs.

        response = await pending;

        assert.equal(response.status, 503);

        assert.equal(
            response.body.code,
            expectedCode
        );

        const elapsed = Date.now() - started;

        assert.ok(
            elapsed >= 4500,
            `Unexpected early timeout: ${elapsed}ms`
        );

        assert.ok(
            elapsed < 20000,
            `Unexpected slow timeout: ${elapsed}ms`
        );

        assert.equal(
            typeof response.body.message,
            "string"
        );

        assert.doesNotMatch(
            JSON.stringify(response.body),
            /55P03|pg_advisory|stack trace|postgresql:\/\//i
        );

        console.log(
            `PASS: HTTP 503 after ${elapsed}ms`
        );

    } finally {

        await holder.release();

        if (pending) {
            await pending.catch(() => {});
        }
    }

    assert.deepEqual(
        await httpLockSnapshot(),
        original
    );

    await checkConsistency();

    console.log(
        "PASS: All 18 table snapshots unchanged"
    );

    return response;
}

const CART_BUSY = "CART_TEMPORARILY_BUSY";

const ORDER_BUSY = "ORDER_SERVICE_UNAVAILABLE";

// ======================================================
// H01-H03: ADDITION AND RECOVERY
// ======================================================

test("H01: cart addition waits for lock release", async () => {

    const response = await requestAfterLockRelease(
        customerA,
        () => add(customerA, monstera, 2)
    );

    assert.equal(response.status, 201);

    await assertQuantity(customerA, 2);

    await assertInventoryUnchanged();
});

test("H02: actual HTTP cart addition timeout", async () => {

    await expectHttpLockTimeout(
        customerA,
        () => add(customerA, monstera, 2),
        CART_BUSY
    );

    await assertCartEmpty(customerA);

    await assertInventoryUnchanged();
});

test("H03: cart addition retry without duplicate quantity", async () => {

    await createCartItem(customerA, 2);

    await expectHttpLockTimeout(
        customerA,
        () => add(customerA, monstera, 3),
        CART_BUSY
    );

    await assertQuantity(customerA, 2);

    const recovered = await add(
        customerA,
        monstera,
        3
    );

    assert.equal(recovered.status, 201);

    await assertQuantity(customerA, 5);

    await assertInventoryUnchanged();
});

// ======================================================
// H04-H05: QUANTITY REPLACEMENT
// ======================================================

test("H04: quantity update timeout preserves original quantity", async () => {

    const item = await createCartItem(
        customerA,
        2
    );

    await expectHttpLockTimeout(
        customerA,
        () => request(
            customerA,
            "PUT",
            `/${item.id}`,
            { quantity: 5 }
        ),
        CART_BUSY
    );

    await assertQuantity(customerA, 2);

    await assertInventoryUnchanged();
});

test("H05: quantity update succeeds after timeout", async () => {

    const item = await createCartItem(
        customerA,
        2
    );

    const operation = () => request(
        customerA,
        "PUT",
        `/${item.id}`,
        { quantity: 5 }
    );

    await expectHttpLockTimeout(
        customerA,
        operation,
        CART_BUSY
    );

    const recovered = await operation();

    assert.equal(recovered.status, 200);

    await assertQuantity(customerA, 5);

    await assertInventoryUnchanged();
});

// ======================================================
// H06-H07: CART DELETION
// ======================================================

test("H06: deletion timeout preserves cart item", async () => {

    const item = await createCartItem(
        customerA,
        2
    );

    await expectHttpLockTimeout(
        customerA,
        () => request(
            customerA,
            "DELETE",
            `/${item.id}`
        ),
        CART_BUSY
    );

    await assertQuantity(customerA, 2);

    await assertInventoryUnchanged();
});

test("H07: deletion succeeds after lock timeout", async () => {

    const item = await createCartItem(
        customerA,
        2
    );

    const operation = () => request(
        customerA,
        "DELETE",
        `/${item.id}`
    );

    await expectHttpLockTimeout(
        customerA,
        operation,
        CART_BUSY
    );

    const recovered = await operation();

    assert.equal(recovered.status, 200);

    await assertCartEmpty(customerA);

    await assertInventoryUnchanged();
});

// ======================================================
// H08-H10: CHECKOUT AND RESERVATION RECOVERY
// ======================================================

test("H08: checkout waits for customer lock release", async () => {

    await createCartItem(customerA, 3);

    const key = prefix + randomUUID();

    const response = await requestAfterLockRelease(
        customerA,
        () => checkoutHttp(customerA, key)
    );

    assert.equal(response.status, 201);

    assert.equal(response.body.replayed, false);

    await assertSingleOrder(customerA, 3);

    await assertReserved(3);
});

test("H09: checkout timeout creates no partial order", async () => {

    await createCartItem(customerA, 3);

    const key = prefix + randomUUID();

    await expectHttpLockTimeout(
        customerA,
        () => checkoutHttp(customerA, key),
        ORDER_BUSY
    );

    assert.deepEqual(
        await persistedOrders(),
        []
    );

    await assertQuantity(customerA, 3);

    await assertReserved(0);
});

test("H10: checkout retry creates exactly one reservation", async () => {

    await createCartItem(customerA, 3);

    const key = prefix + randomUUID();

    const operation = () => checkoutHttp(
        customerA,
        key
    );

    await expectHttpLockTimeout(
        customerA,
        operation,
        ORDER_BUSY
    );

    const recovered = await operation();

    assert.equal(recovered.status, 201);

    assert.equal(recovered.body.replayed, false);

    await assertSingleOrder(customerA, 3);

    await assertReserved(3);

    await assertQuantity(customerA, 3);
});

// ======================================================
// H11: CUSTOMER ISOLATION
// ======================================================

test("H11: independent customer is unaffected by occupied lock", async () => {

    const holder = await holdCustomerLock(customerA);

    let pending;

    try {

        pending = add(
            customerA,
            monstera,
            2
        );

        pending.catch(() => {});

        await waitForHttpLock(holder);

        const independent = await add(
            customerB,
            monstera,
            4
        );

        assert.equal(independent.status, 201);

        await assertQuantity(customerB, 4);

        // Confirm customer A is still blocked
        // after customer B has completed.

        await waitForHttpLock(holder);

        await holder.release();

        const recovered = await pending;

        assert.equal(recovered.status, 201);

        await assertQuantity(customerA, 2);

    } finally {

        await holder.release();

        if (pending) {
            await pending.catch(() => {});
        }
    }

    await assertInventoryUnchanged();
});

// ======================================================
// H12: IDEMPOTENT CHECKOUT RECOVERY
// ======================================================

test("H12: idempotent checkout recovery preserves original reservation", async () => {

    await createCartItem(customerA, 3);

    const key = prefix + randomUUID();

    const first = await checkoutHttp(
        customerA,
        key
    );

    assert.equal(first.status, 201);

    const originalId = first.body.order.id;

    await assertReserved(3);

    await expectHttpLockTimeout(
        customerA,
        () => checkoutHttp(customerA, key),
        ORDER_BUSY
    );

    const original = await httpLockSnapshot();

    const recovered = await checkoutHttp(
        customerA,
        key
    );

    assert.equal(recovered.status, 200);

    assert.equal(recovered.body.replayed, true);

    assert.equal(
        recovered.body.order.id,
        originalId
    );

    await assertSingleOrder(customerA, 3);

    await assertReserved(3);

    assert.deepEqual(
        await httpLockSnapshot(),
        original
    );

    console.log(
        "PASS: Idempotent recovery caused no duplicate reservation"
    );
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
