
"use strict";

const {
    test,
    before,
    after,
    beforeEach
} = require("node:test");

const assert = require("node:assert/strict");
const express = require("express");
const jwt = require("jsonwebtoken");
const { randomBytes } = require("node:crypto");

const lifecycle = require("../utils/orderLifecycle");

const {
    CheckoutError
} = require("../utils/checkoutIdempotency");

const {
    InventoryError
} = require("../utils/inventoryReservation");

// ======================================================
// 1. TEST CONFIGURATION
// ======================================================

const SECRET = randomBytes(64).toString("hex");

const CUSTOMER_ID = 10;

const KEY = "synthetic_checkout_key_001";

const ADDRESS = "Synthetic test shipping address";

const previousSecret = process.env.JWT_SECRET;

const calls = [];

let behaviour;
let server;
let baseUrl;

const order = {
    id: 100,
    total_amount: "1199.00",
    subtotal_amount: "1996.00",
    bundle_discount: "797.00",
    percentage_discount: "0.00",
    shipping_fee: "0.00",
    status: "pending",
    payment_status: "pending",
    inventory_deducted: false,
    shipping_address: ADDRESS,
    reservation_status: "active",
    reserved_at: "2026-12-06T10:00:00.000Z",
    reservation_expires_at:
        "2026-12-06T10:15:00.000Z",
    reservation_released_at: null,
    created_at: "2026-12-06T10:00:00.000Z"
};

const items = [
    {
        id: 1,
        plant_id: 1,
        name: "Test Monstera",
        quantity: 4,
        price: "499.00",
        subtotal: "1996.00"
    }
];

// ======================================================
// 2. MOCK DATABASE AND LIFECYCLE
// ======================================================

const dbPath = require.resolve("../config/db");

const lifecyclePath =
    require.resolve("../utils/orderLifecycle");

const routerPath =
    require.resolve("../routes/orderRoutesV2");

const savedModules = new Map(
    [dbPath, lifecyclePath, routerPath].map(
        path => [path, require.cache[path]]
    )
);

const fakePool = {
    async connect() {
        throw new Error(
            "Unexpected real database connection"
        );
    }
};

require.cache[dbPath] = {
    id: dbPath,
    filename: dbPath,
    loaded: true,
    exports: fakePool
};

require.cache[lifecyclePath] = {
    ...require.cache[lifecyclePath],

    exports: {
        ...lifecycle,

        async runTransaction(pool, operation) {

            assert.equal(pool, fakePool);

            return operation({
                async query(sql, params) {

                    calls.push({
                        operation: "list",
                        sql,
                        params
                    });

                    if (behaviour.error) {
                        throw behaviour.error;
                    }

                    return {
                        rows: behaviour.rows
                    };
                }
            });
        },

        async getOrder(pool, customerId, orderId) {

            assert.equal(pool, fakePool);

            calls.push({
                operation: "get",
                customerId,
                orderId
            });

            if (behaviour.error) {
                throw behaviour.error;
            }

            return { order, items };
        },

        async createOrder(
            pool,
            customerId,
            key,
            body
        ) {

            assert.equal(pool, fakePool);

            calls.push({
                operation: "create",
                customerId,
                key,
                body
            });

            if (behaviour.error) {
                throw behaviour.error;
            }

            return {
                replayed: behaviour.replayed,
                order,
                items
            };
        }
    }
};

delete require.cache[routerPath];

const router = require("../routes/orderRoutesV2");

// ======================================================
// 3. JWT HELPERS
// ======================================================

function createToken(
    overrides = {},
    secret = SECRET
) {

    return jwt.sign(
        {
            id: CUSTOMER_ID,
            email: "customer@example.test",
            type: "customer",
            ...overrides
        },
        secret,
        {
            algorithm: "HS256",
            expiresIn: "1h"
        }
    );
}

// ======================================================
// 4. HTTP REQUEST HELPER
// ======================================================

async function request(
    path = "/",
    options = {}
) {

    const headers = {
        "Content-Type": "application/json"
    };

    if (options.token !== null) {

        headers.Authorization =
            `Bearer ${options.token ?? createToken()}`;
    }

    if (options.key !== null) {

        headers["Idempotency-Key"] =
            options.key ?? KEY;
    }

    Object.assign(
        headers,
        options.headers || {}
    );

    const response = await fetch(
        `${baseUrl}/api/orders${path}`,
        {
            method: options.method || "GET",
            headers,
            body: options.body === undefined
                ? undefined
                : JSON.stringify(options.body)
        }
    );

    return {
        status: response.status,
        headers: response.headers,
        body: await response.json()
    };
}

function checkout(options = {}) {

    return request("/", {
        method: "POST",
        body: {
            shipping_address: ADDRESS
        },
        ...options
    });
}

