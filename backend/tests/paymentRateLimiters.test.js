"use strict";

// ======================================================
// THE PLANT PARK
// PAYMENT RATE LIMITER SAFETY TESTS
// ======================================================

const test = require("node:test");

const assert = require("node:assert/strict");

const express = require("express");

const { once } = require("node:events");

const {
    createPaymentRoutesV2
} = require("../routes/paymentRoutesV2");

const {
    DEFAULT_PAYMENT_RATE_LIMITS,
    createPaymentRateLimiters
} = require("../middleware/paymentRateLimiters");


// ======================================================
// 1. TEST CONSTANTS
// ======================================================

const CUSTOMER_ID = 101;

const SECOND_CUSTOMER_ID = 102;

const ORDER_ID = 501;

const ATTEMPT_ID = "1001";

const CREATE_PATH =
    "/api/payments/create-order";

const VERIFY_PATH =
    "/api/payments/verify-payment";

const TEST_RATE_LIMITS = Object.freeze({

    windowMs: 60000,

    creationLimit: 2,

    verificationLimit: 3

});


// ======================================================
// 2. SILENT TEST LOGGER
// ======================================================

const silentLogger = Object.freeze({

    error() {},

    warn() {},

    info() {}

});


// ======================================================
// 3. PAYMENT REQUEST FIXTURES
// ======================================================

function createPaymentRequest() {

    return {

        order_id: ORDER_ID

    };
}


function createVerificationRequest() {

    return {

        order_id: ORDER_ID,

        razorpay_order_id:
            "order_Test1234567890",

        razorpay_payment_id:
            "pay_Test1234567890",

        razorpay_signature:
            "a".repeat(64)

    };
}


// ======================================================
// 4. MOCK PAYMENT SERVICE
// ======================================================

function createMockPaymentService() {

    const calls = {

        creation: 0,

        verification: 0

    };

    const service = {

        async createPayment(customerId, orderId) {

            calls.creation++;

            return {

                order_id: orderId,

                razorpay_order_id:
                    "order_Test1234567890",

                amount: 25000,

                currency: "INR",

                reused: false

            };
        },

        async verifyAndFulfillPayment(
            customerId,
            body
        ) {

            calls.verification++;

            return {

                outcome: "fulfilled",

                orderId: body.order_id,

                attemptId: ATTEMPT_ID,

                fulfilled: true,

                replayed: false,

                reviewRequired: false,

                order: {

                    id: body.order_id,

                    status: "confirmed",

                    payment_status: "paid",

                    inventory_deducted: true

                }

            };
        }

    };

    return {

        service,

        calls

    };
}


// ======================================================
// 5. MOCK CUSTOMER AUTHENTICATION
// ======================================================

function authenticateTestCustomer(
    req,
    res,
    next
) {

    const identity =
        req.get("X-Test-Customer-Id");

    if (identity === undefined) {

        return res.status(401).json({

            code: "UNAUTHENTICATED",

            message: "Authentication required."

        });
    }

    req.user = {

        id: Number(identity)

    };

    return next();
}


// ======================================================
// 6. ISOLATED HTTP TEST SERVER
// ======================================================

async function createTestServer(
    t,
    options = {}
) {

    const app = express();

    const mock = createMockPaymentService();

    let providerCalls = 0;

    app.use(express.json({

        limit: "100kb"

    }));

    app.use(

        "/api/payments",

        createPaymentRoutesV2({

            authenticate:
                authenticateTestCustomer,

            serviceProvider: () => {

                providerCalls++;

                return mock.service;

            },

            logger: silentLogger,

            rateLimitOptions: {

                ...TEST_RATE_LIMITS,

                ...options.rateLimitOptions

            }

        })

    );

    const server = app.listen(

        0,

        "127.0.0.1"

    );

    t.after(async () => {

        await new Promise((resolve, reject) => {

            server.close(error => {

                if (error) {

                    reject(error);

                } else {

                    resolve();

                }

            });

            server.closeAllConnections();

        });

    });

    await once(server, "listening");

    const address = server.address();

    return {

        baseUrl:
            `http://127.0.0.1:${address.port}`,

        calls: mock.calls,

        getProviderCalls: () => providerCalls

    };
}


// ======================================================
// 7. HTTP REQUEST HELPER
// ======================================================

