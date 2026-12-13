"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const p = require("../utils/paymentValidation");

function rejects(operation, code, status) {
    assert.throws(operation, error => {
        assert.ok(error instanceof p.PaymentError);
        assert.equal(error.code, code);

        if (status !== undefined) {
            assert.equal(error.status, status);
        }

        return true;
    });
}

function cases(label, values, operation) {
    values.forEach((value, index) => {
        test(`${label} [${index + 1}]`, () => {
            operation(value);
        });
    });
}

// ================================================
// 1. INTERNAL IDENTIFIERS
// ================================================

const validIds = [
    1, 42, 2147483647,
    "1", "42", "2147483647"
];

const invalidIds = [
    undefined, null, true, false,
    {}, [], [1], 0, -1, 1.5,
    NaN, Infinity, -Infinity,
    2147483648, Number.MAX_SAFE_INTEGER,
    "", " ", "0", "-1", "1.5",
    "1e3", "0x10", " 1", "1 ",
    "1\n", "2147483648",
    "1 OR 1=1", "1; DROP TABLE orders"
];

cases("Valid order ID", validIds, value => {
    assert.equal(
        p.validateOrderId(value),
        Number(value)
    );
});

cases("Invalid order ID", invalidIds, value => {
    rejects(
        () => p.validateOrderId(value),
        "INVALID_ORDER_ID",
        400
    );
});

cases("Valid customer ID", validIds, value => {
    assert.equal(
        p.validateCustomerId(value),
        Number(value)
    );
});

cases("Invalid customer ID", invalidIds, value => {
    rejects(
        () => p.validateCustomerId(value),
        "INVALID_CUSTOMER_ID",
        401
    );
});

// ================================================
// 2. PROVIDER IDENTIFIERS
// ================================================

for (const [prefix, validator] of [
    ["order_", p.isValidRazorpayOrderId],
    ["pay_", p.isValidRazorpayPaymentId]
]) {
    cases(`${prefix} valid identifier`, [
        `${prefix}A`,
        `${prefix}Test123`,
        prefix + "a".repeat(100 - prefix.length)
    ], value => {
        assert.equal(validator(value), true);
    });

    cases(`${prefix} invalid identifier`, [
        undefined, null, 123, true, {},
        [], "", prefix,
        "wrong_Test123",
        `${prefix}a-b`,
        `${prefix}a_b`,
        `${prefix}a b`,
        `${prefix}a\n`,
        `${prefix}a\r`,
        `${prefix}a\u0000`,
        `${prefix}a\u2028`,
        `${prefix}a\u2029`,
        `${prefix}a|b`,
        `${prefix}a/b`,
        `${prefix}a?b`,
        `${prefix}é`,
        prefix + "a".repeat(101 - prefix.length)
    ], value => {
        assert.equal(validator(value), false);
    });
}

// ================================================
// 3. SIGNATURE FORMAT
// ================================================

cases("Valid hexadecimal signature", [
    "a".repeat(64),
    "A".repeat(64),
    "0".repeat(64),
    "0123456789abcdef".repeat(4)
], value => {
    assert.equal(
        p.isValidPaymentSignature(value),
        true
    );
});

cases("Invalid hexadecimal signature", [
    undefined, null, 123, {}, [],
    "", "a".repeat(63),
    "a".repeat(65),
    "g".repeat(64),
    "a".repeat(63) + "\n",
    "a".repeat(63) + " ",
    "a".repeat(63) + "\u0000"
], value => {
    assert.equal(
        p.isValidPaymentSignature(value),
        false
    );
});

// ================================================
// 4. RECEIPT VALIDATION
// ================================================

cases("Valid receipt", [
    "a", "order_123",
    "test-receipt",
    "A".repeat(40)
], value => {
    assert.equal(p.isValidReceipt(value), true);
});

cases("Invalid receipt", [
    undefined, null, 123, {}, [],
    "", " ", "test receipt",
    "test.receipt", "test/receipt",
    "test\n", "test\r",
    "test\u0000",
    "test\u2028", "test\u2029",
    "a".repeat(41)
], value => {
    assert.equal(p.isValidReceipt(value), false);
});

