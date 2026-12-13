"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
    DEFAULT_FETCH_TIMEOUT_MS,
    MIN_FETCH_TIMEOUT_MS,
    MAX_FETCH_TIMEOUT_MS,
    ProviderFetchError,
    validateFetchTimeout,
    validatePaymentProviderClient,
    validateFetchIdentity,
    waitForPaymentFetch,
    serializePaymentObservation,
    createRazorpayPaymentAdapter
} = require("../utils/razorpayPaymentAdapter");


// ==================================================
// 1. SYNTHETIC FIXTURES
// ==================================================

const paymentId = "pay_SyntheticUnit001";
const orderId = "order_SyntheticUnit001";

const expected = Object.freeze({
    paymentId,
    orderId,
    amount: 119900
});

const payment = Object.freeze({
    entity: "payment",
    id: paymentId,
    order_id: orderId,
    amount: 119900,
    currency: "INR",
    status: "captured",
    captured: true,
    amount_refunded: 0
});

function fixture(handler, options = {}) {

    const calls = [];

    const provider = {
        payments: {
            async fetch(id) {

                calls.push(id);

                return handler
                    ? await handler(id)
                    : { ...payment };
            }
        }
    };

    return {
        calls,
        provider,
        adapter: createRazorpayPaymentAdapter(
            provider,
            options
        )
    };
}


// ==================================================
// 2. CONFIGURATION TESTS
// ==================================================

test("Default timeout is 15000 milliseconds", () => {
    assert.equal(DEFAULT_FETCH_TIMEOUT_MS, 15000);
});

test("Minimum timeout is 100 milliseconds", () => {
    assert.equal(MIN_FETCH_TIMEOUT_MS, 100);
});

test("Maximum timeout is 60000 milliseconds", () => {
    assert.equal(MAX_FETCH_TIMEOUT_MS, 60000);
});

for (const value of [100, 101, 15000, 59999, 60000]) {

    test(`Accept valid timeout: ${value}`, () => {
        assert.equal(validateFetchTimeout(value), value);
    });
}

for (const [index, value] of [
    undefined,
    null,
    true,
    false,
    0,
    -1,
    99,
    60001,
    100.5,
    "100",
    "",
    NaN,
    Infinity,
    -Infinity,
    {},
    [],
    Number.MAX_SAFE_INTEGER
].entries()) {

    test(`Reject invalid timeout ${index}`, () => {

        assert.throws(
            () => validateFetchTimeout(value),
            { code: "INVALID_FETCH_TIMEOUT" }
        );
    });
}


// ==================================================
// 3. PROVIDER DEPENDENCY TESTS
// ==================================================

for (const [index, provider] of [
    undefined,
    null,
    {},
    [],
    { payments: null },
    { payments: {} },
    { payments: { fetch: null } },
    { payments: { fetch: "invalid" } }
].entries()) {

    test(`Reject invalid provider ${index}`, () => {

        assert.throws(
            () => validatePaymentProviderClient(provider),
            { code: "INVALID_PAYMENT_PROVIDER" }
        );
    });
}

test("Accept valid provider dependency", () => {

    const provider = {
        payments: {
            fetch() {}
        }
    };

    assert.equal(
        validatePaymentProviderClient(provider),
        provider
    );
});

for (const [index, options] of [
    null,
    [],
    true,
    "invalid",
    { retry: true },
    { timeoutMs: 100, unexpected: true },
    { [Symbol("unexpected")]: true }
].entries()) {

    test(`Reject invalid adapter options ${index}`, () => {

        assert.throws(
            () => createRazorpayPaymentAdapter(
                { payments: { fetch() {} } },
                options
            ),
            { code: "INVALID_FETCH_OPTIONS" }
        );
    });
}

test("Adapter interface is immutable", () => {

    const f = fixture();

    assert.equal(Object.isFrozen(f.adapter), true);

    assert.deepEqual(
        Object.keys(f.adapter).sort(),
        ["fetchCapturedPayment", "fetchPayment"]
    );
});


// ==================================================
// 4. PAYMENT IDENTITY TESTS
// ==================================================

const invalidIds = [
    undefined,
    null,
    1,
    true,
    {},
    [],
    "",
    " ",
    "invalid",
    "pay_",
    "order_",
    "pay_bad-id",
    "pay_bad_id",
    "pay_bad.id",
    "pay_bad/id",
    "pay_bad id",
    "pay_abc\n",
    "pay_abc\r",
    "pay_abc\0",
    "pay_" + "a".repeat(97)
];

