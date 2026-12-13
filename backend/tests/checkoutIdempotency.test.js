
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
    createHash
} = require("node:crypto");

const {
    MIN_KEY_LENGTH,
    MAX_KEY_LENGTH,
    MAX_SHIPPING_ADDRESS_LENGTH,
    FINGERPRINT_VERSION,
    CheckoutError,
    isValidIdempotencyKey,
    validateIdempotencyKey,
    isValidFingerprint,
    normalizeShippingAddress,
    normalizeCheckoutRequest,
    createCheckoutFingerprint,
    fingerprintsMatch,
    assertMatchingFingerprint,
    acquireCheckoutLock,
    findExistingCheckout,
    prepareCheckout
} = require("../utils/checkoutIdempotency");

// ======================================================
// 1. TEST FIXTURES
// ======================================================

const KEY = "checkout_test_key_001";

const BODY = {
    shipping_address: "Synthetic test address"
};

const HASH = createCheckoutFingerprint(1, BODY);

function hasCode(code, status = 400) {

    return error =>
        error instanceof CheckoutError &&
        error.code === code &&
        error.status === status;
}

function mockClient(steps = []) {

    let index = 0;

    const client = {

        async query(sql, params) {

            assert.ok(
                index < steps.length,
                "Unexpected SQL query"
            );

            const step = steps[index++];

            if (step.sql) {
                assert.match(sql, step.sql);
            }

            if (step.params) {
                assert.deepEqual(params, step.params);
            }

            if (step.error) {
                throw step.error;
            }

            return {
                rows: step.rows || []
            };
        },

        release() {
            throw new Error(
                "Utility must not release caller's client"
            );
        },

        assertComplete() {
            assert.equal(index, steps.length);
        }
    };

    return client;
}

function lockStep(customerId = 1) {

    return {
        sql: /pg_advisory_xact_lock/i,
        params: [90211, customerId],
        rows: []
    };
}

function lookupStep(rows = [], customerId = 1) {

    return {
        sql: /WHERE user_id = \$1\s+AND idempotency_key = \$2\s+FOR UPDATE/i,
        params: [customerId, KEY],
        rows
    };
}

// ======================================================
// 2. CONSTANTS AND ERROR CLASS
// ======================================================

test("constants match checkout contract", () => {

    assert.equal(MIN_KEY_LENGTH, 16);
    assert.equal(MAX_KEY_LENGTH, 100);
    assert.equal(MAX_SHIPPING_ADDRESS_LENGTH, 2000);
    assert.equal(FINGERPRINT_VERSION, 1);
});

test("CheckoutError preserves error metadata", () => {

    const error = new CheckoutError(
        "TEST_ERROR",
        "Synthetic error",
        409
    );

    assert.equal(error.name, "CheckoutError");
    assert.equal(error.code, "TEST_ERROR");
    assert.equal(error.message, "Synthetic error");
    assert.equal(error.status, 409);
    assert.ok(error instanceof Error);
});

// ======================================================
// 3. IDEMPOTENCY KEY VALIDATION
// ======================================================

const validKeys = [
    "a".repeat(16),
    "a".repeat(100),
    "Checkout_Key-123456",
    "1234567890123456",
    KEY
];

validKeys.forEach((key, index) => {

    test(`valid idempotency key ${index + 1}`, () => {

        assert.equal(
            isValidIdempotencyKey(key),
            true
        );

        assert.equal(
            validateIdempotencyKey(key),
            key
        );
    });
});

const invalidKeys = [
    undefined,
    null,
    true,
    false,
    1234567890123456,
    [],
    {},
    "",
    "a".repeat(15),
    "a".repeat(101),
    " checkout_test_key",
    "checkout_test_key ",
    "checkout.test.key",
    "checkout/test/key",
    "checkout@test_key",
    "checkout_test_key\n",
    "checkout_test_key\r",
    "checkout_test_key\t",
    "checkout_test_key\u0000",
    "checkout_test_key_😀"
];

invalidKeys.forEach((key, index) => {

    test(`invalid idempotency key ${index + 1}`, () => {

        assert.equal(
            isValidIdempotencyKey(key),
            false
        );

        assert.throws(
            () => validateIdempotencyKey(key),
            hasCode("INVALID_IDEMPOTENCY_KEY")
        );
    });
});

