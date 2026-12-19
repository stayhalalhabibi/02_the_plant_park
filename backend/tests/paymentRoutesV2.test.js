"use strict";

// ======================================================
// THE PLANT PARK
// PAYMENT V2 HTTP ROUTE TESTS
// ======================================================

const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { once } = require("node:events");

const {
    createPaymentRoutesV2,
    validateVerificationResult,
    serializeVerificationResult,
    getVerificationHttpStatus
} = require("../routes/paymentRoutesV2");

const {
    PAYMENT_OUTCOMES
} = require("../utils/paymentOutcomes");

const {
    UncertainCommitError,
    isUncertainCommitError
} = require("../utils/orderLifecycle");

// ======================================================
// 1. TEST CONFIGURATION
// ======================================================

const CUSTOMER_ID = 101;
const ORDER_ID = 501;
const ATTEMPT_ID = "1001";

const VERIFY_PATH =
    "/api/payments/verify-payment";

const silentLogger = Object.freeze({
    error() {},
    warn() {},
    info() {}
});


// ======================================================
// 2. PAYMENT REQUEST FIXTURE
// ======================================================

function createVerificationRequest(overrides = {}) {

    return {

        order_id: ORDER_ID,

        razorpay_order_id: "order_Test1234567890",

        razorpay_payment_id: "pay_Test1234567890",

        razorpay_signature: "a".repeat(64),

        ...overrides

    };

}


// ======================================================
// 3. MOCK CUSTOMER AUTHENTICATION
// ======================================================

function authenticateCustomer(req, res, next) {

    req.user = {
        id: CUSTOMER_ID
    };

    return next();

}


// ======================================================
// 4. ISOLATED HTTP TEST SERVER
// ======================================================

async function createTestServer(t, options = {}) {

    const app = express();

    app.use(express.json({
        limit: "100kb"
    }));

    app.use(

        "/api/payments",

        createPaymentRoutesV2({

            serviceProvider: () => {

                if (!options.service) {

                    throw new Error(
                        "Mock payment service is required."
                    );

                }

                return options.service;

            },

            authenticate:
                options.authenticate ||
                authenticateCustomer,

            logger: silentLogger

        })

    );

    const server = app.listen(0, "127.0.0.1");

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
            `http://127.0.0.1:${address.port}`

    };

}


// ======================================================
// 5. HTTP VERIFICATION REQUEST HELPER
// ======================================================