for (const [index, value] of invalidIds.entries()) {

    test(`Reject invalid payment ID ${index}`, async () => {

        const f = fixture();

        await assert.rejects(
            () => f.adapter.fetchPayment(value, orderId),
            { code: "INVALID_PROVIDER_PAYMENT_ID" }
        );

        assert.equal(f.calls.length, 0);
    });
}

for (const [index, value] of [
    undefined,
    null,
    1,
    true,
    {},
    [],
    "",
    " ",
    "invalid",
    "order_",
    "pay_abc",
    "order_bad-id",
    "order_bad_id",
    "order_bad.id",
    "order_bad/id",
    "order_bad id",
    "order_abc\n",
    "order_abc\r",
    "order_abc\0",
    "order_" + "a".repeat(95)
].entries()) {

    test(`Reject invalid order ID ${index}`, async () => {

        const f = fixture();

        await assert.rejects(
            () => f.adapter.fetchPayment(paymentId, value),
            { code: "INVALID_PROVIDER_ORDER_ID" }
        );

        assert.equal(f.calls.length, 0);
    });
}

test("Accept maximum length provider identifiers", () => {

    const maxPaymentId = "pay_" + "a".repeat(96);
    const maxOrderId = "order_" + "b".repeat(94);

    assert.deepEqual(
        validateFetchIdentity(maxPaymentId, maxOrderId),
        {
            paymentId: maxPaymentId,
            orderId: maxOrderId
        }
    );
});

test("Validated identity is immutable", () => {

    assert.equal(
        Object.isFrozen(
            validateFetchIdentity(paymentId, orderId)
        ),
        true
    );
});


// ==================================================
// 5. VALID PROVIDER OBSERVATIONS
// ==================================================

test("Fetch valid captured payment", async () => {

    const f = fixture();

    assert.deepEqual(
        await f.adapter.fetchPayment(paymentId, orderId),
        payment
    );

    assert.deepEqual(f.calls, [paymentId]);
});

for (const status of [
    "created",
    "authorized",
    "captured",
    "refunded",
    "failed"
]) {

    test(`Observe provider status ${status}`, async () => {

        const observed = {
            ...payment,
            status,
            captured: ["captured", "refunded"].includes(status),
            amount_refunded:
                status === "refunded" ? payment.amount : 0
        };

        const f = fixture(() => observed);

        assert.deepEqual(
            await f.adapter.fetchPayment(paymentId, orderId),
            observed
        );

        assert.equal(f.calls.length, 1);
    });
}


// ==================================================
// 6. MALFORMED PROVIDER RESPONSES
// ==================================================

for (const [index, response] of [
    undefined,
    null,
    true,
    false,
    1,
    "",
    "invalid",
    [],
    {}
].entries()) {

    test(`Reject malformed provider response ${index}`, async () => {

        const f = fixture(() => response);

        await assert.rejects(
            () => f.adapter.fetchPayment(paymentId, orderId),
            { code: "INVALID_PROVIDER_PAYMENT" }
        );

        assert.equal(f.calls.length, 1);
    });
}

const malformedFields = [
    ["entity", "order"],
    ["entity", null],
    ["id", "invalid"],
    ["id", null],
    ["order_id", "invalid"],
    ["order_id", null],
    ["amount", 0],
    ["amount", -1],
    ["amount", 1.5],
    ["amount", "119900"],
    ["amount", 10000000000],
    ["amount", NaN],
    ["amount", Infinity],
    ["currency", "inr"],
    ["currency", "IN"],
    ["currency", "INRR"],
    ["currency", "123"],
    ["currency", null],
    ["status", "unknown"],
    ["status", "CAPTURED"],
    ["status", null],
    ["captured", "true"],
    ["captured", 1],
    ["captured", null],
    ["amount_refunded", -1],
    ["amount_refunded", 119901],
    ["amount_refunded", 0.5],
    ["amount_refunded", "0"],
    ["amount_refunded", null],
    ["amount_refunded", NaN]
];

for (const [index, [field, value]] of malformedFields.entries()) {

    test(`Reject malformed ${field} ${index}`, async () => {

        const f = fixture(() => ({
            ...payment,
            [field]: value
        }));

        await assert.rejects(
            () => f.adapter.fetchPayment(paymentId, orderId),
            { code: "INVALID_PROVIDER_PAYMENT" }
        );
    });
}

