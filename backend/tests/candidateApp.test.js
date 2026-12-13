"use strict";

const {
    test,
    before,
    after
} = require("node:test");

const assert = require("node:assert/strict");
const express = require("express");

const {
    createCandidateApp
} = require("./helpers/createCandidateApp");

const originalNodeEnv = process.env.NODE_ENV;

let server;
let baseUrl;

before(async () => {

    process.env.NODE_ENV = "test";

    const cart = express.Router();
    const orders = express.Router();
    const payments = express.Router();

    cart.get("/", (req, res) => {
        res.json([]);
    });

    cart.post("/", (req, res) => {
        res.status(201).json({
            received: req.body
        });
    });

    orders.get("/", (req, res) => {
        res.set("X-Page", "1");
        res.set("X-Limit", "20");
        res.set("X-Has-More", "false");

        res.json([]);
    });

    orders.post("/", (req, res) => {
        res.status(201).json({
            key: req.get("Idempotency-Key")
        });
    });

    payments.post("/create-order", (req, res) => {
        res.json({
            simulated: true,
            providerCalled: false
        });
    });

    payments.post("/verify-payment", async () => {
        throw new Error("SYNTHETIC_PRIVATE_ERROR");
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
        if (originalNodeEnv === undefined) {
            delete process.env.NODE_ENV;
        } else {
            process.env.NODE_ENV = originalNodeEnv;
        }
    }
});

test("01 - Reject non-test environment", () => {

    process.env.NODE_ENV = "production";

    try {
        assert.throws(
            () => createCandidateApp(),
            /NODE_ENV=test/
        );
    } finally {
        process.env.NODE_ENV = "test";
    }
});

test("02 - Reject unknown router", () => {
    assert.throws(() => createCandidateApp({
        routers: {
            unknown: express.Router()
        }
    }));
});

test("03 - Reject invalid router", () => {
    assert.throws(() => createCandidateApp({
        routers: {
            cart: "invalid"
        }
    }));
});

test("04 - Reject wildcard origin", () => {
    assert.throws(() => createCandidateApp({
        allowedOrigins: ["*"]
    }));
});

test("05 - Reject empty origin list", () => {
    assert.throws(() => createCandidateApp({
        allowedOrigins: []
    }));
});

test("06 - Reject origin containing path", () => {
    assert.throws(() => createCandidateApp({
        allowedOrigins: [
            "https://example.test/path"
        ]
    }));
});

test("07 - Factory does not start listener", () => {

    const app = createCandidateApp();

    assert.equal(typeof app, "function");
    assert.equal(typeof app.listen, "function");
});

test("08 - Isolated health endpoint", async () => {

    const response = await fetch(
        `${baseUrl}/api/health`
    );

    assert.equal(response.status, 200);

    assert.deepEqual(await response.json(), {
        status: "ok",
        environment: "test",
        database: "not-connected"
    });
});

test("09 - Helmet security headers", async () => {

    const response = await fetch(
        `${baseUrl}/api/health`
    );

    assert.equal(
        response.headers.get("x-content-type-options"),
        "nosniff"
    );

    assert.equal(
        response.headers.get("x-powered-by"),
        null
    );
});

test("10 - Disable response caching", async () => {

    const response = await fetch(
        `${baseUrl}/api/health`
    );

    assert.equal(
        response.headers.get("cache-control"),
        "no-store"
    );
});

test("11 - Allowed CORS origin", async () => {

    const response = await fetch(
        `${baseUrl}/api/cart`,
        {
            headers: {
                Origin: "http://localhost:5173"
            }
        }
    );

    assert.equal(
        response.headers.get(
            "access-control-allow-origin"
        ),
        "http://localhost:5173"
    );
});

test("12 - Disallowed CORS origin", async () => {

    const response = await fetch(
        `${baseUrl}/api/cart`,
        {
            headers: {
                Origin: "https://untrusted.example.test"
            }
        }
    );

    assert.equal(
        response.headers.get(
            "access-control-allow-origin"
        ),
        null
    );
});

test("13 - Checkout CORS preflight", async () => {

    const response = await fetch(
        `${baseUrl}/api/orders`,
        {
            method: "OPTIONS",
            headers: {
                Origin: "http://localhost:5173",
                "Access-Control-Request-Method": "POST",
                "Access-Control-Request-Headers":
                    "authorization,content-type,idempotency-key"
            }
        }
    );

    assert.equal(response.status, 204);

    const headers = response.headers.get(
        "access-control-allow-headers"
    );

    assert.match(headers, /idempotency-key/i);
    assert.match(headers, /authorization/i);
});

test("14 - Cart array response", async () => {

    const response = await fetch(
        `${baseUrl}/api/cart`
    );

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), []);
});

