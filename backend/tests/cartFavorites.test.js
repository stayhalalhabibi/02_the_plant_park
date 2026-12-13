
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const jwt = require("jsonwebtoken");
const { once } = require("node:events");

process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "customer-cart-test-secret";
process.env.ADMIN_JWT_SECRET = "admin-cart-test-secret";

// ========================================
// 1. MOCK DATABASE
// ========================================

const mockPool = {
    query: async () => {
        throw new Error("Unexpected database query");
    },
    connect: async () => {
        throw new Error("Unexpected database connection");
    }
};

const dbPath = require.resolve("../config/db");

require.cache[dbPath] = {
    id: dbPath,
    filename: dbPath,
    loaded: true,
    exports: mockPool
};

const cartRoutes = require("../routes/cartRoutes");
const favoriteRoutes = require("../routes/favoriteRoutes");

// ========================================
// 2. TEST FIXTURES
// ========================================

const customerId = 7;

const plant = {
    id: 1,
    name: "Monstera",
    price: "499.00",
    stock: 10,
    is_active: true
};

const cartItem = {
    id: 5,
    user_id: customerId,
    plant_id: 1,
    quantity: 2
};

const favorite = {
    id: 9,
    user_id: customerId,
    plant_id: 1
};

function customerToken() {
    return jwt.sign(
        {
            id: customerId,
            email: "customer@example.test",
            type: "customer"
        },
        process.env.JWT_SECRET,
        {
            algorithm: "HS256",
            expiresIn: "5m"
        }
    );
}

function adminToken() {
    return jwt.sign(
        {
            adminId: "1",
            type: "admin",
            tokenVersion: 0
        },
        process.env.ADMIN_JWT_SECRET,
        {
            algorithm: "HS256",
            expiresIn: "5m"
        }
    );
}

// ========================================
// 3. HTTP TEST HELPER
// ========================================

async function request({
    method = "GET",
    path,
    body,
    token = customerToken(),
    steps = [],
    connectError
}) {
    const queries = [];
    const unexpected = [];

    let cursor = 0;
    let connections = 0;
    let releases = 0;

    async function execute(sql, params = []) {
        const normalized = sql
            .replace(/\s+/g, " ")
            .trim();

        queries.push({
            sql: normalized,
            params
        });

        const step = steps[cursor++];

        if (!step || !step.match.test(normalized)) {
            unexpected.push(
                `Unexpected query: ${normalized}`
            );

            throw new Error("Unexpected SQL");
        }

        if (step.params !== undefined) {
            try {
                assert.deepEqual(params, step.params);
            } catch (error) {
                unexpected.push(error.message);
                throw error;
            }
        }

        if (step.error) {
            throw step.error;
        }

        const rows = step.rows || [];

        return {
            rows,
            rowCount: rows.length
        };
    }

    mockPool.query = execute;

    mockPool.connect = async () => {
        connections++;

        if (connectError) {
            throw connectError;
        }

        return {
            query: execute,

            release() {
                releases++;
            }
        };
    };

    const app = express();

    app.use(express.json());

    app.use("/api/cart", cartRoutes);
    app.use("/api/favorites", favoriteRoutes);

    const server = app.listen(0, "127.0.0.1");

    try {
        await once(server, "listening");

        const headers = {
            "Content-Type": "application/json"
        };

        if (token !== null) {
            headers.Authorization = `Bearer ${token}`;
        }

        const response = await fetch(
            `http://127.0.0.1:${server.address().port}${path}`,
            {
                method,
                headers,
                body: body === undefined
                    ? undefined
                    : JSON.stringify(body)
            }
        );

        const data = await response.json();

        assert.deepEqual(unexpected, []);

        assert.equal(
            cursor,
            steps.length,
            "All expected SQL steps must execute"
        );

        return {
            status: response.status,
            data,
            queries,
            connections,
            releases
        };

    } finally {
        await new Promise(resolve => {
            server.close(resolve);
        });
    }
}

// ========================================
// 4. SQL FIXTURE HELPERS
// ========================================

const begin = () => ({
    match: /^BEGIN$/i
});

const commit = () => ({
    match: /^COMMIT$/i
});

const rollback = () => ({
    match: /^ROLLBACK$/i
});

function plantLock(rows = [plant]) {
    return {
        match: /FROM plants WHERE id = \$1 FOR UPDATE/i,
        params: [1],
        rows
    };
}

