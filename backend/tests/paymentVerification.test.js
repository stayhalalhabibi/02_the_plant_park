"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const {
    createPaymentVerificationService
} = require("../utils/paymentVerification");

const SECRET = "synthetic-verification-test-secret-only";

const CUSTOMER_ID = 11;
const ORDER_ID = 21;
const ATTEMPT_ID = "31";
const TRANSACTION_ID = "41";

const PROVIDER_ORDER_ID = "order_Test001";
const PROVIDER_PAYMENT_ID = "pay_Test001";

const AMOUNT = 119900;

function makeRequest(overrides = {}) {

    const signature = crypto
        .createHmac("sha256", SECRET)
        .update(`${PROVIDER_ORDER_ID}|${PROVIDER_PAYMENT_ID}`)
        .digest("hex");

    return {
        order_id: ORDER_ID,
        razorpay_order_id: PROVIDER_ORDER_ID,
        razorpay_payment_id: PROVIDER_PAYMENT_ID,
        razorpay_signature: signature,
        ...overrides
    };
}

function makeContext(overrides = {}) {

    return Object.freeze({
        customerId: CUSTOMER_ID,
        orderId: ORDER_ID,
        attemptId: ATTEMPT_ID,
        providerOrderId: PROVIDER_ORDER_ID,
        providerPaymentId: PROVIDER_PAYMENT_ID,
        expectedAmountPaise: AMOUNT,
        currency: "INR",
        attemptState: "awaiting_payment",
        orderStatus: "pending",
        paymentStatus: "pending",
        reservationStatus: "active",
        inventoryDeducted: false,
        ...overrides
    });
}

function makePayment(overrides = {}) {

    return {
        entity: "payment",
        id: PROVIDER_PAYMENT_ID,
        order_id: PROVIDER_ORDER_ID,
        amount: AMOUNT,
        currency: "INR",
        status: "captured",
        captured: true,
        amount_refunded: 0,
        ...overrides
    };
}

function makeLedgerResult(overrides = {}) {

    return {
        orderId: ORDER_ID,
        attemptId: ATTEMPT_ID,
        transactionId: TRANSACTION_ID,
        providerPaymentId: PROVIDER_PAYMENT_ID,
        providerStatus: "captured",
        processingStatus: "observed",
        attemptState: "captured",
        inserted: true,
        replayed: false,
        fulfillmentCandidate: true,
        reviewRequired: false,
        alreadyCompleted: false,
        reason: "CAPTURE_RECORDED",
        ...overrides
    };
}

function makeHarness(options = {}) {

    const calls = [];

    const pool = {
        async connect() {
            throw new Error("Unexpected real database access");
        }
    };

    const providerClient = {
        payments: {
            async fetch(paymentId) {

                calls.push("provider");

                assert.equal(
                    paymentId,
                    PROVIDER_PAYMENT_ID
                );

                if (options.providerError) {
                    throw options.providerError;
                }

                return options.payment ?? makePayment();
            }
        }
    };

    const contextService = async (
        receivedPool,
        customerId,
        request,
        secret
    ) => {

        calls.push("context");

        assert.equal(receivedPool, pool);
        assert.equal(customerId, CUSTOMER_ID);
        assert.equal(request.order_id, ORDER_ID);
        assert.equal(secret, SECRET);

        if (options.contextError) {
            throw options.contextError;
        }

        return options.context ?? makeContext();
    };

    const ledgerService = async (
        receivedPool,
        context,
        observation
    ) => {

        calls.push("ledger");

        assert.equal(receivedPool, pool);
        assert.equal(context.orderId, ORDER_ID);
        assert.equal(
            observation.id,
            PROVIDER_PAYMENT_ID
        );

        assert.equal(
            observation.order_id,
            PROVIDER_ORDER_ID
        );

        if (options.ledgerError) {
            throw options.ledgerError;
        }

        return options.ledger ?? makeLedgerResult();
    };

    const service = createPaymentVerificationService({
        pool,
        providerClient,
        apiSecret: SECRET,
        contextService,
        ledgerService
    });

    return {
        service,
        calls
    };
}

async function verify(harness, request = makeRequest()) {

    return harness.service.verifyPayment(
        CUSTOMER_ID,
        request
    );
}

