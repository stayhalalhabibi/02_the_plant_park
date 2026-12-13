"use strict";

const {
    test,
    before,
    after
} = require("node:test");

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const express = require("express");
const jwt = require("jsonwebtoken");

const {
    createCandidateApp
} = require("./helpers/createCandidateApp");

// ==================================================
// 1. SYNTHETIC TEST SECRETS
// ==================================================

const CUSTOMER_SECRET =
    crypto.randomBytes(64).toString("hex");

const ADMIN_SECRET =
    crypto.randomBytes(64).toString("hex");

const OTHER_SECRET =
    crypto.randomBytes(64).toString("hex");

const originalEnv = {};

for (const key of [
    "NODE_ENV",
    "JWT_SECRET",
    "ADMIN_JWT_SECRET"
]) {
    originalEnv[key] = process.env[key];
}

let server;
let baseUrl;
let protectedCalls = 0;

// ==================================================
// 2. TOKEN FACTORY
// ==================================================

function customerToken(
    overrides = {},
    secret = CUSTOMER_SECRET,
    options = {}
) {
    return jwt.sign(
        {
            id: 1,
            email: "customer@example.test",
            type: "customer",
            ...overrides
        },
        secret,
        {
            algorithm: "HS256",
            expiresIn: "5m",
            ...options
        }
    );
}

// ==================================================
// 3. ISOLATED APPLICATION
// ==================================================