function existingCart(rows = []) {
    return {
        match: /FROM cart_items WHERE user_id = \$1 AND plant_id = \$2 FOR UPDATE/i,
        params: [customerId, 1],
        rows
    };
}

function favoritePlantLock(rows = [plant]) {
    return {
        match: /FROM plants WHERE id = \$1 FOR SHARE/i,
        params: [1],
        rows
    };
}

function databaseError() {
    return Object.assign(
        new Error("Simulated database failure"),
        { code: "ECONNREFUSED" }
    );
}

// ========================================
// 5. AUTHENTICATION TESTS
// ========================================

const protectedEndpoints = [
    ["GET", "/api/cart"],
    ["GET", "/api/cart/pricing"],
    ["POST", "/api/cart"],
    ["PUT", "/api/cart/5"],
    ["DELETE", "/api/cart/5"],
    ["GET", "/api/favorites"],
    ["POST", "/api/favorites"],
    ["DELETE", "/api/favorites/9"]
];

for (const [method, path] of protectedEndpoints) {
    test(`${method} ${path} rejects missing JWT`, async () => {
        const response = await request({
            method,
            path,
            token: null
        });

        assert.equal(response.status, 401);
        assert.equal(response.queries.length, 0);
        assert.equal(response.connections, 0);
    });

    test(`${method} ${path} rejects invalid JWT`, async () => {
        const response = await request({
            method,
            path,
            token: "invalid-token"
        });

        assert.equal(response.status, 401);
        assert.equal(response.queries.length, 0);
    });

    test(`${method} ${path} rejects admin JWT`, async () => {
        const response = await request({
            method,
            path,
            token: adminToken()
        });

        assert.ok(
            [401, 403].includes(response.status)
        );

        assert.equal(response.queries.length, 0);
    });
}

// ========================================
// 6. INVALID ID TESTS
// ========================================

const invalidIds = [
    0,
    -1,
    1.5,
    2147483648,
    9007199254740991,
    "1e2",
    "0x10",
    "12abc",
    "",
    null,
    true,
    [],
    {}
];

for (const [index, value] of invalidIds.entries()) {
    test(`cart rejects invalid plant ID ${index + 1}`, async () => {
        const response = await request({
            method: "POST",
            path: "/api/cart",
            body: {
                plant_id: value,
                quantity: 1
            }
        });

        assert.equal(response.status, 400);
        assert.equal(response.queries.length, 0);
        assert.equal(response.connections, 0);
    });

    test(`favorites rejects invalid plant ID ${index + 1}`, async () => {
        const response = await request({
            method: "POST",
            path: "/api/favorites",
            body: {
                plant_id: value
            }
        });

        assert.equal(response.status, 400);
        assert.equal(response.queries.length, 0);
        assert.equal(response.connections, 0);
    });
}

const invalidPathIds = [
    "0",
    "-1",
    "1.5",
    "2147483648",
    "9007199254740991",
    "1e2",
    "0x10",
    "12abc"
];

for (const id of invalidPathIds) {
    test(`cart update rejects invalid ID ${id}`, async () => {
        const response = await request({
            method: "PUT",
            path: `/api/cart/${id}`,
            body: { quantity: 1 }
        });

        assert.equal(response.status, 400);
        assert.equal(response.queries.length, 0);
    });

    test(`cart deletion rejects invalid ID ${id}`, async () => {
        const response = await request({
            method: "DELETE",
            path: `/api/cart/${id}`
        });

        assert.equal(response.status, 400);
        assert.equal(response.queries.length, 0);
    });

    test(`favorite deletion rejects invalid ID ${id}`, async () => {
        const response = await request({
            method: "DELETE",
            path: `/api/favorites/${id}`
        });

        assert.equal(response.status, 400);
        assert.equal(response.queries.length, 0);
    });
}

// ========================================
// 7. QUANTITY VALIDATION TESTS
// ========================================

const invalidQuantities = [
    0,
    -1,
    1.5,
    2147483648,
    9007199254740991,
    "1e2",
    "0x10",
    "2abc",
    "",
    null,
    true,
    [],
    {}
];