for (const field of Object.keys(payment)) {

    test(`Reject missing provider field ${field}`, async () => {

        const response = { ...payment };

        delete response[field];

        const f = fixture(() => response);

        await assert.rejects(
            () => f.adapter.fetchPayment(paymentId, orderId),
            { code: "INVALID_PROVIDER_PAYMENT" }
        );
    });
}


// ==================================================
// 7. PROVIDER IDENTITY MISMATCH
// ==================================================

test("Reject different provider payment ID", async () => {

    const f = fixture(() => ({
        ...payment,
        id: "pay_Different001"
    }));

    await assert.rejects(
        () => f.adapter.fetchPayment(paymentId, orderId),
        { code: "PAYMENT_IDENTITY_MISMATCH" }
    );
});

test("Reject different provider order ID", async () => {

    const f = fixture(() => ({
        ...payment,
        order_id: "order_Different001"
    }));

    await assert.rejects(
        () => f.adapter.fetchPayment(paymentId, orderId),
        { code: "PAYMENT_IDENTITY_MISMATCH" }
    );
});


// ==================================================
// 8. STRICT CAPTURE VERIFICATION
// ==================================================

test("Accept exact captured payment", async () => {

    const f = fixture();

    assert.deepEqual(
        await f.adapter.fetchCapturedPayment(expected),
        payment
    );

    assert.equal(f.calls.length, 1);
});

for (const amount of [1, 119899, 119901, 9999999999]) {

    test(`Reject mismatched capture amount ${amount}`, async () => {

        const f = fixture(() => ({
            ...payment,
            amount
        }));

        await assert.rejects(
            () => f.adapter.fetchCapturedPayment(expected),
            error => error.status === 409
        );

        assert.equal(f.calls.length, 1);
    });
}

for (const currency of ["USD", "EUR", "GBP", "JPY"]) {

    test(`Reject capture currency ${currency}`, async () => {

        const f = fixture(() => ({
            ...payment,
            currency
        }));

        await assert.rejects(
            () => f.adapter.fetchCapturedPayment(expected),
            error => error.status === 409
        );
    });
}

for (const status of [
    "created",
    "authorized",
    "failed",
    "refunded"
]) {

    test(`Reject non-captured status ${status}`, async () => {

        const f = fixture(() => ({
            ...payment,
            status,
            captured: false
        }));

        await assert.rejects(
            () => f.adapter.fetchCapturedPayment(expected),
            { code: "PAYMENT_NOT_CAPTURED" }
        );
    });
}

test("Reject false captured flag", async () => {

    const f = fixture(() => ({
        ...payment,
        captured: false
    }));

    await assert.rejects(
        () => f.adapter.fetchCapturedPayment(expected),
        { code: "PAYMENT_NOT_CAPTURED" }
    );
});

for (const refund of [1, 100, 119899, 119900]) {

    test(`Reject refunded capture amount ${refund}`, async () => {

        const f = fixture(() => ({
            ...payment,
            amount_refunded: refund
        }));

        await assert.rejects(
            () => f.adapter.fetchCapturedPayment(expected),
            { code: "PAYMENT_REFUND_DETECTED" }
        );
    });
}

for (const [index, amount] of [
    undefined,
    null,
    true,
    false,
    0,
    -1,
    1.5,
    "119900",
    10000000000,
    NaN,
    Infinity
].entries()) {

    test(`Reject invalid expected amount ${index}`, async () => {

        const f = fixture();

        await assert.rejects(
            () => f.adapter.fetchCapturedPayment({
                ...expected,
                amount
            }),
            { code: "INVALID_EXPECTED_PAYMENT" }
        );

        assert.equal(f.calls.length, 0);
    });
}

for (const [index, value] of [
    undefined,
    null,
    [],
    true,
    "invalid"
].entries()) {

    test(`Reject invalid expected context ${index}`, async () => {

        const f = fixture();

        await assert.rejects(
            () => f.adapter.fetchCapturedPayment(value),
            { code: "INVALID_EXPECTED_PAYMENT" }
        );

        assert.equal(f.calls.length, 0);
    });
}


// ==================================================
// 9. TIMEOUT AND PROVIDER FAILURE
// ==================================================

