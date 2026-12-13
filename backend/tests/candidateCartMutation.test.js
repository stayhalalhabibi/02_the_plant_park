"use strict";

const {
    test,
    before,
    after,
    beforeEach
} = require("node:test");

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const jwt = require("jsonwebtoken");

const {
    createCandidateApp
} = require("./helpers/createCandidateApp");

const SECRET =
    crypto.randomBytes(64).toString("hex");

const dbPath =
    require.resolve("../config/db");

const routerPath =
    require.resolve("../routes/cartRoutesV2");

const originalEnv = {
    NODE_ENV: process.env.NODE_ENV,
    JWT_SECRET: process.env.JWT_SECRET
};

let server;
let baseUrl;

let plants;
let carts;
let events;
let failure;
let nextId;
let activeConnections;

// ==================================================
// 1. SYNTHETIC DATABASE STATE
// ==================================================

function resetFixtures() {

    plants = new Map([
        [1, {
            id: 1,
            name: "Synthetic Monstera",
            price: "499.00",
            stock: 10,
            reserved_stock: 3,
            is_active: true
        }],
        [2, {
            id: 2,
            name: "Out of Stock Plant",
            price: "299.00",
            stock: 0,
            reserved_stock: 0,
            is_active: true
        }],
        [3, {
            id: 3,
            name: "Archived Plant",
            price: "399.00",
            stock: 10,
            reserved_stock: 0,
            is_active: false
        }],
        [4, {
            id: 4,
            name: "Fully Reserved Plant",
            price: "499.00",
            stock: 5,
            reserved_stock: 5,
            is_active: true
        }]
    ]);

    carts = new Map();
    events = [];
    failure = null;
    nextId = 100;
    activeConnections = 0;
}

function cartKey(customerId, plantId) {

    return `${customerId}:${plantId}`;
}

function seedCart(
    customerId,
    plantId,
    quantity
) {

    const row = {
        id: nextId++,
        user_id: customerId,
        plant_id: plantId,
        quantity
    };

    carts.set(
        cartKey(customerId, plantId),
        row
    );

    return row;
}

function snapshot() {

    return structuredClone({
        plants: [...plants.entries()],
        carts: [...carts.entries()]
    });
}

function result(rows = []) {

    return {
        rows: structuredClone(rows),
        rowCount: rows.length
    };
}

// ==================================================
// 2. TRANSACTIONAL MOCK DATABASE
// ==================================================

