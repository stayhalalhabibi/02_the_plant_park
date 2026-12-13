"use strict";

// ==================================================
// THE PLANT PARK
// H.7.4(A): Atomic Fulfillment Security Tests
// Mock database only
// No real database or Razorpay connections
// ==================================================

const test = require("node:test");
const assert = require("node:assert/strict");

const {
    fulfillOrder
} = require("../utils/orderFulfillment");

// ==================================================
// 1. SYNTHETIC FIXTURES
// ==================================================

const VALID_CUSTOMER_ID = 1;

function validReference(overrides = {}) {
    return {
        orderId: 1,
        attemptId: "1",
        transactionId: "1",
        providerPaymentId: "pay_TestPayment123",
        ...overrides
    };
}

// ==================================================
// 2. DATABASE ACCESS GUARD
// ==================================================

function createGuardedPool() {

    let connectionAttempts = 0;

    const pool = {
        async connect() {
            connectionAttempts++;

            throw new Error(
                "TEST_DATABASE_ACCESS_BLOCKED"
            );
        },

        async query() {
            connectionAttempts++;

            throw new Error(
                "TEST_DATABASE_ACCESS_BLOCKED"
            );
        }
    };

    return {
        pool,

        getConnectionAttempts() {
            return connectionAttempts;
        }
    };
}

async function assertRejectedBeforeDatabase(
    customerId,
    reference
) {

    const guard = createGuardedPool();

    await assert.rejects(
        () => fulfillOrder(
            guard.pool,
            customerId,
            reference
        ),
        error => {

            assert.ok(error instanceof Error);

            assert.notEqual(
                error.message,
                "TEST_DATABASE_ACCESS_BLOCKED"
            );

            return true;
        }
    );

    assert.equal(
        guard.getConnectionAttempts(),
        0,
        "Invalid input must not access the database"
    );
}

// ==================================================
// 3. SERVICE EXPORT
// ==================================================

test("Fulfillment service exports a function", () => {

    assert.equal(
        typeof fulfillOrder,
        "function"
    );
});

// ==================================================
// 4. INVALID CUSTOMER IDENTIFIERS
// ==================================================

const invalidCustomerIds = [
    undefined,
    null,
    false,
    true,
    0,
    -1,
    -100,
    1.5,
    NaN,
    Infinity,
    -Infinity,
    2147483648,
    Number.MAX_SAFE_INTEGER,
    "",
    " ",
    "abc",
    "-1",
    "1.5",
    "1 OR 1=1",
    "1; DROP TABLE users;",
    {},
    [],
    [1]
];

for (const [index, value] of
    invalidCustomerIds.entries()) {

    test(
        `Reject invalid customer ID ${index + 1}`,
        async () => {

            await assertRejectedBeforeDatabase(
                value,
                validReference()
            );
        }
    );
}

// ==================================================
// 5. INVALID FULFILLMENT REFERENCES
// ==================================================

const invalidReferences = [
    undefined,
    null,
    false,
    true,
    0,
    1,
    "",
    "invalid",
    [],
    {},
    {
        orderId: 1
    },
    {
        orderId: 1,
        attemptId: "1"
    },
    {
        orderId: 1,
        attemptId: "1",
        transactionId: "1"
    }
];

for (const [index, reference] of
    invalidReferences.entries()) {

    test(
        `Reject invalid reference ${index + 1}`,
        async () => {

            await assertRejectedBeforeDatabase(
                VALID_CUSTOMER_ID,
                reference
            );
        }
    );
}

// ==================================================
// 6. INVALID ORDER IDENTIFIERS
// ==================================================

const invalidOrderIds = [
    undefined,
    null,
    false,
    true,
    0,
    -1,
    1.5,
    NaN,
    Infinity,
    -Infinity,
    2147483648,
    Number.MAX_SAFE_INTEGER,
    "",
    " ",
    "invalid",
    "-1",
    "1.5",
    "1 OR 1=1",
    "1; DROP TABLE orders;",
    {},
    [],
    [1]
];

for (const [index, value] of
    invalidOrderIds.entries()) {

    test(
        `Reject invalid order ID ${index + 1}`,
        async () => {

            await assertRejectedBeforeDatabase(
                VALID_CUSTOMER_ID,
                validReference({
                    orderId: value
                })
            );
        }
    );
}