test("Sanitize synchronous provider failure", async () => {

    const f = fixture(() => {
        throw new Error("SYNTHETIC_PRIVATE_ERROR");
    });

    await assert.rejects(
        () => f.adapter.fetchPayment(paymentId, orderId),
        error => {

            assert.ok(error instanceof ProviderFetchError);

            assert.equal(error.status, 503);

            assert.equal(
                error.message.includes("SYNTHETIC_PRIVATE_ERROR"),
                false
            );

            return true;
        }
    );

    assert.equal(f.calls.length, 1);
});

test("Sanitize asynchronous provider rejection", async () => {

    const f = fixture(() =>
        Promise.reject(new Error("Synthetic rejection"))
    );

    await assert.rejects(
        () => f.adapter.fetchPayment(paymentId, orderId),
        { code: "PROVIDER_PAYMENT_FETCH_FAILED" }
    );

    assert.equal(f.calls.length, 1);
});

test("Timeout performs no application-level retry", async () => {

    const f = fixture(
        () => new Promise(() => {}),
        { timeoutMs: 100 }
    );

    await assert.rejects(
        () => f.adapter.fetchPayment(paymentId, orderId),
        { code: "PROVIDER_PAYMENT_FETCH_FAILED" }
    );

    assert.equal(f.calls.length, 1);
});

test("Late provider rejection is handled", async () => {

    let rejectLate;

    const f = fixture(
        () => new Promise((_, reject) => {
            rejectLate = reject;
        }),
        { timeoutMs: 100 }
    );

    await assert.rejects(
        () => f.adapter.fetchPayment(paymentId, orderId),
        { code: "PROVIDER_PAYMENT_FETCH_FAILED" }
    );

    rejectLate(new Error("Synthetic late rejection"));

    await new Promise(resolve => setImmediate(resolve));

    assert.equal(f.calls.length, 1);
});

test("Reject invalid timeout operation", async () => {

    await assert.rejects(
        () => waitForPaymentFetch(null, 100),
        { code: "INVALID_FETCH_OPERATION" }
    );
});

test("Return successful bounded operation", async () => {

    assert.equal(
        await waitForPaymentFetch(() => "success", 100),
        "success"
    );
});


// ==================================================
// 10. RESPONSE PRIVACY
// ==================================================

test("Remove private provider fields", async () => {

    const f = fixture(() => ({
        ...payment,
        email: "synthetic@example.test",
        contact: "synthetic-contact",
        card: { private: true },
        notes: { private: true },
        vpa: "synthetic-vpa",
        bank: "synthetic-bank",
        error_description: "synthetic-error"
    }));

    const observed =
        await f.adapter.fetchPayment(paymentId, orderId);

    assert.deepEqual(observed, payment);

    assert.equal(Object.isFrozen(observed), true);
});

test("Serialization does not mutate provider response", () => {

    const response = Object.freeze({
        ...payment,
        privateData: "synthetic"
    });

    const result = serializePaymentObservation(response);

    assert.equal(response.privateData, "synthetic");

    assert.equal(
        Object.hasOwn(result, "privateData"),
        false
    );
});

test("Serialized observation is immutable", () => {

    const result = serializePaymentObservation(payment);

    assert.throws(() => {
        result.amount = 1;
    }, TypeError);
});


// ==================================================
// 11. CONCURRENT PAYMENT FETCHING
// ==================================================

test("Twenty concurrent observations remain independent", async () => {

    const f = fixture(id => ({
        ...payment,
        id
    }));

    const ids = Array.from(
        { length: 20 },
        (_, index) => `pay_Concurrent${index}`
    );

    const results = await Promise.all(
        ids.map(id =>
            f.adapter.fetchPayment(id, orderId)
        )
    );

    assert.equal(results.length, 20);
    assert.equal(f.calls.length, 20);

    assert.deepEqual(
        results.map(result => result.id),
        ids
    );
});

test("Concurrent failure does not corrupt valid observation", async () => {

    const f = fixture(id => {

        if (id === "pay_Failing001") {
            throw new Error("Synthetic failure");
        }

        return {
            ...payment,
            id
        };
    });

    const results = await Promise.allSettled([
        f.adapter.fetchPayment(paymentId, orderId),
        f.adapter.fetchPayment("pay_Failing001", orderId)
    ]);

    assert.equal(results[0].status, "fulfilled");
    assert.equal(results[1].status, "rejected");

    assert.equal(results[0].value.id, paymentId);

    assert.equal(
        results[1].reason.code,
        "PROVIDER_PAYMENT_FETCH_FAILED"
    );

    assert.equal(f.calls.length, 2);
});