for (const [index, quantity] of invalidQuantities.entries()) {
    test(`cart addition rejects invalid quantity ${index + 1}`, async () => {
        const response = await request({
            method: "POST",
            path: "/api/cart",
            body: {
                plant_id: 1,
                quantity
            }
        });

        assert.equal(response.status, 400);
        assert.equal(response.queries.length, 0);
    });

    test(`cart update rejects invalid quantity ${index + 1}`, async () => {
        const response = await request({
            method: "PUT",
            path: "/api/cart/5",
            body: { quantity }
        });

        assert.equal(response.status, 400);
        assert.equal(response.queries.length, 0);
    });
}

// ========================================
// 8. REQUEST BODY VALIDATION
// ========================================

const invalidCartBodies = [
    [],
    {},
    { plant_id: 1 },
    { quantity: 1 },
    { plant_id: 1, quantity: 1, user_id: 99 },
    { plant_id: 1, quantity: 1, price: 1 },
    { plant_id: 1, quantity: 1, stock: 100 },
    { plant_id: 1, quantity: 1, id: 5 }
];

for (const [index, body] of invalidCartBodies.entries()) {
    test(`cart rejects invalid body ${index + 1}`, async () => {
        const response = await request({
            method: "POST",
            path: "/api/cart",
            body
        });

        assert.equal(response.status, 400);
        assert.equal(response.queries.length, 0);
    });
}

const invalidUpdateBodies = [
    [],
    {},
    { quantity: 1, user_id: 99 },
    { quantity: 1, plant_id: 2 },
    { quantity: 1, price: 1 }
];

for (const [index, body] of invalidUpdateBodies.entries()) {
    test(`cart update rejects invalid body ${index + 1}`, async () => {
        const response = await request({
            method: "PUT",
            path: "/api/cart/5",
            body
        });

        assert.equal(response.status, 400);
        assert.equal(response.queries.length, 0);
    });
}

const invalidFavoriteBodies = [
    [],
    {},
    { plant_id: 1, user_id: 99 },
    { plant_id: 1, id: 9 },
    { plant_id: 1, stock: 100 }
];

for (const [index, body] of invalidFavoriteBodies.entries()) {
    test(`favorites rejects invalid body ${index + 1}`, async () => {
        const response = await request({
            method: "POST",
            path: "/api/favorites",
            body
        });

        assert.equal(response.status, 400);
        assert.equal(response.queries.length, 0);
    });
}

// ========================================
// 9. CART READ AND PRICING TESTS
// ========================================

test("cart returns only authenticated customer items", async () => {
    const response = await request({
        path: "/api/cart",
        steps: [{
            match: /WHERE ci.user_id = \$1/i,
            params: [customerId],
            rows: [cartItem]
        }]
    });

    assert.equal(response.status, 200);
    assert.deepEqual(response.data, [cartItem]);
});

test("cart returns an empty array when empty", async () => {
    const response = await request({
        path: "/api/cart",
        steps: [{
            match: /WHERE ci.user_id = \$1/i,
            params: [customerId],
            rows: []
        }]
    });

    assert.equal(response.status, 200);
    assert.deepEqual(response.data, []);
});

test("cart pricing preserves pricing response contract", async () => {
    const response = await request({
        path: "/api/cart/pricing",
        steps: [{
            match: /WHERE ci.user_id = \$1/i,
            params: [customerId],
            rows: [{
                price: "499.00",
                quantity: 1,
                subtotal: "499.00"
            }]
        }]
    });

    assert.equal(response.status, 200);
    assert.equal(typeof response.data.pricing, "object");
    assert.ok(response.data.pricing !== null);
});

// ========================================
// 10. CART ADDITION TESTS
// ========================================

test("cart successfully adds an available plant", async () => {
    const response = await request({
        method: "POST",
        path: "/api/cart",
        body: {
            plant_id: 1,
            quantity: 2
        },
        steps: [
            begin(),
            plantLock(),
            existingCart(),
            {
                match: /INSERT INTO cart_items/i,
                params: [customerId, 1, 2],
                rows: [cartItem]
            },
            commit()
        ]
    });

    assert.equal(response.status, 201);
    assert.deepEqual(response.data.cartItem, cartItem);
    assert.equal(response.connections, 1);
    assert.equal(response.releases, 1);
});

test("cart merges quantities for an existing plant", async () => {
    const updated = {
        ...cartItem,
        quantity: 4
    };

    const response = await request({
        method: "POST",
        path: "/api/cart",
        body: {
            plant_id: 1,
            quantity: 2
        },
        steps: [
            begin(),
            plantLock(),
            existingCart([cartItem]),
            {
                match: /ON CONFLICT \(user_id, plant_id\) DO UPDATE/i,
                params: [customerId, 1, 2],
                rows: [updated]
            },
            commit()
        ]
    });

    assert.equal(response.status, 201);
    assert.equal(response.data.cartItem.quantity, 4);
});