async function postPayment({

    baseUrl,

    path,

    body,

    customerId = CUSTOMER_ID

}) {

    const headers = {

        "Content-Type": "application/json"

    };

    if (customerId !== null) {

        headers["X-Test-Customer-Id"] =
            String(customerId);

    }

    const response = await fetch(

        `${baseUrl}${path}`,

        {

            method: "POST",

            headers,

            body: JSON.stringify(body),

            signal: AbortSignal.timeout(5000)

        }

    );

    return {

        status: response.status,

        headers: response.headers,

        body: await response.json()

    };
}
// ======================================================
// RL01: REQUESTS WITHIN CONFIGURED LIMITS
// ======================================================

test("RL01: requests within configured limits succeed", async t => {

    const server = await createTestServer(t);

    const creation = await postPayment({

        baseUrl: server.baseUrl,

        path: CREATE_PATH,

        body: createPaymentRequest()

    });

    const verification = await postPayment({

        baseUrl: server.baseUrl,

        path: VERIFY_PATH,

        body: createVerificationRequest()

    });

    assert.equal(creation.status, 201);

    assert.equal(verification.status, 200);

    assert.equal(server.calls.creation, 1);

    assert.equal(server.calls.verification, 1);

    assert.equal(server.getProviderCalls(), 2);

});


// ======================================================
// RL02: PAYMENT CREATION RATE LIMIT
// ======================================================

test("RL02: excessive creation requests return HTTP 429", async t => {

    const server = await createTestServer(t);

    for (let i = 0; i < 2; i++) {

        const response = await postPayment({

            baseUrl: server.baseUrl,

            path: CREATE_PATH,

            body: createPaymentRequest()

        });

        assert.equal(response.status, 201);

    }

    const rejected = await postPayment({

        baseUrl: server.baseUrl,

        path: CREATE_PATH,

        body: createPaymentRequest()

    });

    assert.equal(rejected.status, 429);

    assert.equal(

        rejected.body.code,

        "PAYMENT_CREATION_RATE_LIMIT"

    );

    assert.equal(

        rejected.body.safe_to_retry_automatically,

        false

    );

    assert.equal(server.calls.creation, 2);

    assert.equal(server.getProviderCalls(), 2);

});


// ======================================================
// RL03: PAYMENT VERIFICATION RATE LIMIT
// ======================================================

test("RL03: excessive verification requests return HTTP 429", async t => {

    const server = await createTestServer(t);

    for (let i = 0; i < 3; i++) {

        const response = await postPayment({

            baseUrl: server.baseUrl,

            path: VERIFY_PATH,

            body: createVerificationRequest()

        });

        assert.equal(response.status, 200);

    }

    const rejected = await postPayment({

        baseUrl: server.baseUrl,

        path: VERIFY_PATH,

        body: createVerificationRequest()

    });

    assert.equal(rejected.status, 429);

    assert.equal(

        rejected.body.code,

        "PAYMENT_VERIFICATION_RATE_LIMIT"

    );

    assert.equal(

        rejected.body.safe_to_retry_automatically,

        false

    );

    assert.equal(

        rejected.body.recovery_action,

        "check_payment_status"

    );

    assert.equal(server.calls.verification, 3);

    assert.equal(server.getProviderCalls(), 3);

});
// ======================================================
// RL04: INDEPENDENT ENDPOINT RATE LIMIT COUNTERS
// ======================================================

test("RL04: creation and verification counters remain independent", async t => {

    const server = await createTestServer(t);

    for (let i = 0; i < 2; i++) {

        const response = await postPayment({
            baseUrl: server.baseUrl,
            path: CREATE_PATH,
            body: createPaymentRequest()
        });

        assert.equal(response.status, 201);
    }

    const blockedCreation = await postPayment({
        baseUrl: server.baseUrl,
        path: CREATE_PATH,
        body: createPaymentRequest()
    });

    assert.equal(blockedCreation.status, 429);

    // Verification must remain available.

    for (let i = 0; i < 3; i++) {

        const response = await postPayment({
            baseUrl: server.baseUrl,
            path: VERIFY_PATH,
            body: createVerificationRequest()
        });

        assert.equal(response.status, 200);
    }

    const blockedVerification = await postPayment({
        baseUrl: server.baseUrl,
        path: VERIFY_PATH,
        body: createVerificationRequest()
    });

    assert.equal(blockedVerification.status, 429);

    assert.equal(server.calls.creation, 2);
    assert.equal(server.calls.verification, 3);
    assert.equal(server.getProviderCalls(), 5);

    // Verify reverse isolation with a fresh router.

    const reverse = await createTestServer(t);

    for (let i = 0; i < 3; i++) {

        const response = await postPayment({
            baseUrl: reverse.baseUrl,
            path: VERIFY_PATH,
            body: createVerificationRequest()
        });

        assert.equal(response.status, 200);
    }

    const rejected = await postPayment({
        baseUrl: reverse.baseUrl,
        path: VERIFY_PATH,
        body: createVerificationRequest()
    });

    assert.equal(rejected.status, 429);

    const creation = await postPayment({
        baseUrl: reverse.baseUrl,
        path: CREATE_PATH,
        body: createPaymentRequest()
    });

    assert.equal(creation.status, 201);

    assert.equal(reverse.calls.creation, 1);
    assert.equal(reverse.calls.verification, 3);
    assert.equal(reverse.getProviderCalls(), 4);

});