// ================================================
// 5. EXACT MONETARY CONVERSION
// ================================================

const conversions = [
    ["0.01", 1],
    ["0.09", 9],
    ["0.10", 10],
    ["0.29", 29],
    ["0.99", 99],
    ["1", 100],
    ["1.1", 110],
    ["1.01", 101],
    ["19.99", 1999],
    ["499.00", 49900],
    ["1199.00", 119900],
    ["1499.99", 149999],
    ["99999999.99", 9999999999]
];

cases("Exact rupee conversion", conversions, pair => {
    assert.equal(
        p.rupeesToPaise(pair[0]),
        pair[1]
    );
});

cases("Invalid rupee amount", [
    undefined, null, true, false,
    {}, [], 499, 0.29,
    NaN, Infinity,
    "", " ", "0", "0.00",
    "-1", "+1", ".29", "1.",
    "1.001", "1e3", "0x10",
    "1,199.00", " 499", "499 ",
    "499\n", "499\r",
    "499\u2028", "499\u2029",
    "499\u0000",
    "100000000", "100000000.00"
], value => {
    rejects(
        () => p.rupeesToPaise(value),
        "INVALID_ORDER_AMOUNT",
        500
    );
});

// Deterministic monetary precision regression.

for (let i = 1; i <= 100; i++) {
    test(`Exact monetary regression ${i}`, () => {
        const paise = (i * 7919) % 1000000;

        const rupees =
            Math.floor(paise / 100) +
            "." +
            String(paise % 100).padStart(2, "0");

        assert.equal(
            p.rupeesToPaise(rupees),
            paise
        );
    });
}

// ================================================
// 6. INTEGER PAISE VALIDATION
// ================================================

cases("Valid integer paise", [
    1, 29, 49900,
    9999999999
], value => {
    assert.equal(p.isValidAmountPaise(value), true);
});

cases("Invalid integer paise", [
    undefined, null, true, false,
    {}, [], "", "49900",
    0, -1, 1.5, NaN, Infinity,
    10000000000,
    Number.MAX_SAFE_INTEGER
], value => {
    assert.equal(p.isValidAmountPaise(value), false);
});

cases("Valid stored amount", [
    1, 49900, 9999999999,
    "1", "49900", "9999999999"
], value => {
    assert.equal(
        p.normalizeStoredAmountPaise(value),
        Number(value)
    );
});

cases("Invalid stored amount", [
    undefined, null, true, {},
    [], 0, -1, 1.5,
    NaN, Infinity,
    "", "0", "-1", "1.0",
    "01", "1e3", " 1", "1 ",
    "1\n", "1\u2028", "1\u2029",
    "10000000000"
], value => {
    rejects(
        () => p.normalizeStoredAmountPaise(value),
        "INVALID_STORED_AMOUNT",
        500
    );
});

// ================================================
// 7. CURRENCY VALIDATION
// ================================================

test("INR currency accepted", () => {
    assert.equal(p.isValidCurrency("INR"), true);
});

cases("Unsupported currency", [
    undefined, null, 123, {},
    "", "inr", "Inr", "USD",
    "EUR", "GBP", " INR", "INR "
], value => {
    assert.equal(p.isValidCurrency(value), false);
});

// ================================================
// 8. CREATE PAYMENT REQUEST
// ================================================

test("Valid create payment request", () => {
    assert.deepEqual(
        p.validateCreatePaymentRequest({
            order_id: "42"
        }),
        { order_id: 42 }
    );
});

cases("Invalid payment request body", [
    undefined, null, true, 123,
    "", [], [1], new Date()
], value => {
    rejects(
        () => p.validateCreatePaymentRequest(value),
        "INVALID_PAYMENT_BODY",
        400
    );
});