test("15 - Valid JSON body", async () => {

    const body = {
        plant_id: 1,
        quantity: 2
    };

    const response = await fetch(
        `${baseUrl}/api/cart`,
        {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify(body)
        }
    );

    assert.equal(response.status, 201);

    assert.deepEqual(await response.json(), {
        received: body
    });
});

test("16 - Malformed JSON rejection", async () => {

    const response = await fetch(
        `${baseUrl}/api/cart`,
        {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: '{"quantity":'
        }
    );

    assert.equal(response.status, 400);

    assert.equal(
        (await response.json()).code,
        "INVALID_JSON"
    );
});

test("17 - Oversized body rejection", async () => {

    const response = await fetch(
        `${baseUrl}/api/cart`,
        {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify({
                value: "x".repeat(110 * 1024)
            })
        }
    );

    assert.equal(response.status, 413);

    assert.equal(
        (await response.json()).code,
        "BODY_TOO_LARGE"
    );
});

test("18 - Primitive JSON rejection", async () => {

    const response = await fetch(
        `${baseUrl}/api/cart`,
        {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: "123"
        }
    );

    assert.equal(response.status, 400);
});

test("19 - Order pagination headers", async () => {

    const response = await fetch(
        `${baseUrl}/api/orders`,
        {
            headers: {
                Origin: "http://localhost:5173"
            }
        }
    );

    assert.equal(response.status, 200);

    assert.equal(response.headers.get("x-page"), "1");
    assert.equal(response.headers.get("x-limit"), "20");

    assert.equal(
        response.headers.get("x-has-more"),
        "false"
    );

    assert.match(
        response.headers.get(
            "access-control-expose-headers"
        ),
        /X-Has-More/i
    );

    assert.deepEqual(await response.json(), []);
});

test("20 - Idempotency header forwarding", async () => {

    const key = "synthetic_checkout_key_001";

    const response = await fetch(
        `${baseUrl}/api/orders`,
        {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Idempotency-Key": key
            },
            body: JSON.stringify({
                shipping_address: "Synthetic test address"
            })
        }
    );

    assert.equal(response.status, 201);
    assert.equal((await response.json()).key, key);
});

test("21 - Simulated payment route", async () => {

    const response = await fetch(
        `${baseUrl}/api/payments/create-order`,
        {
            method: "POST"
        }
    );

    assert.equal(response.status, 200);

    assert.deepEqual(await response.json(), {
        simulated: true,
        providerCalled: false
    });
});

test("22 - Sanitize internal errors", async () => {

    const response = await fetch(
        `${baseUrl}/api/payments/verify-payment`,
        {
            method: "POST"
        }
    );

    assert.equal(response.status, 500);

    const body = await response.text();

    assert.doesNotMatch(
        body,
        /SYNTHETIC_PRIVATE_ERROR/
    );

    assert.deepEqual(JSON.parse(body), {
        code: "INTERNAL_ERROR",
        message: "Internal server error."
    });
});

test("23 - Unknown endpoint", async () => {

    const response = await fetch(
        `${baseUrl}/api/unknown`
    );

    assert.equal(response.status, 404);

    assert.equal(
        (await response.json()).code,
        "ENDPOINT_NOT_FOUND"
    );
});