test("cart accepts valid decimal integer strings", async () => {
    const response = await request({
        method: "POST",
        path: "/api/cart",
        body: {
            plant_id: "1",
            quantity: "2"
        },
        steps: [
            begin(),
            plantLock(),
            existingCart(),
            {
                match: /INSERT INTO cart_items/i,
                params: [customerId, 1, 2],
                rows: [cartItem]
            },
            commit()
        ]
    });

    assert.equal(response.status, 201);
});

test("cart rejects a nonexistent plant", async () => {
    const response = await request({
        method: "POST",
        path: "/api/cart",
        body: {
            plant_id: 1,
            quantity: 1
        },
        steps: [
            begin(),
            plantLock([]),
            rollback()
        ]
    });

    assert.equal(response.status, 404);
    assert.equal(response.releases, 1);
});

test("cart rejects an archived plant", async () => {
    const response = await request({
        method: "POST",
        path: "/api/cart",
        body: {
            plant_id: 1,
            quantity: 1
        },
        steps: [
            begin(),
            plantLock([{
                ...plant,
                is_active: false
            }]),
            rollback()
        ]
    });

    assert.equal(response.status, 409);
    assert.equal(response.releases, 1);
});

for (const stock of [0, null, -1]) {
    test(`cart rejects unavailable stock: ${stock}`, async () => {
        const response = await request({
            method: "POST",
            path: "/api/cart",
            body: {
                plant_id: 1,
                quantity: 1
            },
            steps: [
                begin(),
                plantLock([{ ...plant, stock }]),
                existingCart(),
                rollback()
            ]
        });

        assert.equal(response.status, 409);
        assert.equal(response.data.available_stock, 0);
    });
}

test("cart rejects total quantity exceeding stock", async () => {
    const response = await request({
        method: "POST",
        path: "/api/cart",
        body: {
            plant_id: 1,
            quantity: 9
        },
        steps: [
            begin(),
            plantLock(),
            existingCart([cartItem]),
            rollback()
        ]
    });

    assert.equal(response.status, 409);
    assert.equal(response.data.available_stock, 10);
    assert.equal(response.data.cart_quantity, 2);
});

test("cart rejects cumulative INTEGER overflow", async () => {
    const response = await request({
        method: "POST",
        path: "/api/cart",
        body: {
            plant_id: 1,
            quantity: 1
        },
        steps: [
            begin(),
            plantLock([{
                ...plant,
                stock: 2147483647
            }]),
            existingCart([{
                ...cartItem,
                quantity: 2147483647
            }]),
            rollback()
        ]
    });

    assert.equal(response.status, 400);
});

test("cart rejects corrupt stored quantities", async () => {
    const response = await request({
        method: "POST",
        path: "/api/cart",
        body: {
            plant_id: 1,
            quantity: 1
        },
        steps: [
            begin(),
            plantLock(),
            existingCart([{
                ...cartItem,
                quantity: -1
            }]),
            rollback()
        ]
    });

    assert.equal(response.status, 500);
    assert.equal(response.releases, 1);
});

// ========================================
// 11. CART UPDATE TESTS
// ========================================

function cartLookup(rows = [{ plant_id: 1 }]) {
    return {
        match: /SELECT plant_id FROM cart_items WHERE id = \$1 AND user_id = \$2/i,
        params: [5, customerId],
        rows
    };
}

function ownedCartLock(rows = [cartItem]) {
    return {
        match: /FROM cart_items WHERE id = \$1 AND user_id = \$2 AND plant_id = \$3 FOR UPDATE/i,
        params: [5, customerId, 1],
        rows
    };
}

test("cart updates quantity using plant-first locking", async () => {
    const updated = {
        ...cartItem,
        quantity: 3
    };

    const response = await request({
        method: "PUT",
        path: "/api/cart/5",
        body: { quantity: 3 },
        steps: [
            begin(),
            cartLookup(),
            plantLock(),
            ownedCartLock(),
            {
                match: /UPDATE cart_items SET quantity = \$1/i,
                params: [3, 5, customerId, 1],
                rows: [updated]
            },
            commit()
        ]
    });

    assert.equal(response.status, 200);
    assert.equal(response.data.cartItem.quantity, 3);
    assert.equal(response.releases, 1);
});