// ======================================================
// 5. TEST SERVER LIFECYCLE
// ======================================================

before(async () => {

    process.env.JWT_SECRET = SECRET;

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
        `http://127.0.0.1:${server.address().port}`;
});

beforeEach(() => {

    calls.length = 0;

    behaviour = {
        rows: [order],
        replayed: false,
        error: null
    };
});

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

    } finally {

        if (previousSecret === undefined) {

            delete process.env.JWT_SECRET;

        } else {

            process.env.JWT_SECRET =
                previousSecret;
        }

        for (
            const [path, cached]
            of savedModules
        ) {

            if (cached) {

                require.cache[path] = cached;

            } else {

                delete require.cache[path];
            }
        }
    }
});

// ======================================================
// 6. AUTHENTICATION TESTS
// ======================================================

test("A01: rejects missing JWT", async () => {

    const result = await request("/", {
        token: null
    });

    assert.equal(result.status, 401);
    assert.equal(calls.length, 0);
});

test("A02: rejects malformed JWT", async () => {

    const result = await request("/", {
        token: "invalid-token"
    });

    assert.equal(result.status, 401);
    assert.equal(calls.length, 0);
});

test("A03: rejects incorrect JWT signature", async () => {

    const result = await request("/", {
        token: createToken(
            {},
            "incorrect-secret"
        )
    });

    assert.equal(result.status, 401);
    assert.equal(calls.length, 0);
});

test("A04: rejects admin token", async () => {

    const result = await request("/", {
        token: createToken({
            type: "admin"
        })
    });

    assert.equal(result.status, 403);
    assert.equal(calls.length, 0);
});

test("A05: rejects invalid customer ID", async () => {

    const result = await request("/", {
        token: createToken({
            id: -1
        })
    });

    assert.equal(result.status, 401);
    assert.equal(calls.length, 0);
});

test("A06: rejects expired token", async () => {

    const token = jwt.sign(
        {
            id: CUSTOMER_ID,
            email: "customer@example.test",
            type: "customer"
        },
        SECRET,
        {
            algorithm: "HS256",
            expiresIn: -60
        }
    );

    const result = await request("/", {
        token
    });

    assert.equal(result.status, 401);
    assert.equal(calls.length, 0);
});

test("A07: disables caching on auth failure", async () => {

    const result = await request("/", {
        token: null
    });

    assert.equal(
        result.headers.get("cache-control"),
        "no-store"
    );
});

// ======================================================
// 7. ORDER HISTORY TESTS
// ======================================================

test("L01: returns order history array", async () => {

    const result = await request();

    assert.equal(result.status, 200);
    assert.ok(Array.isArray(result.body));
    assert.equal(result.body.length, 1);
    assert.equal(result.body[0].id, 100);
});

test("L02: scopes history to customer", async () => {

    await request();

    assert.equal(calls.length, 1);

    assert.match(
        calls[0].sql,
        /WHERE user_id = \$1/
    );

    assert.equal(
        calls[0].params[0],
        CUSTOMER_ID
    );
});

test("L03: applies default pagination", async () => {

    const result = await request();

    assert.deepEqual(
        calls[0].params,
        [CUSTOMER_ID, 21, 0]
    );

    assert.equal(
        result.headers.get("x-page"),
        "1"
    );

    assert.equal(
        result.headers.get("x-limit"),
        "20"
    );
});

test("L04: applies custom pagination", async () => {

    const result = await request(
        "/?page=3&limit=10"
    );

    assert.equal(result.status, 200);

    assert.deepEqual(
        calls[0].params,
        [CUSTOMER_ID, 11, 20]
    );
});

test("L05: detects additional pages", async () => {

    behaviour.rows = Array.from(
        { length: 21 },
        (_, index) => ({
            ...order,
            id: index + 1
        })
    );

    const result = await request();

    assert.equal(result.body.length, 20);

    assert.equal(
        result.headers.get("x-has-more"),
        "true"
    );
});

test("L06: detects final page", async () => {

    const result = await request();

    assert.equal(
        result.headers.get("x-has-more"),
        "false"
    );
});

test("L07: returns empty history", async () => {

    behaviour.rows = [];

    const result = await request();

    assert.equal(result.status, 200);
    assert.deepEqual(result.body, []);
});

test("L08: excludes internal order fields", async () => {

    behaviour.rows = [{
        ...order,
        user_id: CUSTOMER_ID,
        idempotency_key: KEY,
        checkout_fingerprint: "private",
        razorpay_signature: "private"
    }];

    const result = await request();

    for (const field of [
        "user_id",
        "idempotency_key",
        "checkout_fingerprint",
        "razorpay_signature"
    ]) {

        assert.equal(
            Object.hasOwn(result.body[0], field),
            false
        );
    }
});