// ======================================================
// RL05: INDEPENDENT CUSTOMER RATE LIMIT COUNTERS
// ======================================================

test("RL05: customers have independent payment rate limits", async t => {

    const server = await createTestServer(t);

    const endpoints = [
        {
            path: CREATE_PATH,
            body: createPaymentRequest(),
            limit: 2,
            expectedStatus: 201
        },
        {
            path: VERIFY_PATH,
            body: createVerificationRequest(),
            limit: 3,
            expectedStatus: 200
        }
    ];

    for (const endpoint of endpoints) {

        for (const customerId of [
            CUSTOMER_ID,
            SECOND_CUSTOMER_ID
        ]) {

            // Each customer receives a separate allowance.

            for (let i = 0; i < endpoint.limit; i++) {

                const response = await postPayment({
                    baseUrl: server.baseUrl,
                    path: endpoint.path,
                    body: endpoint.body,
                    customerId
                });

                assert.equal(
                    response.status,
                    endpoint.expectedStatus
                );
            }

            const rejected = await postPayment({
                baseUrl: server.baseUrl,
                path: endpoint.path,
                body: endpoint.body,
                customerId
            });

            assert.equal(rejected.status, 429);
        }
    }

    assert.equal(server.calls.creation, 4);
    assert.equal(server.calls.verification, 6);
    assert.equal(server.getProviderCalls(), 10);

});


// ======================================================
// RL06: BLOCKED REQUESTS CANNOT INVOKE PAYMENT SERVICES
// ======================================================

test("RL06: repeated rate-limited requests cannot invoke financial services", async t => {

    const server = await createTestServer(t, {
        rateLimitOptions: {
            creationLimit: 1,
            verificationLimit: 1
        }
    });

    const creation = await postPayment({
        baseUrl: server.baseUrl,
        path: CREATE_PATH,
        body: createPaymentRequest()
    });

    const verification = await postPayment({
        baseUrl: server.baseUrl,
        path: VERIFY_PATH,
        body: createVerificationRequest()
    });

    assert.equal(creation.status, 201);
    assert.equal(verification.status, 200);
    assert.equal(server.getProviderCalls(), 2);

    // Simulate 20 concurrent excessive requests.

    const requests = [];

    for (let i = 0; i < 10; i++) {

        requests.push(
            postPayment({
                baseUrl: server.baseUrl,
                path: CREATE_PATH,
                body: createPaymentRequest()
            })
        );

        requests.push(
            postPayment({
                baseUrl: server.baseUrl,
                path: VERIFY_PATH,
                body: createVerificationRequest()
            })
        );
    }

    const responses = await Promise.all(requests);

    assert.equal(responses.length, 20);

    for (const response of responses) {

        assert.equal(response.status, 429);

        assert.equal(
            response.body.safe_to_retry_automatically,
            false
        );

        assert.equal(
            response.body.recovery_action,
            "check_payment_status"
        );
    }

    // No additional financial service invocations.

    assert.equal(server.calls.creation, 1);
    assert.equal(server.calls.verification, 1);
    assert.equal(server.getProviderCalls(), 2);

});
// ======================================================
// RL07: RETRY-AFTER AND STANDARD RATE LIMIT HEADERS
// ======================================================