// ======================================================
// 4. FINGERPRINT FORMAT
// ======================================================

const validFingerprints = [
    HASH,
    "a".repeat(64),
    "0".repeat(64),
    "abcdef0123456789".repeat(4)
];

validFingerprints.forEach((value, index) => {

    test(`valid fingerprint ${index + 1}`, () => {

        assert.equal(
            isValidFingerprint(value),
            true
        );
    });
});

const invalidFingerprints = [
    undefined,
    null,
    true,
    123,
    [],
    {},
    "",
    "a".repeat(63),
    "a".repeat(65),
    "A".repeat(64),
    "g".repeat(64),
    "a".repeat(63) + "\n",
    "a".repeat(63) + " "
];

invalidFingerprints.forEach((value, index) => {

    test(`invalid fingerprint ${index + 1}`, () => {

        assert.equal(
            isValidFingerprint(value),
            false
        );
    });
});

// ======================================================
// 5. SHIPPING ADDRESS NORMALIZATION
// ======================================================

const validAddresses = [
    ["Address A", "Address A"],
    ["  Address A  ", "Address A"],
    ["\nAddress A\n", "Address A"],
    ["Line 1\r\nLine 2", "Line 1\nLine 2"],
    ["Line 1\rLine 2", "Line 1\nLine 2"],
    ["House  123", "House  123"],
    ["Cafe\u0301", "Café"],
    ["लखनऊ, उत्तर प्रदेश", "लखनऊ, उत्तर प्रदेश"],
    ["A".repeat(2000), "A".repeat(2000)],
    ["Line 1\tLine 2", "Line 1\tLine 2"]
];

validAddresses.forEach(([input, expected], index) => {

    test(`normalize shipping address ${index + 1}`, () => {

        assert.equal(
            normalizeShippingAddress(input),
            expected
        );
    });
});

const invalidAddresses = [
    undefined,
    null,
    true,
    false,
    123,
    [],
    {},
    "",
    "   ",
    "\n\t",
    "A".repeat(2001),
    "Address\u0000A",
    "Address\u0001A",
    "Address\u0008A",
    "Address\u000BA",
    "Address\u000CA",
    "Address\u001FA",
    "Address\u007FA"
];

invalidAddresses.forEach((value, index) => {

    test(`invalid shipping address ${index + 1}`, () => {

        assert.throws(
            () => normalizeShippingAddress(value),
            hasCode("INVALID_SHIPPING_ADDRESS")
        );
    });
});

// ======================================================
// 6. CHECKOUT REQUEST VALIDATION
// ======================================================

test("normalizes checkout request", () => {

    assert.deepEqual(
        normalizeCheckoutRequest({
            shipping_address: " Address A "
        }),
        {
            shipping_address: "Address A"
        }
    );
});

test("accepts null-prototype checkout object", () => {

    const body = Object.create(null);

    body.shipping_address = "Address A";

    assert.deepEqual(
        normalizeCheckoutRequest(body),
        {
            shipping_address: "Address A"
        }
    );
});

const invalidBodies = [
    undefined,
    null,
    true,
    123,
    "Address A",
    [],
    new Date()
];

invalidBodies.forEach((body, index) => {

    test(`invalid checkout body ${index + 1}`, () => {

        assert.throws(
            () => normalizeCheckoutRequest(body),
            hasCode("INVALID_CHECKOUT_REQUEST")
        );
    });
});

test("rejects missing shipping address", () => {

    assert.throws(
        () => normalizeCheckoutRequest({}),
        hasCode("INVALID_SHIPPING_ADDRESS")
    );
});

const unsupportedFields = [
    "user_id",
    "total_amount",
    "price",
    "discount",
    "payment_status",
    "status",
    "items",
    "idempotency_key",
    "checkout_fingerprint",
    "reserved_stock",
    "role"
];

unsupportedFields.forEach(field => {

    test(`rejects client-controlled ${field}`, () => {

        assert.throws(
            () => normalizeCheckoutRequest({
                ...BODY,
                [field]: "untrusted"
            }),
            hasCode("UNSUPPORTED_CHECKOUT_FIELD")
        );
    });
});