// ==========================================
// 1. SUCCESSFUL ORCHESTRATION
// ==========================================

test("Valid capture is recorded", async () => {

    const harness = makeHarness();

    const result = await verify(harness);

    assert.equal(result.outcome, "capture_recorded");
    assert.equal(result.fulfillmentCandidate, true);
    assert.equal(result.reviewRequired, false);
    assert.equal(result.alreadyCompleted, false);
});

test("Correct execution order", async () => {

    const harness = makeHarness();

    await verify(harness);

    assert.deepEqual(harness.calls, [
        "context",
        "provider",
        "ledger"
    ]);
});

test("Verification result is immutable", async () => {

    const result = await verify(makeHarness());

    assert.equal(Object.isFrozen(result), true);
});

test("Verification preserves transaction identity", async () => {

    const result = await verify(makeHarness());

    assert.equal(result.orderId, ORDER_ID);
    assert.equal(result.attemptId, ATTEMPT_ID);
    assert.equal(result.transactionId, TRANSACTION_ID);

    assert.equal(
        result.providerPaymentId,
        PROVIDER_PAYMENT_ID
    );
});

// ==========================================
// 2. PAYMENT OUTCOMES
// ==========================================

for (const status of [
    "created",
    "authorized",
    "failed"
]) {

    test(`${status} remains unfulfilled`, async () => {

        const harness = makeHarness({
            payment: makePayment({
                status,
                captured: false
            }),
            ledger: makeLedgerResult({
                providerStatus: status,
                processingStatus: "observed",
                attemptState: "awaiting_payment",
                fulfillmentCandidate: false,
                reason: "PAYMENT_NOT_CAPTURED"
            })
        });

        const result = await verify(harness);

        assert.equal(result.outcome, "payment_pending");
        assert.equal(result.fulfillmentCandidate, false);
    });
}

for (const scenario of [
    {
        name: "Underpayment",
        payment: { amount: AMOUNT - 1 },
        reason: "PAYMENT_AMOUNT_MISMATCH"
    },
    {
        name: "Overpayment",
        payment: { amount: AMOUNT + 1 },
        reason: "PAYMENT_AMOUNT_MISMATCH"
    },
    {
        name: "Incorrect currency",
        payment: { currency: "USD" },
        reason: "PAYMENT_CURRENCY_MISMATCH"
    },
    {
        name: "Partial refund",
        payment: { amount_refunded: 100 },
        reason: "PAYMENT_REFUND_DETECTED"
    },
    {
        name: "Full refund",
        payment: {
            status: "refunded",
            amount_refunded: AMOUNT
        },
        reason: "PAYMENT_REFUND_DETECTED"
    },
    {
        name: "Expired reservation",
        payment: {},
        reason: "RESERVATION_NOT_FULFILLABLE"
    },
    {
        name: "Multiple payments",
        payment: {},
        reason: "MULTIPLE_ORDER_PAYMENTS"
    }
]) {

    test(`${scenario.name} requires review`, async () => {

        const payment = makePayment(scenario.payment);

        const harness = makeHarness({
            payment,
            ledger: makeLedgerResult({
                providerStatus: payment.status,
                processingStatus: "review_required",
                attemptState: "review_required",
                fulfillmentCandidate: false,
                reviewRequired: true,
                reason: scenario.reason
            })
        });

        const result = await verify(harness);

        assert.equal(result.outcome, "review_required");
        assert.equal(result.fulfillmentCandidate, false);
        assert.equal(result.reviewRequired, true);
        assert.equal(result.reason, scenario.reason);
    });
}

test("Completed payment cannot fulfill again", async () => {

    const harness = makeHarness({
        ledger: makeLedgerResult({
            processingStatus: "completed",
            attemptState: "completed",
            inserted: false,
            replayed: true,
            fulfillmentCandidate: false,
            alreadyCompleted: true
        })
    });

    const result = await verify(harness);

    assert.equal(result.outcome, "already_completed");
    assert.equal(result.fulfillmentCandidate, false);
    assert.equal(result.alreadyCompleted, true);
    assert.equal(result.replayed, true);
});