test("RL07: rate-limited responses include retry and policy headers", async t => {

    const server = await createTestServer(t, {
        rateLimitOptions: {
            creationLimit: 1,
            verificationLimit: 1
        }
    });

    const endpoints = [
        {
            path: CREATE_PATH,
            body: createPaymentRequest(),
            expectedStatus: 201
        },
        {
            path: VERIFY_PATH,
            body: createVerificationRequest(),
            expectedStatus: 200
        }
    ];

    for (const endpoint of endpoints) {

        const allowed = await postPayment({
            baseUrl: server.baseUrl,
            path: endpoint.path,
            body: endpoint.body
        });

        assert.equal(
            allowed.status,
            endpoint.expectedStatus
        );

        assert.ok(
            allowed.headers.get("ratelimit")
        );

        assert.ok(
            allowed.headers.get("ratelimit-policy")
        );

        const rejected = await postPayment({
            baseUrl: server.baseUrl,
            path: endpoint.path,
            body: endpoint.body
        });

        assert.equal(rejected.status, 429);

        const retryAfter =
            rejected.headers.get("retry-after");

        assert.ok(retryAfter);

        assert.match(retryAfter, /^\d+$/);

        const retrySeconds = Number(retryAfter);

        assert.ok(Number.isSafeInteger(retrySeconds));

        assert.ok(retrySeconds >= 1);

        assert.ok(retrySeconds <= 60);

        assert.ok(
            rejected.headers.get("ratelimit")
        );

        assert.ok(
            rejected.headers.get("ratelimit-policy")
        );

        // Legacy headers must remain disabled.

        assert.equal(
            rejected.headers.get("x-ratelimit-limit"),
            null
        );

        assert.equal(
            rejected.headers.get("x-ratelimit-remaining"),
            null
        );

        assert.equal(
            rejected.headers.get("x-ratelimit-reset"),
            null
        );

    }

    assert.equal(server.calls.creation, 1);
    assert.equal(server.calls.verification, 1);
    assert.equal(server.getProviderCalls(), 2);

});


// ======================================================
// RL08: PAYMENT RESPONSE CACHE PROTECTION
// ======================================================

test("RL08: successful and rejected payment responses use no-store", async t => {

    const server = await createTestServer(t, {
        rateLimitOptions: {
            creationLimit: 1,
            verificationLimit: 1
        }
    });

    const endpoints = [
        {
            path: CREATE_PATH,
            body: createPaymentRequest(),
            expectedStatus: 201
        },
        {
            path: VERIFY_PATH,
            body: createVerificationRequest(),
            expectedStatus: 200
        }
    ];

    for (const endpoint of endpoints) {

        const allowed = await postPayment({
            baseUrl: server.baseUrl,
            path: endpoint.path,
            body: endpoint.body
        });

        assert.equal(
            allowed.status,
            endpoint.expectedStatus
        );

        assert.equal(
            allowed.headers.get("cache-control"),
            "no-store"
        );

        const rejected = await postPayment({
            baseUrl: server.baseUrl,
            path: endpoint.path,
            body: endpoint.body
        });

        assert.equal(rejected.status, 429);

        assert.equal(
            rejected.headers.get("cache-control"),
            "no-store"
        );

    }

    assert.equal(server.calls.creation, 1);
    assert.equal(server.calls.verification, 1);
    assert.equal(server.getProviderCalls(), 2);

});


// ======================================================
// RL09: INVALID CUSTOMER IDENTITY PROTECTION
// ======================================================

