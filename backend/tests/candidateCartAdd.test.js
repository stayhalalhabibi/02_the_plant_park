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

test("01 - Add new plant", async () => {

    const response = await add({
        plant_id: 1,
        quantity: 2
    });

    assert.equal(response.status, 201);

    assert.equal(
        response.body.cartItem.quantity,
        2
    );

    assert.equal(
        response.body.cartItem.user_id,
        1
    );

    assert.equal(
        carts.get("1:1").quantity,
        2
    );

    assertCommitted();
});

test("02 - Increment existing cart item",
    async () => {

        const original = seedCart(1, 1, 2);

        const response = await add({
            plant_id: 1,
            quantity: 3
        });

        assert.equal(response.status, 201);

        assert.equal(
            response.body.cartItem.id,
            original.id
        );

        assert.equal(
            response.body.cartItem.quantity,
            5
        );

        assert.equal(carts.size, 1);

        assertCommitted();
    }
);

test("03 - Add exactly available stock",
    async () => {

        const response = await add({
            plant_id: 1,
            quantity: 7
        });

        assert.equal(response.status, 201);

        assert.equal(
            carts.get("1:1").quantity,
            7
        );

        assertCommitted();
    }
);

test("04 - Existing plus requested equals availability",
    async () => {

        seedCart(1, 1, 4);

        const response = await add({
            plant_id: 1,
            quantity: 3
        });

        assert.equal(response.status, 201);

        assert.equal(
            carts.get("1:1").quantity,
            7
        );

        assertCommitted();
    }
);

test("05 - Cart addition does not reserve inventory",
    async () => {

        const original =
            structuredClone([...plants.entries()]);

        const response = await add({
            plant_id: 1,
            quantity: 5
        });

        assert.equal(response.status, 201);

        assert.deepEqual(
            [...plants.entries()],
            original
        );

        assertCommitted();
    }
);

// ==================================================
// 7. INVENTORY REJECTION TESTS
// ==================================================

test("06 - Nonexistent plant", async () => {

    await assertRejected({
        plant_id: 999,
        quantity: 1
    }, 404);
});

test("07 - Archived plant", async () => {

    await assertRejected({
        plant_id: 3,
        quantity: 1
    }, 409);
});

test("08 - Out-of-stock plant", async () => {

    await assertRejected({
        plant_id: 2,
        quantity: 1
    }, 409);
});

test("09 - Fully reserved plant", async () => {

    const body = await assertRejected({
        plant_id: 4,
        quantity: 1
    }, 409);

    assert.equal(body.available_stock, 0);
});

test("10 - Quantity exceeds available stock",
    async () => {

        const body = await assertRejected({
            plant_id: 1,
            quantity: 8
        }, 409);

        assert.equal(body.available_stock, 7);
        assert.equal(body.cart_quantity, 0);
    }
);

test("11 - Existing quantity exceeds availability",
    async () => {

        seedCart(1, 1, 5);

        const body = await assertRejected({
            plant_id: 1,
            quantity: 3
        }, 409);

        assert.equal(body.available_stock, 7);
        assert.equal(body.cart_quantity, 5);
    }
);

test("12 - Integer quantity overflow", async () => {

    plants.get(1).stock = 2147483647;
    plants.get(1).reserved_stock = 0;

    seedCart(1, 1, 2147483647);

    await assertRejected({
        plant_id: 1,
        quantity: 1
    }, 400);
});

test("13 - Invalid stored inventory", async () => {

    plants.get(1).reserved_stock = 11;

    await assertRejected({
        plant_id: 1,
        quantity: 1
    }, 500);
});

// ==================================================
// 8. CUSTOMER ISOLATION
// ==================================================

test("14 - Preserve another customer's cart",
    async () => {

        const other = seedCart(2, 1, 4);

        const response = await add({
            plant_id: 1,
            quantity: 2
        }, 1);

        assert.equal(response.status, 201);

        assert.deepEqual(
            carts.get("2:1"),
            other
        );

        assert.equal(
            carts.get("1:1").quantity,
            2
        );

        assertCommitted();
    }
);