test("cart cannot update another customer's item", async () => {
    const response = await request({
        method: "PUT",
        path: "/api/cart/5",
        body: { quantity: 3 },
        steps: [
            begin(),
            cartLookup([]),
            rollback()
        ]
    });

    assert.equal(response.status, 404);
});

test("cart handles a plant disappearing during update", async () => {
    const response = await request({
        method: "PUT",
        path: "/api/cart/5",
        body: { quantity: 3 },
        steps: [
            begin(),
            cartLookup(),
            plantLock([]),
            rollback()
        ]
    });

    assert.equal(response.status, 404);
});

test("cart rechecks ownership after plant locking", async () => {
    const response = await request({
        method: "PUT",
        path: "/api/cart/5",
        body: { quantity: 3 },
        steps: [
            begin(),
            cartLookup(),
            plantLock(),
            ownedCartLock([]),
            rollback()
        ]
    });

    assert.equal(response.status, 404);
});

test("cart rejects updating archived plant quantity", async () => {
    const response = await request({
        method: "PUT",
        path: "/api/cart/5",
        body: { quantity: 3 },
        steps: [
            begin(),
            cartLookup(),
            plantLock([{
                ...plant,
                is_active: false
            }]),
            ownedCartLock(),
            rollback()
        ]
    });

    assert.equal(response.status, 409);
});

test("cart update rejects insufficient stock", async () => {
    const response = await request({
        method: "PUT",
        path: "/api/cart/5",
        body: { quantity: 11 },
        steps: [
            begin(),
            cartLookup(),
            plantLock(),
            ownedCartLock(),
            rollback()
        ]
    });

    assert.equal(response.status, 409);
    assert.equal(response.data.available_stock, 10);
});

// ========================================
// 12. CART DELETION TESTS
// ========================================

test("cart deletes an owned item", async () => {
    const response = await request({
        method: "DELETE",
        path: "/api/cart/5",
        steps: [{
            match: /DELETE FROM cart_items WHERE id = \$1 AND user_id = \$2/i,
            params: [5, customerId],
            rows: [cartItem]
        }]
    });

    assert.equal(response.status, 200);
    assert.deepEqual(response.data.cartItem, cartItem);
});

test("cart cannot delete another customer's item", async () => {
    const response = await request({
        method: "DELETE",
        path: "/api/cart/5",
        steps: [{
            match: /DELETE FROM cart_items WHERE id = \$1 AND user_id = \$2/i,
            params: [5, customerId],
            rows: []
        }]
    });

    assert.equal(response.status, 404);
});

// ========================================
// 13. FAVORITES TESTS
// ========================================

test("favorites returns only authenticated customer records", async () => {
    const response = await request({
        path: "/api/favorites",
        steps: [{
            match: /WHERE favorites.user_id = \$1/i,
            params: [customerId],
            rows: [favorite]
        }]
    });

    assert.equal(response.status, 200);
    assert.deepEqual(response.data, [favorite]);
});

test("favorites returns an empty array", async () => {
    const response = await request({
        path: "/api/favorites",
        steps: [{
            match: /WHERE favorites.user_id = \$1/i,
            params: [customerId],
            rows: []
        }]
    });

    assert.equal(response.status, 200);
    assert.deepEqual(response.data, []);
});

test("favorites successfully adds an active plant", async () => {
    const response = await request({
        method: "POST",
        path: "/api/favorites",
        body: { plant_id: 1 },
        steps: [
            begin(),
            favoritePlantLock(),
            {
                match: /INSERT INTO favorites/i,
                params: [customerId, 1],
                rows: [favorite]
            },
            commit()
        ]
    });

    assert.equal(response.status, 201);
    assert.deepEqual(response.data.favorite, favorite);
    assert.equal(response.releases, 1);
});

test("favorites rejects a nonexistent plant", async () => {
    const response = await request({
        method: "POST",
        path: "/api/favorites",
        body: { plant_id: 1 },
        steps: [
            begin(),
            favoritePlantLock([]),
            rollback()
        ]
    });

    assert.equal(response.status, 404);
});