async function postVerification(

    baseUrl,

    body = createVerificationRequest(),

    path = VERIFY_PATH

) {

    const response = await fetch(

        `${baseUrl}${path}`,

        {

            method: "POST",

            headers: {
                "Content-Type": "application/json"
            },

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
// 6. PAYMENT VERIFICATION RESULT FIXTURE
// ======================================================

function createVerificationResult(
    outcome = PAYMENT_OUTCOMES.FULFILLED,
    overrides = {}
) {

    const fulfilled =

        outcome === PAYMENT_OUTCOMES.FULFILLED ||

        outcome === PAYMENT_OUTCOMES.ALREADY_FULFILLED;

    return {

        outcome,

        orderId: ORDER_ID,

        attemptId: ATTEMPT_ID,

        transactionId: "2001",

        providerPaymentId: "pay_Test1234567890",

        providerStatus: fulfilled
            ? "captured"
            : "authorized",

        processingStatus: fulfilled
            ? "completed"
            : outcome === PAYMENT_OUTCOMES.REVIEW_REQUIRED
                ? "review_required"
                : "observed",

        fulfilled,

        replayed:
            outcome === PAYMENT_OUTCOMES.ALREADY_FULFILLED,

        reviewRequired:
            outcome === PAYMENT_OUTCOMES.REVIEW_REQUIRED,

        reason: null,

        order: fulfilled

            ? {

                id: ORDER_ID,

                status: "confirmed",

                payment_status: "paid",

                inventory_deducted: true

            }

            : null,

        ...overrides

    };

}
// ======================================================
// PV01: SUCCESSFUL PAYMENT FULFILLMENT
// ======================================================

test("PV01: successful payment returns HTTP 200", async t => {

    let calls = 0;

    const { baseUrl } = await createTestServer(t, {

        service: {

            async verifyAndFulfillPayment(
                customerId,
                request
            ) {

                calls++;

                assert.equal(customerId, CUSTOMER_ID);

                assert.deepEqual(
                    request,
                    createVerificationRequest()
                );

                return createVerificationResult();

            }

        }

    });

    const response = await postVerification(baseUrl);

    assert.equal(response.status, 200);

    assert.equal(calls, 1);

    assert.equal(
        response.body.outcome,
        PAYMENT_OUTCOMES.FULFILLED
    );

    assert.equal(response.body.order_id, ORDER_ID);

    assert.equal(response.body.attempt_id, ATTEMPT_ID);

    assert.equal(response.body.fulfilled, true);

    assert.equal(response.body.replayed, false);

    assert.equal(response.body.requires_review, false);

    assert.equal(response.body.recovery_required, false);

    assert.equal(
        response.body.safe_to_retry_automatically,
        false
    );

    assert.deepEqual(response.body.order, {

        id: ORDER_ID,

        status: "confirmed",

        payment_status: "paid",

        inventory_deducted: true

    });

});
// ======================================================
// PV02: ALREADY FULFILLED PAYMENT
// ======================================================

test("PV02: already fulfilled payment returns HTTP 200", async t => {

    const { baseUrl } = await createTestServer(t, {

        service: {

            async verifyAndFulfillPayment() {

                return createVerificationResult(

                    PAYMENT_OUTCOMES.ALREADY_FULFILLED

                );

            }

        }

    });

    const response = await postVerification(baseUrl);

    assert.equal(response.status, 200);

    assert.equal(

        response.body.outcome,

        PAYMENT_OUTCOMES.ALREADY_FULFILLED

    );

    assert.equal(response.body.fulfilled, true);

    assert.equal(response.body.replayed, true);

    assert.equal(response.body.requires_review, false);

    assert.equal(response.body.recovery_required, false);

    assert.equal(
        response.body.safe_to_retry_automatically,
        false
    );

    assert.equal(
        response.body.order.inventory_deducted,
        true
    );

});
// ======================================================
// PV03: PAYMENT CONFIRMATION PENDING
// ======================================================

test("PV03: pending payment returns HTTP 202", async t => {

    const { baseUrl } = await createTestServer(t, {

        service: {

            async verifyAndFulfillPayment() {

                return createVerificationResult(

                    PAYMENT_OUTCOMES.PAYMENT_PENDING

                );

            }

        }

    });

    const response = await postVerification(baseUrl);

    assert.equal(response.status, 202);

    assert.equal(

        response.body.outcome,

        PAYMENT_OUTCOMES.PAYMENT_PENDING

    );

    assert.equal(response.body.fulfilled, false);

    assert.equal(response.body.replayed, false);

    assert.equal(response.body.requires_review, false);

    assert.equal(response.body.recovery_required, true);

    assert.equal(

        response.body.safe_to_retry_automatically,

        false

    );

    assert.equal(

        response.body.recovery_action,

        "check_payment_status"

    );

    assert.equal(response.body.order, null);

});
// ======================================================
// PV04: PAYMENT REQUIRES REVIEW
// ======================================================

test("PV04: payment requiring review returns HTTP 409", async t => {

    const { baseUrl } = await createTestServer(t, {

        service: {

            async verifyAndFulfillPayment() {

                return createVerificationResult(

                    PAYMENT_OUTCOMES.REVIEW_REQUIRED

                );

            }

        }

    });

    const response = await postVerification(baseUrl);

    assert.equal(response.status, 409);

    assert.equal(

        response.body.outcome,

        PAYMENT_OUTCOMES.REVIEW_REQUIRED

    );

    assert.equal(response.body.fulfilled, false);

    assert.equal(response.body.replayed, false);

    assert.equal(response.body.requires_review, true);

    assert.equal(response.body.recovery_required, true);

    assert.equal(

        response.body.safe_to_retry_automatically,

        false

    );

    assert.equal(

        response.body.recovery_action,

        "check_payment_status"

    );

    assert.equal(response.body.order, null);

});
// ======================================================
// PV05: INVALID PAYMENT VERIFICATION REQUEST
// ======================================================

test("PV05: invalid verification request returns HTTP 400", async t => {

    let calls = 0;

    const { baseUrl } = await createTestServer(t, {

        service: {

            async verifyAndFulfillPayment() {

                calls++;

                return createVerificationResult();

            }

        }

    });

    const invalidRequests = [

        {},

        createVerificationRequest({
            order_id: -1
        }),

        createVerificationRequest({
            razorpay_order_id: "invalid"
        }),

        createVerificationRequest({
            razorpay_payment_id: "invalid"
        }),

        createVerificationRequest({
            razorpay_signature: "invalid"
        }),

        createVerificationRequest({
            customer_id: 999
        })

    ];

    for (const request of invalidRequests) {

        const response = await postVerification(
            baseUrl,
            request
        );

        assert.equal(response.status, 400);

        assert.equal(
            response.body.code,
            "PAYMENT_VERIFICATION_REJECTED"
        );

        assert.equal(
            response.body.fulfilled,
            false
        );

        assert.equal(
            response.body.recovery_required,
            true
        );

        assert.equal(
            response.body.safe_to_retry_automatically,
            false
        );

    }

    assert.equal(calls, 0);

});
// ======================================================
// PV06: REJECT UNSUPPORTED QUERY PARAMETERS
// ======================================================

test("PV06: unsupported query parameters return HTTP 400", async t => {

    let calls = 0;

    const { baseUrl } = await createTestServer(t, {

        service: {

            async verifyAndFulfillPayment() {

                calls++;

                return createVerificationResult();

            }

        }

    });

    const response = await postVerification(

        baseUrl,

        createVerificationRequest(),

        `${VERIFY_PATH}?customer_id=999`

    );

    assert.equal(response.status, 400);

    assert.equal(
        response.body.code,
        "PAYMENT_VERIFICATION_REJECTED"
    );

    assert.equal(
        response.body.fulfilled,
        false
    );

    assert.equal(
        response.body.recovery_required,
        true
    );

    assert.equal(
        response.body.safe_to_retry_automatically,
        false
    );

    assert.equal(calls, 0);

});
// ======================================================
// PV07: UNAUTHENTICATED CUSTOMER
// ======================================================

test("PV07: unauthenticated customer returns HTTP 401", async t => {

    let calls = 0;

    const { baseUrl } = await createTestServer(t, {

        authenticate(req, res) {

            return res.status(401).json({

                code: "UNAUTHORIZED",

                message: "Authentication required."

            });

        },

        service: {

            async verifyAndFulfillPayment() {

                calls++;

                return createVerificationResult();

            }

        }

    });

    const response = await postVerification(baseUrl);

    assert.equal(response.status, 401);

    assert.equal(
        response.body.code,
        "UNAUTHORIZED"
    );

    assert.equal(
        response.headers.get("cache-control"),
        "no-store"
    );

    assert.equal(calls, 0);

});
// ======================================================
// PV08: INCORRECT ORDER IDENTITY
// ======================================================

test("PV08: incorrect order identity returns HTTP 503", async t => {

    let calls = 0;

    const { baseUrl } = await createTestServer(t, {

        service: {

            async verifyAndFulfillPayment() {

                calls++;

                return createVerificationResult(

                    PAYMENT_OUTCOMES.FULFILLED,

                    {
                        orderId: ORDER_ID + 1
                    }

                );

            }

        }

    });

    const response = await postVerification(baseUrl);

    assert.equal(response.status, 503);

    assert.equal(
        response.body.code,
        "PAYMENT_VERIFICATION_UNCERTAIN"
    );

    assert.equal(response.body.order_id, ORDER_ID);

    assert.equal(response.body.fulfilled, false);

    assert.equal(response.body.recovery_required, true);

    assert.equal(
        response.body.safe_to_retry_automatically,
        false
    );

    assert.equal(
        response.body.recovery_action,
        "check_payment_status"
    );

    assert.equal(
        Object.hasOwn(response.body, "order"),
        false
    );

    assert.equal(calls, 1);

});
// ======================================================
// PV09: INCONSISTENT FINANCIAL OUTCOME
// ======================================================

test("PV09: inconsistent fulfillment flags return HTTP 503", async t => {

    let calls = 0;

    const { baseUrl } = await createTestServer(t, {

        service: {

            async verifyAndFulfillPayment() {

                calls++;

                return createVerificationResult(

                    PAYMENT_OUTCOMES.PAYMENT_PENDING,

                    {
                        fulfilled: true
                    }

                );

            }

        }

    });

    const response = await postVerification(baseUrl);

    assert.equal(response.status, 503);

    assert.equal(
        response.body.code,
        "PAYMENT_VERIFICATION_UNCERTAIN"
    );

    assert.equal(response.body.fulfilled, false);

    assert.equal(response.body.recovery_required, true);

    assert.equal(
        response.body.safe_to_retry_automatically,
        false
    );

    assert.equal(
        response.body.recovery_action,
        "check_payment_status"
    );

    assert.equal(calls, 1);

});
// ======================================================
// PV10: INVALID PAYMENT ATTEMPT IDENTITY
// ======================================================

test("PV10: invalid attempt identity returns HTTP 503", async t => {

    let calls = 0;

    const { baseUrl } = await createTestServer(t, {

        service: {

            async verifyAndFulfillPayment() {

                calls++;

                return createVerificationResult(

                    PAYMENT_OUTCOMES.FULFILLED,

                    {
                        attemptId: "invalid-attempt"
                    }

                );

            }

        }

    });

    const response = await postVerification(baseUrl);

    assert.equal(response.status, 503);

    assert.equal(
        response.body.code,
        "PAYMENT_VERIFICATION_UNCERTAIN"
    );

    assert.equal(response.body.order_id, ORDER_ID);

    assert.equal(response.body.fulfilled, false);

    assert.equal(response.body.recovery_required, true);

    assert.equal(
        response.body.safe_to_retry_automatically,
        false
    );

    assert.equal(
        Object.hasOwn(response.body, "attempt_id"),
        false
    );

    assert.equal(calls, 1);

});
// ======================================================
// PV11: UNEXPECTED PAYMENT SERVICE FAILURE
// ======================================================

test("PV11: unexpected service failure returns HTTP 503", async t => {

    let calls = 0;

    const { baseUrl } = await createTestServer(t, {

        service: {

            async verifyAndFulfillPayment() {

                calls++;

                throw new Error(

                    "SIMULATED_INTERNAL_PAYMENT_FAILURE"

                );

            }

        }

    });

    const response = await postVerification(baseUrl);

    assert.equal(response.status, 503);

    assert.equal(
        response.body.code,
        "PAYMENT_VERIFICATION_UNCERTAIN"
    );

    assert.equal(response.body.order_id, ORDER_ID);

    assert.equal(response.body.fulfilled, false);

    assert.equal(response.body.recovery_required, true);

    assert.equal(
        response.body.safe_to_retry_automatically,
        false
    );

    assert.equal(
        response.body.recovery_action,
        "check_payment_status"
    );

    assert.equal(

        JSON.stringify(response.body).includes(
            "SIMULATED_INTERNAL_PAYMENT_FAILURE"
        ),

        false

    );

    assert.equal(calls, 1);

});
// ======================================================
// PV12: UNCERTAIN DATABASE COMMIT
// ======================================================

test("PV12: uncertain database commit returns HTTP 503", async t => {

    let calls = 0;

    const privateCause =
        "SIMULATED_PRIVATE_DATABASE_FAILURE";

    const uncertainError =
        new UncertainCommitError(

            new Error(privateCause)

        );

    // Confirm the actual production error contract.

    assert.equal(
        isUncertainCommitError(uncertainError),
        true
    );

    assert.equal(
        uncertainError.commitOutcome,
        "unknown"
    );

    assert.equal(
        uncertainError.recoveryRequired,
        true
    );

    assert.equal(
        uncertainError.safeToRetryAutomatically,
        false
    );

    const { baseUrl } = await createTestServer(t, {

        service: {

            async verifyAndFulfillPayment() {

                calls++;

                throw uncertainError;

            }

        }

    });

    const response =
        await postVerification(baseUrl);

    assert.equal(response.status, 503);

    assert.equal(
        response.body.code,
        "DATABASE_COMMIT_UNCERTAIN"
    );

    assert.equal(
        response.body.order_id,
        ORDER_ID
    );

    assert.equal(
        response.body.fulfilled,
        false
    );

    assert.equal(
        response.body.recovery_required,
        true
    );

    assert.equal(
        response.body.safe_to_retry_automatically,
        false
    );

    assert.equal(
        response.body.recovery_action,
        "check_payment_status"
    );

    assert.equal(
        response.headers.get("cache-control"),
        "no-store"
    );

    // Never expose internal database failure details.

    assert.equal(

        JSON.stringify(response.body).includes(
            privateCause
        ),

        false

    );

    assert.equal(
        Object.hasOwn(response.body, "cause"),
        false
    );

    assert.equal(
        Object.hasOwn(response.body, "stack"),
        false
    );

    // The HTTP route must not automatically retry
    // the uncertain financial operation.

    assert.equal(calls, 1);

});
// ======================================================
// PV13: SENSITIVE INFORMATION PROTECTION
// ======================================================

test("PV13: verification response excludes sensitive information", async t => {

    const sensitiveValue =
        "SIMULATED_PRIVATE_PAYMENT_DATA";

    const result = createVerificationResult();

    const { baseUrl } = await createTestServer(t, {

        service: {

            async verifyAndFulfillPayment() {

                return {

                    ...result,

                    providerPayload: sensitiveValue,

                    razorpay_signature: sensitiveValue,

                    internalError: sensitiveValue,

                    reason: sensitiveValue,

                    order: {

                        ...result.order,

                        customer_email: "private@example.test",

                        internal_notes: sensitiveValue

                    }

                };

            }

        }

    });

    const response = await postVerification(baseUrl);

    assert.equal(response.status, 200);

    assert.equal(response.body.fulfilled, true);

    const serialized = JSON.stringify(response.body);

    assert.equal(
        serialized.includes(sensitiveValue),
        false
    );

    assert.equal(
        serialized.includes("private@example.test"),
        false
    );

    const forbiddenFields = [

        "providerPayload",

        "providerPaymentId",

        "transactionId",

        "razorpay_signature",

        "internalError",

        "reason"

    ];

    for (const field of forbiddenFields) {

        assert.equal(
            Object.hasOwn(response.body, field),
            false
        );

    }

    assert.deepEqual(response.body.order, {

        id: ORDER_ID,

        status: "confirmed",

        payment_status: "paid",

        inventory_deducted: true

    });

});
// ======================================================
// PV14: PAYMENT RESPONSE CACHE PROTECTION
// ======================================================

test("PV14: payment verification responses use no-store", async t => {

    let currentOutcome =
        PAYMENT_OUTCOMES.FULFILLED;

    let simulateFailure = false;

    const { baseUrl } = await createTestServer(t, {

        service: {

            async verifyAndFulfillPayment() {

                if (simulateFailure) {

                    throw new Error(
                        "SIMULATED_FAILURE"
                    );

                }

                return createVerificationResult(
                    currentOutcome
                );

            }

        }

    });

    const scenarios = [

        {
            outcome: PAYMENT_OUTCOMES.FULFILLED,
            status: 200
        },

        {
            outcome: PAYMENT_OUTCOMES.ALREADY_FULFILLED,
            status: 200
        },

        {
            outcome: PAYMENT_OUTCOMES.PAYMENT_PENDING,
            status: 202
        },

        {
            outcome: PAYMENT_OUTCOMES.REVIEW_REQUIRED,
            status: 409
        }

    ];

    for (const scenario of scenarios) {

        currentOutcome = scenario.outcome;

        const response =
            await postVerification(baseUrl);

        assert.equal(
            response.status,
            scenario.status
        );

        assert.equal(
            response.headers.get("cache-control"),
            "no-store"
        );

    }

    const invalidResponse =
        await postVerification(baseUrl, {});

    assert.equal(invalidResponse.status, 400);

    assert.equal(
        invalidResponse.headers.get("cache-control"),
        "no-store"
    );

    simulateFailure = true;

    const failureResponse =
        await postVerification(baseUrl);

    assert.equal(failureResponse.status, 503);

    assert.equal(
        failureResponse.headers.get("cache-control"),
        "no-store"
    );

});
// ======================================================
// PV15: INVALID REQUEST SERVICE ISOLATION
// ======================================================

test("PV15: invalid customer identity cannot invoke payment service", async t => {

    let calls = 0;

    const { baseUrl } = await createTestServer(t, {

        authenticate(req, res, next) {

            req.user = {

                id: -1

            };

            return next();

        },

        service: {

            async verifyAndFulfillPayment() {

                calls++;

                return createVerificationResult();

            }

        }

    });

    const response =
        await postVerification(baseUrl);

    assert.equal(response.status, 401);

    assert.equal(
        response.body.code,
        "PAYMENT_VERIFICATION_REJECTED"
    );

    assert.equal(
        response.body.fulfilled,
        false
    );

    assert.equal(
        response.body.recovery_required,
        true
    );

    assert.equal(
        response.body.safe_to_retry_automatically,
        false
    );

    assert.equal(calls, 0);

});
// ======================================================
// PV16: PAYMENT CREATION ENDPOINT REGRESSION
// ======================================================

test("PV16: payment creation preserves HTTP 201 and 200", async t => {

    let calls = 0;

    let reused = false;

    const providerOrderId =
        createVerificationRequest().razorpay_order_id;

    const { baseUrl } = await createTestServer(t, {

        service: {

            async createPayment(customerId, orderId) {

                calls++;

                assert.equal(customerId, CUSTOMER_ID);

                assert.equal(orderId, ORDER_ID);

                return {

                    order_id: ORDER_ID,

                    razorpay_order_id: providerOrderId,

                    amount: 25000,

                    currency: "INR",

                    reused

                };

            }

        }

    });

    const creationPath =
        "/api/payments/create-order";

    const firstResponse = await postVerification(

        baseUrl,

        {
            order_id: ORDER_ID
        },

        creationPath

    );

    assert.equal(firstResponse.status, 201);

    assert.equal(firstResponse.body.reused, false);

    assert.deepEqual(firstResponse.body.order, {

        id: ORDER_ID,

        amount: 25000,

        currency: "INR",

        razorpay_order_id: providerOrderId

    });

    assert.equal(
        firstResponse.headers.get("cache-control"),
        "no-store"
    );

    reused = true;

    const secondResponse = await postVerification(

        baseUrl,

        {
            order_id: ORDER_ID
        },

        creationPath

    );

    assert.equal(secondResponse.status, 200);

    assert.equal(secondResponse.body.reused, true);

    assert.deepEqual(
        secondResponse.body.order,
        firstResponse.body.order
    );

    assert.equal(
        secondResponse.headers.get("cache-control"),
        "no-store"
    );

    assert.equal(calls, 2);

});