const invalidPagination = [
    "page=0",
    "page=-1",
    "page=1.5",
    "page=abc",
    "page=",
    "limit=0",
    "limit=-1",
    "limit=101",
    "limit=1.5",
    "limit=abc",
    "page=1000000&limit=100",
    "page=1&page=2",
    "limit=10&limit=20"
];

for (
    const [index, query]
    of invalidPagination.entries()
) {

    test(
        `L09.${index + 1}: rejects invalid pagination`,
        async () => {

            const result =
                await request(`/?${query}`);

            assert.equal(result.status, 400);

            assert.equal(
                result.body.code,
                "INVALID_PAGINATION"
            );

            assert.equal(calls.length, 0);
        }
    );
}

// ======================================================
// 8. ORDER DETAILS TESTS
// ======================================================

test("D01: retrieves owned order", async () => {

    const result = await request("/100");

    assert.equal(result.status, 200);

    assert.deepEqual(
        result.body,
        { order, items }
    );
});

test("D02: passes authenticated ownership", async () => {

    await request("/100");

    assert.deepEqual(
        calls[0],
        {
            operation: "get",
            customerId: CUSTOMER_ID,
            orderId: 100
        }
    );
});

test("D03: rejects missing or foreign order", async () => {

    behaviour.error = new lifecycle.OrderError(
        "ORDER_NOT_FOUND",
        "Private database information",
        404
    );

    const result = await request("/999");

    assert.equal(result.status, 404);

    assert.equal(
        result.body.code,
        "ORDER_NOT_FOUND"
    );

    assert.equal(
        result.body.message,
        "Order not found."
    );
});

const invalidIds = [
    "0",
    "-1",
    "1.5",
    "abc",
    "2147483648",
    "1e2",
    "0x10",
    "1 OR 1=1",
    "1;DROP TABLE orders"
];

for (
    const [index, id]
    of invalidIds.entries()
) {

    test(
        `D04.${index + 1}: rejects invalid order ID`,
        async () => {

            const result = await request(
                `/${encodeURIComponent(id)}`
            );

            assert.equal(result.status, 400);
            assert.equal(calls.length, 0);
        }
    );
}

// ======================================================
// 9. CHECKOUT SUCCESS TESTS
// ======================================================

test("C01: creates new reserved order", async () => {

    const result = await checkout();

    assert.equal(result.status, 201);
    assert.equal(result.body.replayed, false);
    assert.equal(result.body.order.id, 100);

    assert.deepEqual(
        result.body.items,
        items
    );
});

test("C02: forwards trusted customer identity", async () => {

    await checkout();

    assert.deepEqual(
        calls[0],
        {
            operation: "create",
            customerId: CUSTOMER_ID,
            key: KEY,
            body: {
                shipping_address: ADDRESS
            }
        }
    );
});

test("C03: returns existing checkout replay", async () => {

    behaviour.replayed = true;

    const result = await checkout();

    assert.equal(result.status, 200);
    assert.equal(result.body.replayed, true);
    assert.equal(result.body.order.id, 100);
});

test("C04: normalizes shipping address", async () => {

    const result = await checkout({
        body: {
            shipping_address:
                "  Test address\r\nLucknow  "
        }
    });

    assert.equal(result.status, 201);

    assert.equal(
        calls[0].body.shipping_address,
        "Test address\nLucknow"
    );
});

test("C05: returns no-store cache policy", async () => {

    const result = await checkout();

    assert.equal(
        result.headers.get("cache-control"),
        "no-store"
    );
});

// ======================================================
// 10. CHECKOUT VALIDATION TESTS
// ======================================================

const invalidKeys = [
    null,
    "",
    "short",
    "a".repeat(101),
    "invalid key with spaces",
    "invalid/key/123456789",
    "invalid,key,123456789"
];

for (
    const [index, key]
    of invalidKeys.entries()
) {

    test(
        `V01.${index + 1}: rejects invalid checkout key`,
        async () => {

            const result = await checkout({
                key
            });

            assert.equal(result.status, 400);

            assert.equal(
                result.body.code,
                "INVALID_IDEMPOTENCY_KEY"
            );

            assert.equal(calls.length, 0);
        }
    );
}

test("V02: rejects duplicate checkout headers", async () => {

    const result = await checkout({
        headers: {
            "Idempotency-Key": [
                KEY,
                KEY
            ]
        }
    });

    assert.equal(result.status, 400);
    assert.equal(calls.length, 0);
});

const invalidBodies = [
    {},
    [],
    { shipping_address: "" },
    { shipping_address: "   " },
    { shipping_address: 123 },
    { shipping_address: null },
    { shipping_address: {} },
    { shipping_address: "a".repeat(2001) },
    { shipping_address: "abc\u0000def" },
    {
        shipping_address: ADDRESS,
        total_amount: 1
    },
    {
        shipping_address: ADDRESS,
        user_id: 999
    },
    {
        shipping_address: ADDRESS,
        payment_status: "paid"
    },
    {
        shipping_address: ADDRESS,
        items: []
    }
];