cases("Unexpected create payment fields", [
    {},
    { order_id: 1, amount: 1 },
    { order_id: 1, currency: "USD" },
    { order_id: 1, customer_id: 2 },
    { order_id: 1, payment_status: "paid" },
    { order_id: 1, inventory_deducted: true },
    JSON.parse(
        '{"order_id":1,"__proto__":{"admin":true}}'
    )
], value => {
    rejects(
        () => p.validateCreatePaymentRequest(value),
        "INVALID_PAYMENT_FIELDS",
        400
    );
});

// ================================================
// 9. VERIFY PAYMENT REQUEST
// ================================================

const verifyBody = {
    order_id: 1,
    razorpay_order_id: "order_Test123",
    razorpay_payment_id: "pay_Test123",
    razorpay_signature: "a".repeat(64)
};

test("Valid verify payment request", () => {
    assert.deepEqual(
        p.validateVerifyPaymentRequest(verifyBody),
        verifyBody
    );
});

test("Signature normalized to lowercase", () => {
    const result = p.validateVerifyPaymentRequest({
        ...verifyBody,
        razorpay_signature: "A".repeat(64)
    });

    assert.equal(
        result.razorpay_signature,
        "a".repeat(64)
    );
});

for (const field of Object.keys(verifyBody)) {
    test(`Missing verify field: ${field}`, () => {
        const body = { ...verifyBody };

        delete body[field];

        rejects(
            () => p.validateVerifyPaymentRequest(body),
            "INVALID_PAYMENT_FIELDS",
            400
        );
    });
}

for (const [field, value, code] of [
    ["order_id", 0, "INVALID_ORDER_ID"],
    [
        "razorpay_order_id",
        "invalid",
        "INVALID_PROVIDER_ORDER_ID"
    ],
    [
        "razorpay_payment_id",
        "invalid",
        "INVALID_PROVIDER_PAYMENT_ID"
    ],
    [
        "razorpay_signature",
        "invalid",
        "INVALID_PAYMENT_SIGNATURE"
    ]
]) {
    test(`Invalid verify field: ${field}`, () => {
        rejects(
            () => p.validateVerifyPaymentRequest({
                ...verifyBody,
                [field]: value
            }),
            code,
            400
        );
    });
}

test("Verify request rejects client amount", () => {
    rejects(
        () => p.validateVerifyPaymentRequest({
            ...verifyBody,
            amount: 1
        }),
        "INVALID_PAYMENT_FIELDS",
        400
    );
});

// ================================================
// 10. PROVIDER ORDER RESPONSE
// ================================================

const providerOrder = {
    id: "order_Test123",
    entity: "order",
    amount: 49900,
    currency: "INR",
    receipt: "integration_test",
    status: "created"
};

const expectedOrder = {
    amount: 49900,
    receipt: "integration_test"
};

test("Valid provider order", () => {
    const result = p.validateProviderOrder(
        providerOrder,
        expectedOrder
    );

    assert.equal(result.id, providerOrder.id);
    assert.equal(result.amount, 49900);
});

cases("Invalid provider order response", [
    null, [], {},
    { ...providerOrder, id: "invalid" },
    { ...providerOrder, entity: "payment" },
    { ...providerOrder, amount: "49900" },
    { ...providerOrder, amount: 0 },
    { ...providerOrder, currency: "USD" },
    { ...providerOrder, receipt: null },
    { ...providerOrder, status: "unknown" }
], value => {
    rejects(
        () => p.validateProviderOrder(
            value,
            expectedOrder
        ),
        "INVALID_PROVIDER_ORDER",
        502
    );
});

cases("Provider order mismatch", [
    { ...providerOrder, amount: 1 },
    { ...providerOrder, receipt: "other_receipt" }
], value => {
    rejects(
        () => p.validateProviderOrder(
            value,
            expectedOrder
        ),
        "PROVIDER_ORDER_MISMATCH",
        502
    );
});

cases("Invalid expected provider order", [
    null, {},
    { ...expectedOrder, amount: 0 },
    { ...expectedOrder, receipt: "" }
], value => {
    rejects(
        () => p.validateProviderOrder(
            providerOrder,
            value
        ),
        "INVALID_EXPECTED_ORDER",
        500
    );
});