before(async () => {

    process.env.NODE_ENV = "test";
    process.env.JWT_SECRET = CUSTOMER_SECRET;
    process.env.ADMIN_JWT_SECRET = ADMIN_SECRET;

    const authMiddleware =
        require("../middleware/authMiddleware");

    assert.equal(
        typeof authMiddleware,
        "function",
        "Unexpected authentication middleware export"
    );

    const cart = express.Router();

    cart.use(authMiddleware);

    cart.get("/", (req, res) => {

        protectedCalls++;

        res.json({
            user: req.user
        });
    });

    const orders = express.Router();

    orders.use(authMiddleware);

    orders.post("/", (req, res) => {

        protectedCalls++;

        res.status(201).json({
            customerId: req.user.id,
            idempotencyKey:
                req.get("Idempotency-Key")
        });
    });

    const payments = express.Router();

    payments.use(authMiddleware);

    payments.post("/create-order", (req, res) => {

        protectedCalls++;

        res.json({
            customerId: req.user.id,
            simulated: true
        });
    });

    const app = createCandidateApp({
        routers: {
            cart,
            orders,
            payments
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
// 5. REQUEST HELPERS
// ==================================================

async function request(
    authorization,
    path = "/api/cart",
    options = {}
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

async function assertRejected(
    authorization,
    expectedStatuses = [401, 403]
) {

    const beforeCalls = protectedCalls;

    const response = await request(authorization);

    assert.ok(
        expectedStatuses.includes(response.status),
        `Unexpected status: ${response.status}`
    );

    assert.equal(protectedCalls, beforeCalls);

    const body = await response.text();

    assert.ok(body.length > 0);

    assert.ok(!body.includes(CUSTOMER_SECRET));
    assert.ok(!body.includes(ADMIN_SECRET));
    assert.ok(!body.includes(OTHER_SECRET));
}

// ==================================================
// 6. VALID AUTHENTICATION
// ==================================================

test("01 - Valid customer JWT", async () => {

    const response = await request(
        `Bearer ${customerToken()}`
    );

    assert.equal(response.status, 200);

    assert.deepEqual(
        (await response.json()).user,
        {
            id: 1,
            email: "customer@example.test",
            type: "customer"
        }
    );
});

test("02 - Second customer identity", async () => {

    const response = await request(
        `Bearer ${customerToken({
            id: 2,
            email: "customer-b@example.test"
        })}`
    );

    assert.equal(response.status, 200);

    assert.equal(
        (await response.json()).user.id,
        2
    );
});

test("03 - Extra claims are not trusted", async () => {

    const response = await request(
        `Bearer ${customerToken({
            role: "owner",
            isAdmin: true
        })}`
    );

    assert.equal(response.status, 200);

    const { user } = await response.json();

    assert.equal(user.role, undefined);
    assert.equal(user.isAdmin, undefined);
});

// ==================================================
// 7. INVALID AUTHENTICATION
// ==================================================

test("04 - Missing authorization", async () => {
    await assertRejected(undefined, [401]);
});

test("05 - Empty authorization", async () => {
    await assertRejected("");
});

test("06 - Incorrect authentication scheme", async () => {
    await assertRejected(
        `Basic ${customerToken()}`
    );
});

test("07 - Missing bearer token", async () => {
    await assertRejected("Bearer");
});

test("08 - Malformed JWT", async () => {
    await assertRejected(
        "Bearer invalid.jwt.token",
        [401]
    );
});

test("09 - Incorrect signature", async () => {
    await assertRejected(
        `Bearer ${customerToken({}, OTHER_SECRET)}`,
        [401]
    );
});

test("10 - Expired JWT", async () => {
    await assertRejected(
        `Bearer ${customerToken(
            {},
            CUSTOMER_SECRET,
            { expiresIn: -60 }
        )}`,
        [401]
    );
});

test("11 - Future not-before claim", async () => {
    await assertRejected(
        `Bearer ${customerToken(
            {},
            CUSTOMER_SECRET,
            { notBefore: "10m" }
        )}`
    );
});

test("12 - Unsupported HS512 algorithm", async () => {
    await assertRejected(
        `Bearer ${customerToken(
            {},
            CUSTOMER_SECRET,
            { algorithm: "HS512" }
        )}`
    );
});

test("13 - Missing expiration claim", async () => {

    const token = jwt.sign(
        {
            id: 1,
            email: "customer@example.test",
            type: "customer"
        },
        CUSTOMER_SECRET,
        { algorithm: "HS256" }
    );

    await assertRejected(`Bearer ${token}`);
});

// ==================================================
// 8. CUSTOMER / ADMIN SEPARATION
// ==================================================

test("14 - Genuine admin token rejected", async () => {

    const token = jwt.sign(
        {
            adminId: "1",
            type: "admin",
            tokenVersion: 0
        },
        ADMIN_SECRET,
        {
            algorithm: "HS256",
            expiresIn: "5m"
        }
    );

    await assertRejected(`Bearer ${token}`);
});

test("15 - Admin type with customer signature", async () => {

    await assertRejected(
        `Bearer ${customerToken({
            type: "admin"
        })}`,
        [403]
    );
});

test("16 - Missing customer type", async () => {

    const token = jwt.sign(
        {
            id: 1,
            email: "customer@example.test"
        },
        CUSTOMER_SECRET,
        {
            algorithm: "HS256",
            expiresIn: "5m"
        }
    );

    await assertRejected(`Bearer ${token}`);
});

// ==================================================
// 9. CUSTOMER IDENTITY VALIDATION
// ==================================================

const invalidIds = [
    ["zero", 0],
    ["negative", -1],
    ["decimal", 1.5],
    ["string", "1"],
    ["null", null],
    ["boolean", true],
    ["overflow", 2147483648]
];

for (const [name, id] of invalidIds) {

    test(`Reject invalid customer ID: ${name}`,
        async () => {

            await assertRejected(
                `Bearer ${customerToken({ id })}`
            );
        }
    );
}

const invalidEmails = [
    ["null", null],
    ["empty", ""],
    ["number", 123]
];

for (const [name, email] of invalidEmails) {

    test(`Reject invalid customer email: ${name}`,
        async () => {

            await assertRejected(
                `Bearer ${customerToken({ email })}`
            );
        }
    );
}

// ==================================================
// 10. PROTECTED API CONTRACT
// ==================================================

test("Checkout rejects missing authentication",
    async () => {

        const beforeCalls = protectedCalls;

        const response = await request(
            undefined,
            "/api/orders",
            {
                method: "POST"
            }
        );

        assert.equal(response.status, 401);
        assert.equal(protectedCalls, beforeCalls);
    }
);

test("Checkout forwards authenticated identity",
    async () => {

        const response = await request(
            `Bearer ${customerToken()}`,
            "/api/orders",
            {
                method: "POST",
                headers: {
                    "Content-Type":
                        "application/json",
                    "Idempotency-Key":
                        "synthetic_checkout_key_001"
                },
                body: JSON.stringify({
                    user_id: 999,
                    shipping_address:
                        "Synthetic test address"
                })
            }
        );

        assert.equal(response.status, 201);

        assert.deepEqual(
            await response.json(),
            {
                customerId: 1,
                idempotencyKey:
                    "synthetic_checkout_key_001"
            }
        );
    }
);

test("Payment rejects missing authentication",
    async () => {

        const beforeCalls = protectedCalls;

        const response = await request(
            undefined,
            "/api/payments/create-order",
            {
                method: "POST"
            }
        );

        assert.equal(response.status, 401);
        assert.equal(protectedCalls, beforeCalls);
    }
);

test("Payment forwards authenticated identity",
    async () => {

        const response = await request(
            `Bearer ${customerToken()}`,
            "/api/payments/create-order",
            {
                method: "POST"
            }
        );

        assert.equal(response.status, 200);

        assert.deepEqual(
            await response.json(),
            {
                customerId: 1,
                simulated: true
            }
        );
    }
);