const mockPool = {

    async query() {

        throw new Error(
            "Unexpected direct pool query"
        );
    },

    async connect() {

        activeConnections++;

        events.push({
            type: "CONNECT"
        });

        let transaction = null;
        let transactionActive = false;
        let released = false;

        return {

            async query(sql, params = []) {

                const normalized = String(sql)
                    .trim()
                    .replace(/\s+/g, " ");

                const upper =
                    normalized.toUpperCase();

                events.push({
                    type: "QUERY",
                    sql: normalized,
                    params: structuredClone(params)
                });

                if (upper === "BEGIN ISOLATION LEVEL READ COMMITTED") {

                    assert.equal(
                        transactionActive,
                        false
                    );

                    transaction = new Map(
                        structuredClone(
                            [...carts.entries()]
                        )
                    );

                    transactionActive = true;

                    return result();
                }

                assert.equal(
                    transactionActive,
                    true,
                    "Query outside transaction"
                );

                if (upper === "COMMIT") {

                    if (failure === "commit") {
                        throw new Error(
                            "SYNTHETIC_PRIVATE_COMMIT_ERROR"
                        );
                    }

                    carts = transaction;
                    transactionActive = false;

                    return result();
                }

                if (upper === "ROLLBACK") {

                    transaction = null;
                    transactionActive = false;

                    return result();
                }

                if (
                    /^SET (LOCAL|TRANSACTION)\b/i
                        .test(normalized)
                ) {
                    return result();
                }

                if (
                    /pg_advisory_xact_lock/i
                        .test(normalized)
                ) {

                    if (failure === "advisory") {
                        throw new Error(
                            "SYNTHETIC_PRIVATE_LOCK_ERROR"
                        );
                    }

                    return result([{}]);
                }

                // Lock plant.

                if (
                    /^SELECT\b/i.test(normalized) &&
                    /FROM public\.plants\b/i
                        .test(normalized)
                ) {

                    assert.match(
                        normalized,
                        /FOR UPDATE/i
                    );

                    assert.equal(
                        params.length,
                        1
                    );

                    if (failure === "plant") {
                        throw new Error(
                            "SYNTHETIC_PRIVATE_PLANT_ERROR"
                        );
                    }

                    const plant =
                        plants.get(params[0]);

                    return result(
                        plant ? [plant] : []
                    );
                }

                // Lock existing customer cart item.

                // Customer-owned cart lookup and locking.

                if (
                    /^SELECT\b/i.test(normalized) &&
                    /FROM public\.cart_items\b/i.test(normalized) &&
                    /WHERE id\s*=\s*\$1/i.test(normalized)
                ) {

                    assert.match(
                        normalized,
                        /user_id\s*=\s*\$2/i
                    );

                    const [itemId, customerId, plantId] =
                        params;

                    if (failure === "lookup") {
                        throw new Error(
                            "SYNTHETIC_PRIVATE_LOOKUP_ERROR"
                        );
                    }

                    const row = [...transaction.values()]
                        .find(item =>
                            item.id === itemId &&
                            item.user_id === customerId &&
                            (
                                plantId === undefined ||
                                item.plant_id === plantId
                            )
                        );

                    if (
                        plantId !== undefined
                    ) {
                        assert.match(
                            normalized,
                            /FOR UPDATE/i
                        );
                    }

                    return result(
                        row ? [{ ...row }] : []
                    );
                }

                // Replace cart quantity.

                if (
                    /^UPDATE public\.cart_items\b/i
                        .test(normalized)
                ) {

                    assert.match(
                        normalized,
                        /RETURNING \*/i
                    );

                    const quantityMatch =
                        normalized.match(
                            /SET quantity\s*=\s*\$(\d+)/i
                        );

                    const idMatch =
                        normalized.match(
                            /\bWHERE id\s*=\s*\$(\d+)/i
                        );

                    const userMatch =
                        normalized.match(
                            /\buser_id\s*=\s*\$(\d+)/i
                        );

                    assert.ok(quantityMatch);
                    assert.ok(idMatch);
                    assert.ok(userMatch);

                    const quantity =
                        params[Number(quantityMatch[1]) - 1];

                    const itemId =
                        params[Number(idMatch[1]) - 1];

                    const customerId =
                        params[Number(userMatch[1]) - 1];

                    if (failure === "update") {
                        throw new Error(
                            "SYNTHETIC_PRIVATE_UPDATE_ERROR"
                        );
                    }

                    const row = [...transaction.values()]
                        .find(item =>
                            item.id === itemId &&
                            item.user_id === customerId
                        );

                    if (!row) {
                        return result();
                    }

                    const updated = {
                        ...row,
                        quantity
                    };

                    transaction.set(
                        cartKey(
                            row.user_id,
                            row.plant_id
                        ),
                        updated
                    );

                    if (failure === "missing-return") {
                        return result();
                    }

                    return result([updated]);
                }

                if (
                    /^SELECT\b/i.test(normalized) &&
                    /FROM public\.cart_items\b/i
                        .test(normalized)
                ) {

                    assert.match(
                        normalized,
                        /FOR UPDATE/i
                    );

                    assert.match(
                        normalized,
                        /user_id\s*=\s*\$1/i
                    );

                    assert.match(
                        normalized,
                        /plant_id\s*=\s*\$2/i
                    );

                    if (failure === "cart") {
                        throw new Error(
                            "SYNTHETIC_PRIVATE_CART_ERROR"
                        );
                    }

                    const row = transaction.get(
                        cartKey(
                            params[0],
                            params[1]
                        )
                    );

                    return result(
                        row ? [row] : []
                    );
                }

                // Insert or increment cart quantity.

                if (
                    /^INSERT INTO public\.cart_items\b/i
                        .test(normalized)
                ) {

                    assert.match(
                        normalized,
                        /ON CONFLICT/i
                    );

                    assert.match(
                        normalized,
                        /RETURNING \*/i
                    );

                    assert.equal(
                        params.length,
                        3
                    );

                    if (failure === "insert") {
                        throw new Error(
                            "SYNTHETIC_PRIVATE_INSERT_ERROR"
                        );
                    }

                    const [
                        customerId,
                        plantId,
                        quantity
                    ] = params;

                    const key = cartKey(
                        customerId,
                        plantId
                    );

                    const existing =
                        transaction.get(key);

                    const row = existing
                        ? {
                            ...existing,
                            quantity:
                                existing.quantity +
                                quantity
                        }
                        : {
                            id: nextId++,
                            user_id: customerId,
                            plant_id: plantId,
                            quantity
                        };

                    transaction.set(key, row);

                    if (
                        failure === "missing-return"
                    ) {
                        return result();
                    }

                    return result([row]);
                }

                throw new Error(
                    "Unexpected SQL operation"
                );
            },

            release() {

                assert.equal(released, false);

                assert.equal(
                    transactionActive,
                    false,
                    "Released unfinished transaction"
                );

                released = true;
                activeConnections--;

                events.push({
                    type: "RELEASE"
                });
            }
        };
    }
};