test("rejects prototype-related JSON field", () => {

    const body = JSON.parse(
        '{"shipping_address":"Address A","__proto__":{}}'
    );

    assert.throws(
        () => normalizeCheckoutRequest(body),
        hasCode("UNSUPPORTED_CHECKOUT_FIELD")
    );
});

// ======================================================
// 7. DETERMINISTIC FINGERPRINT GENERATION
// ======================================================

test("generates canonical SHA-256 fingerprint", () => {

    const expected = createHash("sha256")
        .update(JSON.stringify({
            version: 1,
            operation: "create_order",
            customer_id: 1,
            shipping_address: BODY.shipping_address
        }), "utf8")
        .digest("hex");

    assert.equal(HASH, expected);
});

test("same request generates same fingerprint", () => {

    assert.equal(
        createCheckoutFingerprint(1, BODY),
        HASH
    );
});

test("normalized address generates same fingerprint", () => {

    assert.equal(
        createCheckoutFingerprint(1, {
            shipping_address:
                ` ${BODY.shipping_address} `
        }),
        HASH
    );
});

test("numeric and string customer IDs are equivalent", () => {

    assert.equal(
        createCheckoutFingerprint("1", BODY),
        HASH
    );
});

test("different customer changes fingerprint", () => {

    assert.notEqual(
        createCheckoutFingerprint(2, BODY),
        HASH
    );
});

test("different address changes fingerprint", () => {

    assert.notEqual(
        createCheckoutFingerprint(1, {
            shipping_address: "Different address"
        }),
        HASH
    );
});

test("Unicode-equivalent addresses match", () => {

    assert.equal(
        createCheckoutFingerprint(1, {
            shipping_address: "Cafe\u0301"
        }),
        createCheckoutFingerprint(1, {
            shipping_address: "Café"
        })
    );
});

test("equivalent line endings match", () => {

    assert.equal(
        createCheckoutFingerprint(1, {
            shipping_address: "A\r\nB"
        }),
        createCheckoutFingerprint(1, {
            shipping_address: "A\nB"
        })
    );
});

test("meaningful internal spaces remain distinct", () => {

    assert.notEqual(
        createCheckoutFingerprint(1, {
            shipping_address: "House 123"
        }),
        createCheckoutFingerprint(1, {
            shipping_address: "House  123"
        })
    );
});

const invalidCustomers = [
    undefined,
    null,
    true,
    false,
    0,
    -1,
    1.5,
    NaN,
    Infinity,
    2147483648,
    "0",
    "-1",
    "1.5",
    "1e2",
    "",
    " 1 ",
    [],
    {}
];

invalidCustomers.forEach((id, index) => {

    test(`invalid customer identity ${index + 1}`, () => {

        assert.throws(
            () => createCheckoutFingerprint(id, BODY),
            hasCode("INVALID_CUSTOMER_ID")
        );
    });
});

// ======================================================
// 8. FINGERPRINT COMPARISON
// ======================================================

test("matching fingerprints return true", () => {

    assert.equal(
        fingerprintsMatch(HASH, HASH),
        true
    );
});

test("different fingerprints return false", () => {

    assert.equal(
        fingerprintsMatch(
            "a".repeat(64),
            "b".repeat(64)
        ),
        false
    );
});

test("invalid first fingerprint returns false", () => {

    assert.equal(
        fingerprintsMatch(null, HASH),
        false
    );
});

test("invalid second fingerprint returns false", () => {

    assert.equal(
        fingerprintsMatch(HASH, null),
        false
    );
});

test("assert accepts matching fingerprints", () => {

    assert.equal(
        assertMatchingFingerprint(HASH, HASH),
        true
    );
});

test("assert rejects conflicting checkout", () => {

    assert.throws(
        () => assertMatchingFingerprint(
            "a".repeat(64),
            "b".repeat(64)
        ),
        hasCode("IDEMPOTENCY_CONFLICT", 409)
    );
});

test("assert rejects invalid stored fingerprint", () => {

    assert.throws(
        () => assertMatchingFingerprint(null, HASH),
        hasCode("INVALID_CHECKOUT_FINGERPRINT", 500)
    );
});