test("RL09: invalid and unauthenticated customers cannot invoke payment services", async t => {

    const server = await createTestServer(t, {
        rateLimitOptions: {
            creationLimit: 1,
            verificationLimit: 1
        }
    });

    const invalidCustomers = [
        null,
        0,
        -1,
        1.5,
        "invalid-customer",
        Number.MAX_SAFE_INTEGER + 1
    ];

    const endpoints = [
        {
            path: CREATE_PATH,
            body: createPaymentRequest(),
            expectedStatus: 201
        },
        {
            path: VERIFY_PATH,
            body: createVerificationRequest(),
            expectedStatus: 200
        }
    ];

    for (const endpoint of endpoints) {

        for (const customerId of invalidCustomers) {

            const rejected = await postPayment({
                baseUrl: server.baseUrl,
                path: endpoint.path,
                body: endpoint.body,
                customerId
            });

            assert.equal(rejected.status, 401);
            // Validate operation-specific identity rejection.

if (customerId === null) {

    assert.equal(
        rejected.body.code,
        "UNAUTHENTICATED"
    );

} else {

    const expectedCode =
        endpoint.path === CREATE_PATH
            ? "PAYMENT_CREATION_REJECTED"
            : "PAYMENT_VERIFICATION_REJECTED";

    assert.equal(
        rejected.body.code,
        expectedCode
    );

    assert.equal(
        rejected.body.fulfilled,
        false
    );

    assert.equal(
        rejected.body.recovery_required,
        true
    );

    assert.equal(
        rejected.body.safe_to_retry_automatically,
        false
    );

    assert.equal(
        rejected.body.recovery_action,
        "check_payment_status"
    );

}

            assert.equal(
                rejected.headers.get("cache-control"),
                "no-store"
            );

            // Rejected identities must not reach the limiter.

            assert.equal(
                rejected.headers.get("ratelimit"),
                null
            );

        }

    }

    // No invalid customer can reach financial services.

    assert.equal(server.calls.creation, 0);
    assert.equal(server.calls.verification, 0);
    assert.equal(server.getProviderCalls(), 0);

    // A valid customer must retain their full allowance.

    for (const endpoint of endpoints) {

        const allowed = await postPayment({
            baseUrl: server.baseUrl,
            path: endpoint.path,
            body: endpoint.body,
            customerId: CUSTOMER_ID
        });

        assert.equal(
            allowed.status,
            endpoint.expectedStatus
        );

        const rejected = await postPayment({
            baseUrl: server.baseUrl,
            path: endpoint.path,
            body: endpoint.body,
            customerId: CUSTOMER_ID
        });

        assert.equal(rejected.status, 429);

    }

    assert.equal(server.calls.creation, 1);
    assert.equal(server.calls.verification, 1);
    assert.equal(server.getProviderCalls(), 2);

});
// ======================================================
// RL10: FINANCIAL RECOVERY SAFEGUARDS
// ======================================================
// ======================================================
// RL10: FINANCIAL RECOVERY SAFEGUARDS
// ======================================================

test("RL10: rate-limited payments preserve financial recovery safeguards", async t => {

    const server = await createTestServer(t, {
        rateLimitOptions: {
            creationLimit: 1,
            verificationLimit: 1
        }
    });

    const endpoints = [
        {
            path: CREATE_PATH,
            body: createPaymentRequest(),
            expectedStatus: 201,
            expectedCode: "PAYMENT_CREATION_RATE_LIMIT"
        },
        {
            path: VERIFY_PATH,
            body: createVerificationRequest(),
            expectedStatus: 200,
            expectedCode: "PAYMENT_VERIFICATION_RATE_LIMIT"
        }
    ];

    for (const endpoint of endpoints) {

        // ----------------------------------------------
        // A. ALLOW FIRST REQUEST
        // ----------------------------------------------

        const allowed = await postPayment({
            baseUrl: server.baseUrl,
            path: endpoint.path,
            body: endpoint.body
        });

        assert.equal(
            allowed.status,
            endpoint.expectedStatus
        );


        // ----------------------------------------------
        // B. REJECT EXCESSIVE REQUEST
        // ----------------------------------------------

        const rejected = await postPayment({
            baseUrl: server.baseUrl,
            path: endpoint.path,
            body: endpoint.body
        });

        assert.equal(rejected.status, 429);


        // ----------------------------------------------
        // C. VALIDATE ERROR CONTRACT
        // ----------------------------------------------

        assert.equal(
            rejected.body.code,
            endpoint.expectedCode
        );

        assert.equal(
            rejected.body.recovery_required,
            true
        );

        assert.equal(
            rejected.body.safe_to_retry_automatically,
            false
        );

        assert.equal(
            rejected.body.recovery_action,
            "check_payment_status"
        );

        assert.match(
            rejected.body.message,
            /check your existing payment status/i
        );


        // ----------------------------------------------
        // D. CACHE PROTECTION
        // ----------------------------------------------

        assert.equal(
            rejected.headers.get("cache-control"),
            "no-store"
        );


        // ----------------------------------------------
        // E. UNKNOWN FINANCIAL STATE PROTECTION
        // ----------------------------------------------

        assert.equal(
            Object.hasOwn(rejected.body, "fulfilled"),
            false
        );


        // ----------------------------------------------
        // F. SENSITIVE INFORMATION PROTECTION
        // ----------------------------------------------

        const forbiddenFields = [
            "razorpay_signature",
            "razorpay_key_secret",
            "providerPaymentId",
            "provider_payload",
            "transactionId",
            "stack",
            "cause",
            "order"
        ];

        for (const field of forbiddenFields) {

            assert.equal(
                Object.hasOwn(rejected.body, field),
                false
            );

        }


        // ----------------------------------------------
        // G. DUPLICATE PAYMENT WARNING
        // ----------------------------------------------

        if (endpoint.path === VERIFY_PATH) {

            assert.match(
                rejected.body.message,
                /do not pay again/i
            );

        }

    }


    // --------------------------------------------------
    // H. FINANCIAL SERVICE INVOCATION SAFETY
    // --------------------------------------------------

    assert.equal(server.calls.creation, 1);

    assert.equal(server.calls.verification, 1);

    assert.equal(server.getProviderCalls(), 2);

});

