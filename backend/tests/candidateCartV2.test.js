"use strict";

const {
    test,
    before,
    after
} = require("node:test");

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const jwt = require("jsonwebtoken");

const {
    createCandidateApp
} = require("./helpers/createCandidateApp");

const SECRET =
    crypto.randomBytes(64).toString("hex");

const originalEnv = {
    NODE_ENV: process.env.NODE_ENV,
    JWT_SECRET: process.env.JWT_SECRET
};

const dbPath = require.resolve("../config/db");

const routerPath =
    require.resolve("../routes/cartRoutesV2");

let server;
let baseUrl;

let queryCalls = [];
let connectCalls = 0;

// ==================================================
// 1. FAIL-CLOSED MOCK DATABASE
// ==================================================

const mockPool = {

    async query(sql, params) {

        queryCalls.push({
            sql: String(sql),
            params
        });

        // Only allow read-only cart queries
        // during this integration phase.

        if (!/^\s*SELECT\b/i.test(String(sql))) {
            throw new Error(
                "Unexpected database operation"
            );
        }

        if (
            !/\bcart_items\b/i.test(String(sql))
        ) {
            throw new Error(
                "Unexpected database table"
            );
        }

        return {
            rows: [],
            rowCount: 0
        };
    },

    async connect() {

        connectCalls++;

        throw new Error(
            "Transactions disabled in this phase"
        );
    }
};

// ==================================================
// 2. SYNTHETIC CUSTOMER JWT
// ==================================================

function token(id = 1, type = "customer") {

    return jwt.sign(
        {
            id,
            email: `customer-${id}@example.test`,
            type
        },
        SECRET,
        {
            algorithm: "HS256",
            expiresIn: "5m"
        }
    );
}

// ==================================================
// 3. ISOLATED APPLICATION
// ==================================================

before(async () => {

    process.env.NODE_ENV = "test";
    process.env.JWT_SECRET = SECRET;

    assert.equal(
        require.cache[dbPath],
        undefined,
        "Real database module already loaded"
    );

    assert.equal(
        require.cache[routerPath],
        undefined,
        "Cart router already loaded"
    );

    // Substitute the pool BEFORE importing
    // the actual candidate router.

    require.cache[dbPath] = {
        id: dbPath,
        filename: dbPath,
        loaded: true,
        exports: mockPool
    };

    const cartRouter =
        require("../routes/cartRoutesV2");

    assert.equal(
        typeof cartRouter,
        "function"
    );

    const app = createCandidateApp({
        routers: {
            cart: cartRouter
        }
    });

    await new Promise((resolve, reject) => {

        server = app.listen(0, "127.0.0.1");

        server.once("listening", resolve);
        server.once("error", reject);
    });

    baseUrl =
        `http://127.0.0.1:${server.address().port}`;
});

// ==================================================
// 4. CLEANUP
// ==================================================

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

        delete require.cache[routerPath];
        delete require.cache[dbPath];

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
// 5. HTTP REQUEST HELPER
// ==================================================

async function request(
    path = "/api/cart",
    options = {},
    authorization
) {

    const headers = {
        ...options.headers
    };

    if (authorization !== undefined) {
        headers.Authorization = authorization;
    }

    return fetch(`${baseUrl}${path}`, {
        ...options,
        headers,
        signal: AbortSignal.timeout(5000)
    });
}

// ==================================================
// 6. AUTHENTICATION TESTS
// ==================================================

const protectedEndpoints = [
    ["GET", "/api/cart"],
    ["GET", "/api/cart/pricing"],
    ["POST", "/api/cart"],
    ["PUT", "/api/cart/1"],
    ["DELETE", "/api/cart/1"]
];

for (const [method, path] of protectedEndpoints) {

    test(`${method} ${path} rejects missing JWT`,
        async () => {

            const beforeQueries = queryCalls.length;
            const beforeConnections = connectCalls;

            const response = await request(
                path,
                { method }
            );

            assert.equal(response.status, 401);

            assert.equal(
                queryCalls.length,
                beforeQueries
            );

            assert.equal(
                connectCalls,
                beforeConnections
            );
        }
    );
}