for (
    const [index, body]
    of invalidBodies.entries()
) {

    test(
        `V03.${index + 1}: rejects invalid checkout body`,
        async () => {

            const result = await checkout({
                body
            });

            assert.equal(result.status, 400);
            assert.equal(calls.length, 0);
        }
    );
}

// ======================================================
// 11. BUSINESS ERROR MAPPING
// ======================================================

const businessErrors = [
    [
        new lifecycle.OrderError(
            "EMPTY_CART",
            "Private message",
            400
        ),
        400,
        "EMPTY_CART"
    ],
    [
        new lifecycle.OrderError(
            "PENDING_CHECKOUT_EXISTS",
            "Private message",
            409
        ),
        409,
        "PENDING_CHECKOUT_EXISTS"
    ],
    [
        new lifecycle.OrderError(
            "CART_CHANGED",
            "Private message",
            409
        ),
        409,
        "CART_CHANGED"
    ],
    [
        new CheckoutError(
            "IDEMPOTENCY_CONFLICT",
            "Private message",
            409
        ),
        409,
        "IDEMPOTENCY_CONFLICT"
    ],
    ...[
        "PLANT_NOT_FOUND",
        "PLANT_UNAVAILABLE",
        "INSUFFICIENT_STOCK",
        "RESERVATION_FAILED"
    ].map(code => [
        new InventoryError(
            code,
            "Private message",
            {
                private_data: "Never expose"
            }
        ),
        409,
        code
    ])
];

for (
    const [error, status, code]
    of businessErrors
) {

    test(
        `E01: safely maps ${code}`,
        async () => {

            behaviour.error = error;

            const result = await checkout();

            assert.equal(result.status, status);
            assert.equal(result.body.code, code);

            assert.doesNotMatch(
                JSON.stringify(result.body),
                /Private message|Never expose/
            );

            assert.equal(
                Object.hasOwn(result.body, "details"),
                false
            );
        }
    );
}

// ======================================================
// 12. DATABASE FAILURE TESTS
// ======================================================

const temporaryCodes = [
    "40001",
    "40P01",
    "55P03",
    "57014",
    "53300",
    "57P01",
    "57P02",
    "57P03",
    "08006",
    "ECONNREFUSED",
    "ECONNRESET",
    "ETIMEDOUT",
    "EPIPE"
];

for (const code of temporaryCodes) {

    test(
        `E02: maps ${code} to HTTP 503`,
        async () => {

            behaviour.error = Object.assign(
                new Error("Private database details"),
                { code }
            );

            const result = await checkout();

            assert.equal(result.status, 503);

            assert.equal(
                result.body.code,
                "ORDER_SERVICE_UNAVAILABLE"
            );

            assert.doesNotMatch(
                JSON.stringify(result.body),
                /Private database details/
            );
        }
    );
}

test("E03: sanitizes unexpected internal errors", async () => {

    behaviour.error = new Error(
        "Sensitive internal database information"
    );

    const result = await checkout();

    assert.equal(result.status, 500);

    assert.equal(
        result.body.code,
        "INTERNAL_ORDER_ERROR"
    );

    assert.doesNotMatch(
        JSON.stringify(result.body),
        /Sensitive internal/
    );
});

test("E04: sanitizes internal inventory errors", async () => {

    behaviour.error = new InventoryError(
        "INVALID_INVENTORY",
        "Private inventory state"
    );

    const result = await checkout();

    assert.equal(result.status, 500);

    assert.equal(
        result.body.code,
        "INTERNAL_ORDER_ERROR"
    );
});

test("E05: sanitizes order history failure", async () => {

    behaviour.error = new Error(
        "Private query information"
    );

    const result = await request();

    assert.equal(result.status, 500);

    assert.equal(
        result.body.code,
        "INTERNAL_ORDER_ERROR"
    );
});

test("E06: sanitizes order details failure", async () => {

    behaviour.error = new Error(
        "Private order information"
    );

    const result = await request("/100");

    assert.equal(result.status, 500);

    assert.equal(
        result.body.code,
        "INTERNAL_ORDER_ERROR"
    );
});

test("E07: rejects spoofed business error", async () => {

    behaviour.error = Object.assign(
        new Error("Untrusted error"),
        {
            code: "ORDER_NOT_FOUND",
            status: 404
        }
    );

    const result = await checkout();

    assert.equal(result.status, 500);

    assert.equal(
        result.body.code,
        "INTERNAL_ORDER_ERROR"
    );
});