test("15 - Customer identity forwarded to SQL",
    async () => {

        const response = await add({
            plant_id: 1,
            quantity: 2
        }, 2);

        assert.equal(response.status, 201);

        const insert = sqlEvents().find(
            event =>
                /^INSERT INTO public\.cart_items/i
                    .test(event.sql)
        );

        assert.deepEqual(
            insert.params,
            [2, 1, 2]
        );

        assert.equal(
            response.body.cartItem.user_id,
            2
        );
    }
);

// ==================================================
// 9. LOCK ORDER
// ==================================================

test("16 - Advisory lock precedes plant and cart locks",
    async () => {

        const response = await add({
            plant_id: 1,
            quantity: 2
        }, 2);

        assert.equal(response.status, 201);

        const queries = sqlEvents();

        const advisory = queries.findIndex(
            event =>
                /pg_advisory_xact_lock/i
                    .test(event.sql)
        );

        const plant = queries.findIndex(
            event =>
                /FROM public\.plants/i
                    .test(event.sql)
        );

        const cart = queries.findIndex(
            event =>
                /^SELECT\b/i.test(event.sql) &&
                /FROM public\.cart_items/i
                    .test(event.sql)
        );

        const insert = queries.findIndex(
            event =>
                /^INSERT INTO public\.cart_items/i
                    .test(event.sql)
        );

        assert.ok(advisory > 0);
        assert.ok(plant > advisory);
        assert.ok(cart > plant);
        assert.ok(insert > cart);

        assert.match(
            queries[advisory].sql,
            /pg_advisory_xact_lock/i
        );

        // Customer ID must be part of lock key.

        assert.equal(
            queries[advisory].params.at(-1),
            2
        );

        assertCommitted();
    }
);

// ==================================================
// 10. INVALID REQUESTS
// ==================================================

const invalidBodies = [
    {},
    { plant_id: 0, quantity: 1 },
    { plant_id: -1, quantity: 1 },
    { plant_id: 1, quantity: 0 },
    { plant_id: 1, quantity: -1 },
    { plant_id: 1, quantity: 1.5 },
    { plant_id: 1, quantity: 2147483648 },
    { plant_id: 1, quantity: true },
    { plant_id: 1, quantity: null },
    { plant_id: 1, quantity: 1, user_id: 2 }
];

for (const [index, body]
    of invalidBodies.entries()) {

    test(`Invalid request ${index + 1}`,
        async () => {

            const original = snapshot();

            const response = await add(body);

            assert.equal(
                response.status,
                400
            );

            assert.equal(events.length, 0);

            assert.deepEqual(
                snapshot(),
                original
            );
        }
    );
}

test("Reject unauthenticated add-to-cart",
    async () => {

        const response = await add(
            {
                plant_id: 1,
                quantity: 1
            },
            1,
            false
        );

        assert.equal(response.status, 401);
        assert.equal(events.length, 0);
    }
);

// ==================================================
// 11. TRANSACTION FAILURE INJECTION
// ==================================================

for (const stage of [
    "advisory",
    "plant",
    "cart",
    "insert",
    "missing-return",
    "commit"
]) {

    test(`Rollback after ${stage} failure`,
        async () => {

            seedCart(1, 1, 2);

            const original = snapshot();

            failure = stage;

            const response = await add({
                plant_id: 1,
                quantity: 2
            });

            assert.equal(
                response.status,
                500
            );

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

// ==================================================
// 12. RECOVERY
// ==================================================

test("Successful retry after rolled-back mutation",
    async () => {

        seedCart(1, 1, 2);

        failure = "missing-return";

        const failed = await add({
            plant_id: 1,
            quantity: 2
        });

        assert.equal(failed.status, 500);

        assert.equal(
            carts.get("1:1").quantity,
            2
        );

        failure = null;
        events = [];

        const recovered = await add({
            plant_id: 1,
            quantity: 2
        });

        assert.equal(
            recovered.status,
            201
        );

        assert.equal(
            carts.get("1:1").quantity,
            4
        );

        assertCommitted();
    }
);

test("Mock database remains isolated", () => {

    assert.equal(
        require.cache[dbPath].exports,
        mockPool
    );

    assert.equal(activeConnections, 0);
});