// ==================================================
// 3. CUSTOMER JWT
// ==================================================

function token(customerId = 1) {

    return jwt.sign(
        {
            id: customerId,
            email:
                `customer-${customerId}@example.test`,
            type: "customer"
        },
        SECRET,
        {
            algorithm: "HS256",
            expiresIn: "5m"
        }
    );
}

// ==================================================
// 4. ISOLATED APPLICATION
// ==================================================

before(async () => {

    process.env.NODE_ENV = "test";
    process.env.JWT_SECRET = SECRET;

    assert.equal(
        require.cache[dbPath],
        undefined
    );

    assert.equal(
        require.cache[routerPath],
        undefined
    );

    require.cache[dbPath] = {
        id: dbPath,
        filename: dbPath,
        loaded: true,
        exports: mockPool
    };

    const cartRouter =
        require("../routes/cartRoutesV2");

    const app = createCandidateApp({
        routers: {
            cart: cartRouter
        }
    });

    await new Promise((resolve, reject) => {

        server = app.listen(
            0,
            "127.0.0.1"
        );

        server.once("listening", resolve);
        server.once("error", reject);
    });

    baseUrl =
        `http://127.0.0.1:${server.address().port}`;
});

beforeEach(() => {

    resetFixtures();
});

after(async () => {

    try {

        if (server) {

            await new Promise((resolve, reject) => {

                server.close(error => {
                    if (error) reject(error);
                    else resolve();
                });

                server.closeAllConnections();
            });
        }

    } finally {

        delete require.cache[dbPath];
        delete require.cache[routerPath];

        for (const [key, value] of
            Object.entries(originalEnv)) {

            if (value === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = value;
            }
        }
    }
});

// ==================================================
// 5. HTTP HELPERS
// ==================================================

async function add(
    body,
    customerId = 1,
    authenticated = true
) {

    const headers = {
        "Content-Type": "application/json"
    };

    if (authenticated) {

        headers.Authorization =
            `Bearer ${token(customerId)}`;
    }

    const response = await fetch(
        `${baseUrl}/api/cart`,
        {
            method: "POST",
            headers,
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(5000)
        }
    );

    return {
        status: response.status,
        body: await response.json()
    };
}

function sqlEvents() {

    return events.filter(
        event => event.type === "QUERY"
    );
}

function assertCommitted() {

    const queries = sqlEvents();

    assert.equal(
        queries[0].sql.toUpperCase(),
        "BEGIN ISOLATION LEVEL READ COMMITTED"
    );

    assert.equal(
        queries.at(-1).sql.toUpperCase(),
        "COMMIT"
    );

    assert.equal(activeConnections, 0);

    assert.equal(
        events.at(-1).type,
        "RELEASE"
    );
}