// ======================================================
// RL11: RATE LIMIT WINDOW RESET
// ======================================================

test("RL11: payment allowance resets after the configured window", async t => {

    const windowMs = 2000;

    const server = await createTestServer(t, {
        rateLimitOptions: {
            windowMs,
            creationLimit: 1,
            verificationLimit: 1
        }
    });

    const endpoints = [
        {
            path: CREATE_PATH,
            body: createPaymentRequest(),
            expectedStatus: 201
        },
        {
            path: VERIFY_PATH,
            body: createVerificationRequest(),
            expectedStatus: 200
        }
    ];

    for (const endpoint of endpoints) {

        const allowed = await postPayment({
            baseUrl: server.baseUrl,
            path: endpoint.path,
            body: endpoint.body
        });

        assert.equal(
            allowed.status,
            endpoint.expectedStatus
        );

        const rejected = await postPayment({
            baseUrl: server.baseUrl,
            path: endpoint.path,
            body: endpoint.body
        });

        assert.equal(rejected.status, 429);

    }

    assert.equal(server.calls.creation, 1);
    assert.equal(server.calls.verification, 1);
    assert.equal(server.getProviderCalls(), 2);

    // Wait for the configured rate limit window to expire.

    await new Promise(resolve => {

        setTimeout(resolve, windowMs + 500);

    });

    for (const endpoint of endpoints) {

        const allowed = await postPayment({
            baseUrl: server.baseUrl,
            path: endpoint.path,
            body: endpoint.body
        });

        assert.equal(
            allowed.status,
            endpoint.expectedStatus
        );

        // The restored allowance must still be limited.

        const rejected = await postPayment({
            baseUrl: server.baseUrl,
            path: endpoint.path,
            body: endpoint.body
        });

        assert.equal(rejected.status, 429);

    }

    assert.equal(server.calls.creation, 2);
    assert.equal(server.calls.verification, 2);
    assert.equal(server.getProviderCalls(), 4);

});


// ======================================================
// RL12: RATE LIMIT CONFIGURATION SAFETY
// ======================================================

test("RL12: payment limiter configuration rejects invalid values and creates independent limiters", () => {

    assert.deepEqual(
        DEFAULT_PAYMENT_RATE_LIMITS,
        {
            windowMs: 300000,
            creationLimit: 10,
            verificationLimit: 20
        }
    );

    assert.equal(
        Object.isFrozen(DEFAULT_PAYMENT_RATE_LIMITS),
        true
    );

    const invalidConfigurations = [

        { windowMs: 0 },

        { windowMs: -1 },

        { windowMs: 1.5 },

        { windowMs: "60000" },

        { windowMs: 86400001 },

        { creationLimit: 0 },

        { creationLimit: -1 },

        { creationLimit: 1.5 },

        { creationLimit: "10" },

        { creationLimit: 10001 },

        { verificationLimit: 0 },

        { verificationLimit: -1 },

        { verificationLimit: 1.5 },

        { verificationLimit: "20" },

        { verificationLimit: 10001 },

        { verificationLimit: Infinity },

        { verificationLimit: NaN }

    ];

    for (const configuration of invalidConfigurations) {

        assert.throws(

            () => createPaymentRateLimiters(
                configuration
            ),

            TypeError

        );

    }

    const first = createPaymentRateLimiters({
        windowMs: 1000,
        creationLimit: 2,
        verificationLimit: 3
    });

    const second = createPaymentRateLimiters({
        windowMs: 1000,
        creationLimit: 2,
        verificationLimit: 3
    });

    assert.equal(Object.isFrozen(first), true);
    assert.equal(Object.isFrozen(second), true);

    assert.equal(
        typeof first.creationLimiter,
        "function"
    );

    assert.equal(
        typeof first.verificationLimiter,
        "function"
    );

    assert.notEqual(
        first.creationLimiter,
        first.verificationLimiter
    );

    assert.notEqual(
        first.creationLimiter,
        second.creationLimiter
    );

    assert.notEqual(
        first.verificationLimiter,
        second.verificationLimiter
    );

});