test("assert rejects invalid incoming fingerprint", () => {

    assert.throws(
        () => assertMatchingFingerprint(HASH, "invalid"),
        hasCode("INVALID_CHECKOUT_FINGERPRINT", 500)
    );
});

// ======================================================
// 9. TRANSACTION CLIENT VALIDATION
// ======================================================

const invalidClients = [
    null,
    undefined,
    {},
    { query() {} },
    { release() {} }
];

invalidClients.forEach((client, index) => {

    test(`invalid transaction client ${index + 1}`, async () => {

        await assert.rejects(
            () => acquireCheckoutLock(client, 1),
            hasCode("INVALID_TRANSACTION_CLIENT", 500)
        );
    });
});

// ======================================================
// 10. CUSTOMER ADVISORY LOCK
// ======================================================

test("acquires customer-specific advisory lock", async () => {

    const client = mockClient([
        lockStep(1)
    ]);

    await acquireCheckoutLock(client, 1);

    client.assertComplete();
});

test("normalizes customer ID before locking", async () => {

    const client = mockClient([
        lockStep(2)
    ]);

    await acquireCheckoutLock(client, "2");

    client.assertComplete();
});

test("rejects invalid customer before locking", async () => {

    const client = mockClient();

    await assert.rejects(
        () => acquireCheckoutLock(client, 0),
        hasCode("INVALID_CUSTOMER_ID")
    );

    client.assertComplete();
});

test("propagates advisory lock database error", async () => {

    const error = new Error("Synthetic lock failure");

    const client = mockClient([
        {
            ...lockStep(),
            error
        }
    ]);

    await assert.rejects(
        () => acquireCheckoutLock(client, 1),
        error
    );

    client.assertComplete();
});

// ======================================================
// 11. EXISTING CHECKOUT LOOKUP
// ======================================================

test("returns null for unused checkout key", async () => {

    const client = mockClient([
        lookupStep()
    ]);

    assert.equal(
        await findExistingCheckout(client, 1, KEY),
        null
    );

    client.assertComplete();
});

test("returns existing customer checkout", async () => {

    const order = {
        id: 10,
        user_id: 1,
        checkout_fingerprint: HASH
    };

    const client = mockClient([
        lookupStep([order])
    ]);

    assert.deepEqual(
        await findExistingCheckout(client, 1, KEY),
        order
    );

    client.assertComplete();
});

test("lookup is scoped to customer identity", async () => {

    const client = mockClient([
        lookupStep([], 2)
    ]);

    assert.equal(
        await findExistingCheckout(client, 2, KEY),
        null
    );

    client.assertComplete();
});

test("rejects duplicate checkout records", async () => {

    const client = mockClient([
        lookupStep([
            { id: 10 },
            { id: 11 }
        ])
    ]);

    await assert.rejects(
        () => findExistingCheckout(client, 1, KEY),
        hasCode("DUPLICATE_CHECKOUT_IDENTITY", 500)
    );

    client.assertComplete();
});

test("rejects invalid lookup customer", async () => {

    const client = mockClient();

    await assert.rejects(
        () => findExistingCheckout(client, 0, KEY),
        hasCode("INVALID_CUSTOMER_ID")
    );

    client.assertComplete();
});

test("rejects invalid lookup key", async () => {

    const client = mockClient();

    await assert.rejects(
        () => findExistingCheckout(client, 1, "short"),
        hasCode("INVALID_IDEMPOTENCY_KEY")
    );

    client.assertComplete();
});

test("propagates checkout lookup database error", async () => {

    const error = new Error("Synthetic lookup failure");

    const client = mockClient([
        {
            ...lookupStep(),
            error
        }
    ]);

    await assert.rejects(
        () => findExistingCheckout(client, 1, KEY),
        error
    );

    client.assertComplete();
});

// ======================================================
// 12. COMPLETE CHECKOUT PREPARATION
// ======================================================

test("prepares a new checkout", async () => {

    const client = mockClient([
        lockStep(),
        lookupStep()
    ]);

    const result = await prepareCheckout(
        client, 1, KEY, BODY
    );

    assert.deepEqual(result, {
        replayed: false,
        idempotency_key: KEY,
        checkout_fingerprint: HASH,
        shipping_address: BODY.shipping_address,
        existing_order: null
    });

    client.assertComplete();
});