function assertRolledBack() {

    const queries = sqlEvents();

    assert.equal(
        queries[0].sql.toUpperCase(),
        "BEGIN ISOLATION LEVEL READ COMMITTED"
    );

    assert.equal(
        queries.at(-1).sql.toUpperCase(),
        "ROLLBACK"
    );

    assert.equal(activeConnections, 0);

    assert.equal(
        events.at(-1).type,
        "RELEASE"
    );
}

async function assertRejected(
    body,
    expectedStatus
) {

    const original = snapshot();

    const response = await add(body);

    assert.equal(
        response.status,
        expectedStatus
    );

    assert.deepEqual(
        snapshot(),
        original
    );

    assertRolledBack();

    return response.body;
}

// ==================================================
// 6. SUCCESSFUL ADD-TO-CART TESTS
// ==================================================



async function updateQuantity(
    itemId,
    body,
    customerId = 1,
    authenticated = true
) {

    const headers = {
        "Content-Type": "application/json"
    };

    if (authenticated) {
        headers.Authorization =
            `Bearer ${token(customerId)}`;
    }

    const response = await fetch(
        `${baseUrl}/api/cart/${itemId}`,
        {
            method: "PUT",
            headers,
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(5000)
        }
    );

    return {
        status: response.status,
        body: await response.json()
    };
}

// ==========================================
// SUCCESSFUL QUANTITY UPDATES
// ==========================================

for (const [name, initial, requested] of [
    ["Increase quantity", 2, 5],
    ["Decrease quantity", 5, 2],
    ["Exactly available stock", 2, 7],
    ["Unchanged quantity", 3, 3],
    ["Minimum quantity", 5, 1],
    ["Numeric string quantity", 2, "4"]
]) {

    test(name, async () => {

        const item = seedCart(1, 1, initial);

        const inventory =
            structuredClone([...plants.entries()]);

        const response = await updateQuantity(
            item.id,
            { quantity: requested }
        );

        assert.equal(response.status, 200);

        assert.equal(
            response.body.cartItem.id,
            item.id
        );

        assert.equal(
            response.body.cartItem.quantity,
            Number(requested)
        );

        assert.equal(
            carts.get("1:1").quantity,
            Number(requested)
        );

        assert.equal(carts.size, 1);

        assert.deepEqual(
            [...plants.entries()],
            inventory
        );

        assertCommitted();
    });
}

// ==========================================
// STOCK AND INVENTORY VALIDATION
// ==========================================

test("Reject quantity above available stock",
    async () => {

        const item = seedCart(1, 1, 2);
        const original = snapshot();

        const response = await updateQuantity(
            item.id,
            { quantity: 8 }
        );

        assert.equal(response.status, 409);

        assert.deepEqual(snapshot(), original);

        assertRolledBack();
    }
);

test("Reject fully reserved plant",
    async () => {

        const plant = plants.get(1);

        plant.reserved_stock = plant.stock;

        const item = seedCart(1, 1, 2);
        const original = snapshot();

        const response = await updateQuantity(
            item.id,
            { quantity: 1 }
        );

        assert.equal(response.status, 409);
        assert.deepEqual(snapshot(), original);

        assertRolledBack();
    }
);

test("Reject out-of-stock plant",
    async () => {

        const plant = plants.get(1);

        plant.stock = 0;
        plant.reserved_stock = 0;

        const item = seedCart(1, 1, 2);
        const original = snapshot();

        const response = await updateQuantity(
            item.id,
            { quantity: 1 }
        );

        assert.equal(response.status, 409);
        assert.deepEqual(snapshot(), original);

        assertRolledBack();
    }
);

test("Reject archived plant",
    async () => {

        plants.get(1).is_active = false;

        const item = seedCart(1, 1, 2);
        const original = snapshot();

        const response = await updateQuantity(
            item.id,
            { quantity: 1 }
        );

        assert.equal(response.status, 409);
        assert.deepEqual(snapshot(), original);

        assertRolledBack();
    }
);

// ==========================================
// CUSTOMER OWNERSHIP
// ==========================================

test("Reject another customer's cart item",
    async () => {

        const item = seedCart(2, 1, 3);
        const original = snapshot();

        const response = await updateQuantity(
            item.id,
            { quantity: 5 },
            1
        );

        assert.equal(response.status, 404);
        assert.deepEqual(snapshot(), original);

        assertRolledBack();
    }
);