test("favorites rejects archived plants", async () => {
    const response = await request({
        method: "POST",
        path: "/api/favorites",
        body: { plant_id: 1 },
        steps: [
            begin(),
            favoritePlantLock([{
                ...plant,
                is_active: false
            }]),
            rollback()
        ]
    });

    assert.equal(response.status, 409);
});

test("favorites permits active out-of-stock plants", async () => {
    const response = await request({
        method: "POST",
        path: "/api/favorites",
        body: { plant_id: 1 },
        steps: [
            begin(),
            favoritePlantLock([{
                ...plant,
                stock: 0
            }]),
            {
                match: /INSERT INTO favorites/i,
                params: [customerId, 1],
                rows: [favorite]
            },
            commit()
        ]
    });

    assert.equal(response.status, 201);
});

test("favorites rejects duplicate entries", async () => {
    const response = await request({
        method: "POST",
        path: "/api/favorites",
        body: { plant_id: 1 },
        steps: [
            begin(),
            favoritePlantLock(),
            {
                match: /ON CONFLICT \(user_id, plant_id\) DO NOTHING/i,
                params: [customerId, 1],
                rows: []
            },
            rollback()
        ]
    });

    assert.equal(response.status, 409);
});

test("favorites deletes an owned record", async () => {
    const response = await request({
        method: "DELETE",
        path: "/api/favorites/9",
        steps: [{
            match: /DELETE FROM favorites WHERE id = \$1 AND user_id = \$2/i,
            params: [9, customerId],
            rows: [favorite]
        }]
    });

    assert.equal(response.status, 200);
    assert.deepEqual(response.data.favorite, favorite);
});

test("favorites cannot delete another customer's record", async () => {
    const response = await request({
        method: "DELETE",
        path: "/api/favorites/9",
        steps: [{
            match: /DELETE FROM favorites WHERE id = \$1 AND user_id = \$2/i,
            params: [9, customerId],
            rows: []
        }]
    });

    assert.equal(response.status, 404);
});

// ========================================
// 14. DATABASE FAILURE TESTS
// ========================================

test("cart rolls back failed insertion", async () => {
    const response = await request({
        method: "POST",
        path: "/api/cart",
        body: {
            plant_id: 1,
            quantity: 2
        },
        steps: [
            begin(),
            plantLock(),
            existingCart(),
            {
                match: /INSERT INTO cart_items/i,
                error: databaseError()
            },
            rollback()
        ]
    });

    assert.equal(response.status, 500);
    assert.equal(response.releases, 1);
});

test("cart rolls back failed update", async () => {
    const response = await request({
        method: "PUT",
        path: "/api/cart/5",
        body: { quantity: 3 },
        steps: [
            begin(),
            cartLookup(),
            plantLock(),
            ownedCartLock(),
            {
                match: /UPDATE cart_items/i,
                error: databaseError()
            },
            rollback()
        ]
    });

    assert.equal(response.status, 500);
    assert.equal(response.releases, 1);
});

test("favorites rolls back failed insertion", async () => {
    const response = await request({
        method: "POST",
        path: "/api/favorites",
        body: { plant_id: 1 },
        steps: [
            begin(),
            favoritePlantLock(),
            {
                match: /INSERT INTO favorites/i,
                error: databaseError()
            },
            rollback()
        ]
    });

    assert.equal(response.status, 500);
    assert.equal(response.releases, 1);
});

for (const path of ["/api/cart", "/api/favorites"]) {
    test(`${path} handles database connection failure`, async () => {
        const response = await request({
            method: "POST",
            path,
            body: path === "/api/cart"
                ? { plant_id: 1, quantity: 1 }
                : { plant_id: 1 },
            connectError: databaseError()
        });

        assert.equal(response.status, 500);
        assert.equal(response.connections, 1);
        assert.equal(response.releases, 0);
    });
}

for (const path of [
    "/api/cart",
    "/api/cart/pricing",
    "/api/favorites"
]) {
    test(`${path} handles database read failure`, async () => {
        const response = await request({
            path,
            steps: [{
                match: /^SELECT/i,
                error: databaseError()
            }]
        });

        assert.equal(response.status, 500);
    });
}

for (const path of [
    "/api/cart/5",
    "/api/favorites/9"
]) {
    test(`${path} handles database deletion failure`, async () => {
        const response = await request({
            method: "DELETE",
            path,
            steps: [{
                match: /^DELETE/i,
                error: databaseError()
            }]
        });

        assert.equal(response.status, 500);
    });
}