test("Reject malformed JWT before database access",
    async () => {

        const beforeQueries = queryCalls.length;

        const response = await request(
            "/api/cart",
            {},
            "Bearer invalid.jwt.token"
        );

        assert.equal(response.status, 401);

        assert.equal(
            queryCalls.length,
            beforeQueries
        );
    }
);

test("Reject admin token on customer cart",
    async () => {

        const beforeQueries = queryCalls.length;

        const response = await request(
            "/api/cart",
            {},
            `Bearer ${token(1, "admin")}`
        );

        assert.equal(response.status, 403);

        assert.equal(
            queryCalls.length,
            beforeQueries
        );
    }
);

// ==================================================
// 7. ACTUAL CART READ CONTRACT
// ==================================================

test("Authenticated customer receives empty cart array",
    async () => {

        const response = await request(
            "/api/cart",
            {},
            `Bearer ${token(1)}`
        );

        assert.equal(response.status, 200);

        assert.deepEqual(
            await response.json(),
            []
        );
    }
);

test("Cart query uses authenticated customer ID",
    async () => {

        const beforeQueries = queryCalls.length;

        const response = await request(
            "/api/cart?user_id=999",
            {},
            `Bearer ${token(2)}`
        );

        assert.equal(response.status, 200);

        const queries =
            queryCalls.slice(beforeQueries);

        assert.equal(queries.length, 1);

        assert.deepEqual(
            queries[0].params,
            [2]
        );

        assert.match(
            queries[0].sql,
            /\$1/
        );
    }
);

test("Cart query includes reservation-aware inventory",
    async () => {

        const response = await request(
            "/api/cart",
            {},
            `Bearer ${token(1)}`
        );

        assert.equal(response.status, 200);

        const last =
            queryCalls[queryCalls.length - 1];

        assert.match(
            last.sql,
            /reserved_stock/i
        );

        assert.match(
            last.sql,
            /available_stock/i
        );
    }
);

// ==================================================
// 8. INVALID REQUEST PROTECTION
// ==================================================

const invalidBodies = [
    {},
    { plant_id: 0, quantity: 1 },
    { plant_id: 1, quantity: 0 },
    { plant_id: 1, quantity: -1 },
    { plant_id: 1, quantity: 1.5 },
    { plant_id: 1, quantity: 2147483648 },
    { plant_id: 1, quantity: 1, user_id: 999 },
    { plant_id: 1, quantity: 1, stock: 999 }
];

for (const [index, body] of invalidBodies.entries()) {

    test(`Reject invalid cart body ${index + 1}`,
        async () => {

            const beforeQueries = queryCalls.length;
            const beforeConnections = connectCalls;

            const response = await request(
                "/api/cart",
                {
                    method: "POST",
                    headers: {
                        "Content-Type":
                            "application/json"
                    },
                    body: JSON.stringify(body)
                },
                `Bearer ${token()}`
            );

            assert.equal(response.status, 400);

            assert.equal(
                queryCalls.length,
                beforeQueries
            );

            assert.equal(
                connectCalls,
                beforeConnections
            );
        }
    );
}

for (const method of ["PUT", "DELETE"]) {

    test(`${method} rejects invalid cart item ID`,
        async () => {

            const beforeQueries = queryCalls.length;
            const beforeConnections = connectCalls;

            const response = await request(
                "/api/cart/invalid",
                {
                    method,
                    headers: {
                        "Content-Type":
                            "application/json"
                    },
                    body: JSON.stringify({
                        quantity: 1
                    })
                },
                `Bearer ${token()}`
            );

            assert.equal(response.status, 400);

            assert.equal(
                queryCalls.length,
                beforeQueries
            );

            assert.equal(
                connectCalls,
                beforeConnections
            );
        }
    );
}

// ==================================================
// 9. FINAL SAFETY ASSERTION
// ==================================================

test("No database transaction connections opened",
    () => {

        assert.equal(connectCalls, 0);

        assert.equal(
            require.cache[dbPath].exports,
            mockPool
        );
    }
);