test("Customer B can update their own item",
    async () => {

        seedCart(1, 1, 2);

        const item = seedCart(2, 1, 3);

        const response = await updateQuantity(
            item.id,
            { quantity: 4 },
            2
        );

        assert.equal(response.status, 200);

        assert.equal(
            carts.get("1:1").quantity,
            2
        );

        assert.equal(
            carts.get("2:1").quantity,
            4
        );

        assertCommitted();
    }
);

test("Reject nonexistent cart item",
    async () => {

        const original = snapshot();

        const response = await updateQuantity(
            999999,
            { quantity: 2 }
        );

        assert.equal(response.status, 404);
        assert.deepEqual(snapshot(), original);

        assertRolledBack();
    }
);

// ==========================================
// REQUEST VALIDATION
// ==========================================

for (const [name, body] of [
    ["Zero quantity", { quantity: 0 }],
    ["Negative quantity", { quantity: -1 }],
    ["Fractional quantity", { quantity: 1.5 }],
    ["Null quantity", { quantity: null }],
    ["Boolean quantity", { quantity: true }],
    ["Invalid string", { quantity: "abc" }],
    ["Empty string", { quantity: "" }],
    ["Missing quantity", {}],
    ["Integer overflow", { quantity: 2147483648 }],
    ["Unexpected customer ID", {
        quantity: 2,
        user_id: 2
    }],
    ["Unexpected plant ID", {
        quantity: 2,
        plant_id: 3
    }]
]) {

    test(name, async () => {

        const item = seedCart(1, 1, 2);
        const original = snapshot();

        const response = await updateQuantity(
            item.id,
            body
        );

        assert.equal(response.status, 400);

        assert.deepEqual(snapshot(), original);

        assert.equal(events.length, 0);
    });
}

for (const id of [
    "0",
    "-1",
    "abc",
    "1.5",
    "2147483648"
]) {

    test(`Reject invalid cart ID: ${id}`,
        async () => {

            const response = await updateQuantity(
                id,
                { quantity: 2 }
            );

            assert.equal(response.status, 400);
            assert.equal(events.length, 0);
        }
    );
}

test("Reject unauthenticated quantity update",
    async () => {

        const item = seedCart(1, 1, 2);
        const original = snapshot();

        const response = await updateQuantity(
            item.id,
            { quantity: 5 },
            1,
            false
        );

        assert.equal(response.status, 401);

        assert.deepEqual(snapshot(), original);

        assert.equal(events.length, 0);
    }
);

// ==========================================
// TRANSACTION FAILURE AND RECOVERY
// ==========================================

for (const stage of [
    "advisory",
    "lookup",
    "plant",
    "update",
    "commit"
]) {

    test(`Rollback after ${stage} failure`,
        async () => {

            const item = seedCart(1, 1, 2);
            const original = snapshot();

            failure = stage;

            const response = await updateQuantity(
                item.id,
                { quantity: 5 }
            );

            assert.equal(response.status, 500);

            assert.doesNotMatch(
                JSON.stringify(response.body),
                /SYNTHETIC_PRIVATE/
            );

            assert.deepEqual(
                snapshot(),
                original
            );

            assertRolledBack();
        }
    );
}

test("Recover after failed quantity update",
    async () => {

        const item = seedCart(1, 1, 2);

        failure = "update";

        const failed = await updateQuantity(
            item.id,
            { quantity: 5 }
        );

        assert.equal(failed.status, 500);

        assert.equal(
            carts.get("1:1").quantity,
            2
        );

        assertRolledBack();

        failure = null;
        events = [];

        const recovered = await updateQuantity(
            item.id,
            { quantity: 5 }
        );

        assert.equal(recovered.status, 200);

        assert.equal(
            carts.get("1:1").quantity,
            5
        );

        assertCommitted();
    }
);

test("Database mock remains isolated", () => {

    assert.equal(
        require.cache[dbPath].exports,
        mockPool
    );

    assert.equal(activeConnections, 0);
});