test("replays an identical checkout", async () => {

    const order = {
        id: 10,
        user_id: 1,
        checkout_fingerprint: HASH,
        reservation_status: "active"
    };

    const client = mockClient([
        lockStep(),
        lookupStep([order])
    ]);

    const result = await prepareCheckout(
        client, 1, KEY, BODY
    );

    assert.equal(result.replayed, true);
    assert.deepEqual(result.existing_order, order);

    client.assertComplete();
});

test("rejects conflicting checkout request", async () => {

    const client = mockClient([
        lockStep(),
        lookupStep([{
            id: 10,
            checkout_fingerprint: "a".repeat(64)
        }])
    ]);

    await assert.rejects(
        () => prepareCheckout(client, 1, KEY, BODY),
        hasCode("IDEMPOTENCY_CONFLICT", 409)
    );

    client.assertComplete();
});

test("rejects corrupted stored checkout identity", async () => {

    const client = mockClient([
        lockStep(),
        lookupStep([{
            id: 10,
            checkout_fingerprint: null
        }])
    ]);

    await assert.rejects(
        () => prepareCheckout(client, 1, KEY, BODY),
        hasCode("INVALID_CHECKOUT_FINGERPRINT", 500)
    );

    client.assertComplete();
});

test("validates key before accessing database", async () => {

    const client = mockClient();

    await assert.rejects(
        () => prepareCheckout(client, 1, "short", BODY),
        hasCode("INVALID_IDEMPOTENCY_KEY")
    );

    client.assertComplete();
});

test("validates body before accessing database", async () => {

    const client = mockClient();

    await assert.rejects(
        () => prepareCheckout(client, 1, KEY, {}),
        hasCode("INVALID_SHIPPING_ADDRESS")
    );

    client.assertComplete();
});

test("validates customer before accessing database", async () => {

    const client = mockClient();

    await assert.rejects(
        () => prepareCheckout(client, 0, KEY, BODY),
        hasCode("INVALID_CUSTOMER_ID")
    );

    client.assertComplete();
});

test("permits independent checkout for another customer", async () => {

    const client = mockClient([
        lockStep(2),
        lookupStep([], 2)
    ]);

    const result = await prepareCheckout(
        client, 2, KEY, BODY
    );

    assert.equal(result.replayed, false);
    assert.notEqual(result.checkout_fingerprint, HASH);

    client.assertComplete();
});

test("replays completed order without creating inventory changes", async () => {

    const order = {
        id: 10,
        checkout_fingerprint: HASH,
        status: "confirmed",
        payment_status: "paid",
        reservation_status: "consumed"
    };

    const client = mockClient([
        lockStep(),
        lookupStep([order])
    ]);

    const result = await prepareCheckout(
        client, 1, KEY, BODY
    );

    assert.equal(result.replayed, true);
    assert.equal(result.existing_order.status, "confirmed");

    client.assertComplete();
});

test("replays released order without reserving again", async () => {

    const order = {
        id: 10,
        checkout_fingerprint: HASH,
        status: "cancelled",
        reservation_status: "released"
    };

    const client = mockClient([
        lockStep(),
        lookupStep([order])
    ]);

    const result = await prepareCheckout(
        client, 1, KEY, BODY
    );

    assert.equal(result.replayed, true);
    assert.equal(
        result.existing_order.reservation_status,
        "released"
    );

    client.assertComplete();
});

test("stops checkout if advisory lock fails", async () => {

    const error = new Error("Synthetic lock failure");

    const client = mockClient([
        {
            ...lockStep(),
            error
        }
    ]);

    await assert.rejects(
        () => prepareCheckout(client, 1, KEY, BODY),
        error
    );

    client.assertComplete();
});

test("stops checkout if order lookup fails", async () => {

    const error = new Error("Synthetic lookup failure");

    const client = mockClient([
        lockStep(),
        {
            ...lookupStep(),
            error
        }
    ]);

    await assert.rejects(
        () => prepareCheckout(client, 1, KEY, BODY),
        error
    );

    client.assertComplete();
});

// ======================================================
// END OF CHECKOUT IDEMPOTENCY UNIT TESTS
// ======================================================