// ================================================
// 11. PROVIDER PAYMENT OBSERVATION
// ================================================

const payment = {
    id: "pay_Test123",
    entity: "payment",
    order_id: "order_Test123",
    amount: 49900,
    currency: "INR",
    status: "captured",
    captured: true,
    amount_refunded: 0
};

const expectedPayment = {
    paymentId: "pay_Test123",
    orderId: "order_Test123",
    amount: 49900
};

test("Valid provider payment observation", () => {
    const result = p.validateProviderPayment(payment);

    assert.equal(result.id, payment.id);
    assert.equal(result.amount, 49900);
    assert.equal(result.captured, true);
});

cases("Invalid provider payment", [
    null, [], {},
    { ...payment, entity: "order" },
    { ...payment, id: "invalid" },
    { ...payment, order_id: "invalid" },
    { ...payment, amount: "49900" },
    { ...payment, amount: 0 },
    { ...payment, currency: "inr" },
    { ...payment, currency: "IN" },
    { ...payment, status: "unknown" },
    { ...payment, captured: "true" },
    { ...payment, captured: 1 },
    { ...payment, amount_refunded: -1 },
    { ...payment, amount_refunded: 49901 },
    { ...payment, amount_refunded: 0.5 },
    { ...payment, amount_refunded: "0" },
    { ...payment, amount_refunded: undefined }
], value => {
    rejects(
        () => p.validateProviderPayment(value),
        "INVALID_PROVIDER_PAYMENT",
        502
    );
});

for (const status of p.PROVIDER_PAYMENT_STATUSES) {
    test(`Observe provider status: ${status}`, () => {
        const result = p.validateProviderPayment({
            ...payment,
            status,
            captured:
                status === "captured" ||
                status === "refunded",
            amount_refunded:
                status === "refunded" ? 49900 : 0
        });

        assert.equal(result.status, status);
    });
}

// ================================================
// 12. CAPTURE ELIGIBILITY
// ================================================

test("Valid captured payment", () => {
    const result = p.validateCapturedPayment(
        payment,
        expectedPayment
    );

    assert.equal(result.status, "captured");
});

cases("Captured payment identity mismatch", [
    { ...payment, id: "pay_Other123" },
    { ...payment, order_id: "order_Other123" }
], value => {
    rejects(
        () => p.validateCapturedPayment(
            value,
            expectedPayment
        ),
        "PAYMENT_IDENTITY_MISMATCH",
        409
    );
});

cases("Captured payment amount mismatch", [
    { ...payment, amount: 1 },
    { ...payment, amount: 49901 },
    { ...payment, currency: "USD" }
], value => {
    rejects(
        () => p.validateCapturedPayment(
            value,
            expectedPayment
        ),
        "PAYMENT_AMOUNT_MISMATCH",
        409
    );
});

cases("Uncaptured payment rejected", [
    { ...payment, captured: false },
    {
        ...payment,
        status: "authorized",
        captured: false
    },
    {
        ...payment,
        status: "failed",
        captured: false
    },
    {
        ...payment,
        status: "created",
        captured: false
    }
], value => {
    rejects(
        () => p.validateCapturedPayment(
            value,
            expectedPayment
        ),
        "PAYMENT_NOT_CAPTURED",
        409
    );
});

cases("Refunded amount prevents fulfillment", [
    { ...payment, amount_refunded: 1 },
    { ...payment, amount_refunded: 100 },
    { ...payment, amount_refunded: 49900 }
], value => {
    rejects(
        () => p.validateCapturedPayment(
            value,
            expectedPayment
        ),
        "PAYMENT_REFUND_DETECTED",
        409
    );
});

cases("Invalid expected captured payment", [
    null, {},
    { ...expectedPayment, paymentId: "invalid" },
    { ...expectedPayment, orderId: "invalid" },
    { ...expectedPayment, amount: 0 }
], value => {
    rejects(
        () => p.validateCapturedPayment(
            payment,
            value
        ),
        "INVALID_EXPECTED_PAYMENT",
        500
    );
});