test("Capture replay preserves replay marker", async () => {

    const harness = makeHarness({
        ledger: makeLedgerResult({
            inserted: false,
            replayed: true
        })
    });

    const result = await verify(harness);

    assert.equal(result.replayed, true);
    assert.equal(result.outcome, "capture_recorded");
});

// ==========================================
// 3. REQUEST VALIDATION
// ==========================================

for (const invalid of [
    null,
    undefined,
    [],
    "",
    1,
    {},
    { order_id: ORDER_ID }
]) {

    test(
        `Reject invalid request ${String(invalid)}`,
        async () => {

            const harness = makeHarness();

            await assert.rejects(() =>
                harness.service.verifyPayment(
                    CUSTOMER_ID,
                    invalid
                )
            );

            assert.deepEqual(harness.calls, []);
        }
    );
}

for (const customerId of [
    null,
    undefined,
    0,
    -1,
    1.5,
    "",
    "invalid",
    2147483648
]) {

    test(
        `Reject customer ID ${String(customerId)}`,
        async () => {

            const harness = makeHarness();

            await assert.rejects(() =>
                harness.service.verifyPayment(
                    customerId,
                    makeRequest()
                )
            );

            assert.deepEqual(harness.calls, []);
        }
    );
}

for (const [field, value] of [
    ["order_id", 0],
    ["order_id", -1],
    ["order_id", 2147483648],
    ["razorpay_order_id", "invalid"],
    ["razorpay_payment_id", "invalid"],
    ["razorpay_signature", "invalid"],
    ["razorpay_signature", "z".repeat(64)],
    ["razorpay_signature", "a".repeat(65)],
    ["amount", AMOUNT],
    ["customer_id", CUSTOMER_ID],
    ["payment_status", "paid"]
]) {

    test(`Reject invalid request field ${field}`, async () => {

        const harness = makeHarness();

        await assert.rejects(() =>
            verify(
                harness,
                makeRequest({ [field]: value })
            )
        );

        assert.deepEqual(harness.calls, []);
    });
}

// ==========================================
// 4. OWNERSHIP AND SIGNATURE FAILURES
// ==========================================

for (const code of [
    "ORDER_NOT_FOUND",
    "INVALID_CHECKOUT_SIGNATURE",
    "PAYMENT_ATTEMPT_NOT_FOUND",
    "PAYMENT_ATTEMPT_MISMATCH",
    "DATABASE_UNAVAILABLE"
]) {

    test(`${code} prevents provider access`, async () => {

        const error = Object.assign(
            new Error("Synthetic context rejection"),
            { code }
        );

        const harness = makeHarness({
            contextError: error
        });

        await assert.rejects(
            () => verify(harness),
            (received) => received === error
        );

        assert.deepEqual(harness.calls, ["context"]);
    });
}

// ==========================================
// 5. CONTEXT BINDING
// ==========================================

for (const [field, value] of [
    ["customerId", CUSTOMER_ID + 1],
    ["orderId", ORDER_ID + 1],
    ["attemptId", "0"],
    ["attemptId", "invalid"],
    ["providerOrderId", "order_Other001"],
    ["providerPaymentId", "pay_Other001"],
    ["currency", "USD"],
    ["expectedAmountPaise", 0],
    ["expectedAmountPaise", -1],
    ["expectedAmountPaise", 1.5],
    ["expectedAmountPaise", 10000000000]
]) {

    test(`Reject mismatched context ${field}`, async () => {

        const harness = makeHarness({
            context: makeContext({
                [field]: value
            })
        });

        await assert.rejects(() => verify(harness));

        assert.deepEqual(harness.calls, ["context"]);
    });
}

// ==========================================
// 6. PROVIDER FAILURES
// ==========================================

test("Provider failure prevents ledger access", async () => {

    const harness = makeHarness({
        providerError: new Error(
            "Synthetic provider failure"
        )
    });

    await assert.rejects(() => verify(harness));

    assert.deepEqual(harness.calls, [
        "context",
        "provider"
    ]);
});