// ==================================================
// 7. INVALID BIGINT IDENTIFIERS
// ==================================================

const invalidBigIntIds = [
    undefined,
    null,
    false,
    true,
    0,
    1,
    -1,
    1.5,
    NaN,
    Infinity,
    1n,
    "",
    " ",
    "0",
    "-1",
    "+1",
    "01",
    "001",
    "1.0",
    "1e3",
    " 1",
    "1 ",
    "9223372036854775808",
    "99999999999999999999",
    "abc",
    "1 OR 1=1",
    "1; DROP TABLE payment_attempts;",
    {},
    [],
    ["1"]
];

for (const field of [
    "attemptId",
    "transactionId"
]) {

    for (const [index, value] of
        invalidBigIntIds.entries()) {

        test(
            `Reject invalid ${field} ${index + 1}`,
            async () => {

                await assertRejectedBeforeDatabase(
                    VALID_CUSTOMER_ID,
                    validReference({
                        [field]: value
                    })
                );
            }
        );
    }
}

// ==================================================
// 8. INVALID PROVIDER PAYMENT IDENTIFIERS
// ==================================================

const invalidProviderPaymentIds = [
    undefined,
    null,
    false,
    true,
    0,
    123,
    "",
    " ",
    "pay_",
    "order_Test123",
    "PAY_Test123",
    "payment_Test123",
    "pay_Test 123",
    "pay_Test-123",
    "pay_Test_123",
    "pay_Test.123",
    "pay_Test/123",
    "pay_Test\n123",
    "pay_Test\r123",
    "pay_Test\t123",
    "pay_Test\u0000",
    "pay_Test;DROP",
    "pay_" + "A".repeat(101),
    {},
    [],
    ["pay_Test123"]
];

for (const [index, value] of
    invalidProviderPaymentIds.entries()) {

    test(
        `Reject invalid provider payment ID ${index + 1}`,
        async () => {

            await assertRejectedBeforeDatabase(
                VALID_CUSTOMER_ID,
                validReference({
                    providerPaymentId: value
                })
            );
        }
    );
}

// ==================================================
// 9. VALID INPUT REACHES TRANSACTION BOUNDARY
// ==================================================

async function assertReachesDatabase(
    customerId,
    reference
) {

    const guard = createGuardedPool();

    await assert.rejects(
        () => fulfillOrder(
            guard.pool,
            customerId,
            reference
        )
    );

    assert.equal(
        guard.getConnectionAttempts(),
        1,
        "Valid input should reach the transaction boundary"
    );
}

test(
    "Valid fulfillment reference reaches transaction boundary",
    async () => {

        await assertReachesDatabase(
            VALID_CUSTOMER_ID,
            validReference()
        );
    }
);

test(
    "Accept maximum PostgreSQL customer identifier",
    async () => {

        await assertReachesDatabase(
            2147483647,
            validReference()
        );
    }
);

test(
    "Accept maximum PostgreSQL order identifier",
    async () => {

        await assertReachesDatabase(
            VALID_CUSTOMER_ID,
            validReference({
                orderId: 2147483647
            })
        );
    }
);

test(
    "Accept maximum PostgreSQL BIGINT attempt identifier",
    async () => {

        await assertReachesDatabase(
            VALID_CUSTOMER_ID,
            validReference({
                attemptId: "9223372036854775807"
            })
        );
    }
);

test(
    "Accept maximum PostgreSQL BIGINT transaction identifier",
    async () => {

        await assertReachesDatabase(
            VALID_CUSTOMER_ID,
            validReference({
                transactionId: "9223372036854775807"
            })
        );
    }
);

// ==================================================
// 10. INPUT IMMUTABILITY
// ==================================================

test(
    "Fulfillment does not mutate the supplied reference",
    async () => {

        const reference = Object.freeze(
            validReference()
        );

        const original = {
            ...reference
        };

        await assertReachesDatabase(
            VALID_CUSTOMER_ID,
            reference
        );

        assert.deepEqual(
            reference,
            original
        );
    }
);

// ==================================================
// END OF H.7.4(A)
// ==================================================