for (const [field, value] of [
    ["entity", "order"],
    ["id", "pay_Other001"],
    ["order_id", "order_Other001"],
    ["amount", 0],
    ["amount", -1],
    ["amount", 1.5],
    ["currency", "invalid"],
    ["status", "unknown"],
    ["captured", "true"],
    ["amount_refunded", -1],
    ["amount_refunded", AMOUNT + 1]
]) {

    test(`Reject invalid provider field ${field}`, async () => {

        const harness = makeHarness({
            payment: makePayment({
                [field]: value
            })
        });

        await assert.rejects(() => verify(harness));

        assert.deepEqual(harness.calls, [
            "context",
            "provider"
        ]);
    });
}

// ==========================================
// 7. LEDGER BINDING AND CONSISTENCY
// ==========================================

for (const [field, value] of [
    ["orderId", ORDER_ID + 1],
    ["attemptId", "999"],
    ["transactionId", "0"],
    ["transactionId", "invalid"],
    ["providerPaymentId", "pay_Other001"],
    ["inserted", "true"],
    ["replayed", "false"],
    ["fulfillmentCandidate", "true"],
    ["reviewRequired", null],
    ["alreadyCompleted", 1]
]) {

    test(`Reject invalid ledger field ${field}`, async () => {

        const harness = makeHarness({
            ledger: makeLedgerResult({
                [field]: value
            })
        });

        await assert.rejects(() => verify(harness));

        assert.deepEqual(harness.calls, [
            "context",
            "provider",
            "ledger"
        ]);
    });
}

const conflictingResults = [
    {
        inserted: true,
        replayed: true
    },
    {
        inserted: false,
        replayed: false
    },
    {
        fulfillmentCandidate: true,
        reviewRequired: true
    },
    {
        fulfillmentCandidate: true,
        alreadyCompleted: true
    },
    {
        fulfillmentCandidate: false,
        alreadyCompleted: true,
        reviewRequired: true
    },
    {
        fulfillmentCandidate: true,
        providerStatus: "authorized"
    },
    {
        fulfillmentCandidate: true,
        processingStatus: "review_required"
    },
    {
        fulfillmentCandidate: true,
        attemptState: "awaiting_payment"
    },
    {
        fulfillmentCandidate: false,
        alreadyCompleted: true,
        processingStatus: "observed"
    }
];

for (const [index, conflict] of conflictingResults.entries()) {

    test(`Reject conflicting ledger result ${index}`, async () => {

        const harness = makeHarness({
            ledger: makeLedgerResult(conflict)
        });

        await assert.rejects(() => verify(harness));
    });
}

test("Ledger failure cannot return successful verification", async () => {

    const harness = makeHarness({
        ledgerError: new Error(
            "Synthetic transaction rollback"
        )
    });

    await assert.rejects(() => verify(harness));

    assert.deepEqual(harness.calls, [
        "context",
        "provider",
        "ledger"
    ]);
});

// ==========================================
// 8. RESPONSE PRIVACY
// ==========================================

test("Private provider and ledger fields are excluded", async () => {

    const harness = makeHarness({
        payment: makePayment({
            email: "customer@example.test",
            contact: "0000000000",
            notes: { private: "synthetic" }
        }),
        ledger: makeLedgerResult({
            secret: SECRET,
            rawProviderResponse: "private",
            databasePassword: "synthetic-password",
            customerEmail: "customer@example.test"
        })
    });

    const result = await verify(harness);

    for (const field of [
        "secret",
        "rawProviderResponse",
        "databasePassword",
        "customerEmail",
        "email",
        "contact",
        "notes",
        "razorpay_signature"
    ]) {

        assert.equal(
            Object.hasOwn(result, field),
            false
        );
    }

    assert.equal(
        JSON.stringify(result).includes(SECRET),
        false
    );
});

// ==========================================
// 9. PARALLEL REQUEST ISOLATION
// ==========================================

test("Twenty parallel verification calls remain isolated", async () => {

    const harnesses = Array.from(
        { length: 20 },
        () => makeHarness()
    );

    const results = await Promise.all(
        harnesses.map((harness) => verify(harness))
    );

    assert.equal(results.length, 20);

    for (const result of results) {

        assert.equal(
            result.outcome,
            "capture_recorded"
        );

        assert.equal(result.orderId, ORDER_ID);
    }

    for (const harness of harnesses) {

        assert.deepEqual(harness.calls, [
            "context",
            "provider",
            "ledger"
        ]);
    }
});