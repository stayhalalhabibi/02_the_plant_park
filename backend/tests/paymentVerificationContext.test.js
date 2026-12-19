"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
    generateCheckoutSignature
} = require("../utils/paymentSignature");

const {
    generateReceipt
} = require("../utils/paymentAttempts");

const {
    LINKED_STATES,
    validateVerificationPool,
    findVerificationAttempt,
    assertVerificationAttempt,
    buildVerificationContext,
    preparePaymentVerification
} = require("../utils/paymentVerificationContext");


// ==================================================
// 1. SYNTHETIC FIXTURES
// ==================================================

const secret =
    "synthetic_context_unit_test_secret";

const customerId = 7;

const providerOrderId =
    "order_SyntheticContext001";

const providerPaymentId =
    "pay_SyntheticContext001";

const order = Object.freeze({
    id: 42,
    user_id: customerId,
    total_amount: "1199.00",
    status: "pending",
    payment_status: "pending",
    reservation_status: "active",
    inventory_deducted: false
});

const attempt = Object.freeze({
    id: "1",
    order_id: 42,
    receipt: generateReceipt(),
    amount_paise: "119900",
    currency: "INR",
    razorpay_order_id: providerOrderId,
    state: "awaiting_payment"
});

const signature =
    generateCheckoutSignature(
        providerOrderId,
        providerPaymentId,
        secret
    );

const request = Object.freeze({
    order_id: 42,
    razorpay_order_id: providerOrderId,
    razorpay_payment_id: providerPaymentId,
    razorpay_signature: signature
});

function build(options = {}) {

    return buildVerificationContext(
        options.customer ?? customerId,
        options.order ?? order,
        options.attempt ?? attempt,
        options.request ?? request,
        options.secret ?? secret
    );
}


// ==================================================
// 2. VALID CONTEXT
// ==================================================

test("Build valid verification context", () => {

    assert.deepEqual(build(), {
        customerId: 7,
        orderId: 42,
        attemptId: "1",
        providerOrderId,
        providerPaymentId,
        expectedAmountPaise: 119900,
        currency: "INR",
        attemptState: "awaiting_payment",
        orderStatus: "pending",
        paymentStatus: "pending",
        reservationStatus: "active",
        inventoryDeducted: false
    });
});

test("Verification context is immutable", () => {

    const context = build();

    assert.equal(Object.isFrozen(context), true);

    assert.throws(() => {
        context.expectedAmountPaise = 1;
    }, TypeError);
});

test("Input fixtures remain unchanged", () => {

    const before = JSON.stringify({
        order,
        attempt,
        request
    });

    build();

    assert.equal(
        JSON.stringify({
            order,
            attempt,
            request
        }),
        before
    );
});


// ==================================================
// 3. CUSTOMER OWNERSHIP
// ==================================================

for (const customer of [
    1,
    6,
    8,
    100,
    2147483647
]) {

    test(`Reject different customer ${customer}`, () => {

        assert.throws(
            () => build({ customer }),
            { code: "ORDER_NOT_FOUND" }
        );
    });
}

for (const [index, customer] of [
    0,
    -1,
    1.5,
    true,
    false,
    "",
    "invalid",
    {},
    [],
    NaN,
    Infinity,
    2147483648
].entries()) {

    test(`Reject invalid customer ${index}`, () => {

        assert.throws(
            () => build({ customer })
        );
    });
}

test("Normalize valid string customer ID", () => {

    assert.equal(
        build({ customer: "7" }).customerId,
        7
    );
});

test("Reject missing order", () => {

    assert.throws(
        () => buildVerificationContext(
            customerId,
            null,
            attempt,
            request,
            secret
        ),
        { code: "ORDER_NOT_FOUND" }
    );
});

test("Reject different internal order", () => {

    assert.throws(
        () => build({
            order: {
                ...order,
                id: 43
            }
        }),
        { code: "ORDER_NOT_FOUND" }
    );
});

test("Reject different stored customer", () => {

    assert.throws(
        () => build({
            order: {
                ...order,
                user_id: 8
            }
        }),
        { code: "ORDER_NOT_FOUND" }
    );
});


// ==================================================
// 4. PAYMENT ATTEMPT OWNERSHIP
// ==================================================

test("Reject missing payment attempt", () => {

    assert.throws(
        () => assertVerificationAttempt(order, null),
        { code: "PAYMENT_ATTEMPT_ORDER_MISMATCH" }
    );
});

test("Reject attempt belonging to another order", () => {

    assert.throws(
        () => build({
            attempt: {
                ...attempt,
                order_id: 43
            }
        }),
        { code: "PAYMENT_ATTEMPT_ORDER_MISMATCH" }
    );
});

for (const [index, id] of [
    null,
    undefined,
    0,
    1,
    "",
    "0",
    "-1",
    "01",
    "1.5",
    "abc",
    "9223372036854775808"
].entries()) {

    test(`Reject invalid attempt ID ${index}`, () => {

        assert.throws(
            () => build({
                attempt: {
                    ...attempt,
                    id
                }
            })
        );
    });
}

test("Accept maximum PostgreSQL bigint attempt ID", () => {

    const result = build({
        attempt: {
            ...attempt,
            id: "9223372036854775807"
        }
    });

    assert.equal(
        result.attemptId,
        "9223372036854775807"
    );
});


// ==================================================
// 5. CRYPTOGRAPHIC SIGNATURE SECURITY
// ==================================================

test("Accept correct lowercase signature", () => {

    assert.equal(
        build().providerPaymentId,
        providerPaymentId
    );
});

test("Accept uppercase hexadecimal signature", () => {

    const result = build({
        request: {
            ...request,
            razorpay_signature:
                signature.toUpperCase()
        }
    });

    assert.equal(
        result.providerPaymentId,
        providerPaymentId
    );
});


// Modify each of the 64 hexadecimal positions.
// Every modification must fail.

for (let index = 0; index < signature.length; index++) {

    test(`Reject signature mutation at position ${index}`, () => {

        const replacement =
            signature[index] === "a" ? "b" : "a";

        const modified =
            signature.slice(0, index) +
            replacement +
            signature.slice(index + 1);

        assert.throws(
            () => build({
                request: {
                    ...request,
                    razorpay_signature: modified
                }
            }),
            { code: "INVALID_CHECKOUT_SIGNATURE" }
        );
    });
}

for (const [index, value] of [
    null,
    undefined,
    123,
    true,
    false,
    {},
    [],
    "",
    "a".repeat(63),
    "a".repeat(65),
    "g".repeat(64),
    signature + "\n",
    signature + "\r",
    " " + signature
].entries()) {

    test(`Reject malformed signature ${index}`, () => {

        assert.throws(
            () => build({
                request: {
                    ...request,
                    razorpay_signature: value
                }
            })
        );
    });
}

test("Reject valid signature for different payment", () => {

    assert.throws(
        () => build({
            request: {
                ...request,
                razorpay_payment_id:
                    "pay_Different001"
            }
        }),
        { code: "INVALID_CHECKOUT_SIGNATURE" }
    );
});

test("Reject valid signature for different order", () => {

    const differentOrder =
        "order_Different001";

    const differentSignature =
        generateCheckoutSignature(
            differentOrder,
            providerPaymentId,
            secret
        );

    assert.throws(
        () => build({
            request: {
                ...request,
                razorpay_order_id: differentOrder,
                razorpay_signature: differentSignature
            }
        }),
        { code: "INVALID_CHECKOUT_SIGNATURE" }
    );
});

test("Reject incorrect API secret", () => {

    assert.throws(
        () => build({
            secret: "different_synthetic_secret"
        }),
        { code: "INVALID_CHECKOUT_SIGNATURE" }
    );
});

for (const [index, value] of [
    null,
    undefined,
    "",
    " ",
    " secret",
    "secret ",
    "secret\n",
    "secret\0",
    123,
    {},
    [],
    "a".repeat(4097)
].entries()) {

    test(`Reject invalid secret ${index}`, () => {

        assert.throws(
            () => buildVerificationContext(
                customerId,
                order,
                attempt,
                request,
                value
            ),
            { code: "INVALID_SIGNATURE_SECRET" }
        );
    });
}


// ==================================================
// 6. STORED AMOUNT VALIDATION
// ==================================================

test("Convert stored rupees into exact paise", () => {

    assert.equal(
        assertVerificationAttempt(order, attempt),
        119900
    );
});

for (const [rupees, paise] of [
    ["0.01", "1"],
    ["1.00", "100"],
    ["49.99", "4999"],
    ["499.00", "49900"],
    ["1199.00", "119900"],
    ["1499.01", "149901"],
    ["99999999.99", "9999999999"]
]) {

    test(`Validate exact amount ${rupees}`, () => {

        const result = build({
            order: {
                ...order,
                total_amount: rupees
            },
            attempt: {
                ...attempt,
                amount_paise: paise
            }
        });

        assert.equal(
            result.expectedAmountPaise,
            Number(paise)
        );
    });
}

for (const amount of [
    "1",
    "119899",
    "119901",
    "9999999999"
]) {

    test(`Reject stored amount mismatch ${amount}`, () => {

        assert.throws(
            () => build({
                attempt: {
                    ...attempt,
                    amount_paise: amount
                }
            })
        );
    });
}

for (const [index, amount] of [
    null,
    undefined,
    "",
    "0.00",
    "-1.00",
    "1.001",
    "1e3",
    "NaN",
    "Infinity",
    "100000000.00",
    "1199.00\n"
].entries()) {

    test(`Reject invalid stored order amount ${index}`, () => {

        assert.throws(
            () => build({
                order: {
                    ...order,
                    total_amount: amount
                }
            })
        );
    });
}


// ==================================================
// 7. CURRENCY VALIDATION
// ==================================================

for (const currency of [
    "USD",
    "EUR",
    "GBP",
    "JPY",
    "inr",
    "IN",
    "",
    null
]) {

    test(`Reject stored currency ${currency}`, () => {

        assert.throws(
            () => build({
                attempt: {
                    ...attempt,
                    currency
                }
            })
        );
    });
}


// ==================================================
// 8. PROVIDER ORDER ID VALIDATION
// ==================================================

for (const [index, id] of [
    null,
    undefined,
    "",
    "invalid",
    "order_",
    "pay_abc",
    "order_bad-id",
    "order_bad_id",
    "order_bad id",
    "order_abc\n",
    "order_" + "a".repeat(95)
].entries()) {

    test(`Reject invalid stored provider order ${index}`, () => {

        assert.throws(
            () => build({
                attempt: {
                    ...attempt,
                    razorpay_order_id: id
                }
            }),
            { code: "INVALID_STORED_PROVIDER_ORDER" }
        );
    });
}


// ==================================================
// 9. PAYMENT ATTEMPT STATES
// ==================================================

test("Allowed linked states are immutable", () => {

    assert.equal(
        Object.isFrozen(LINKED_STATES),
        true
    );

    assert.deepEqual(
        [...LINKED_STATES].sort(),
        [
            "awaiting_payment",
            "captured",
            "closed",
            "completed",
            "review_required"
        ]
    );
});

for (const state of [
    "awaiting_payment",
    "captured",
    "completed",
    "review_required",
    "closed"
]) {

    test(`Permit evidence verification for ${state}`, () => {

        const result = build({
            attempt: {
                ...attempt,
                state
            }
        });

        assert.equal(result.attemptState, state);
    });
}

for (const state of [
    "creating",
    "creation_unknown",
    "unknown",
    "",
    null,
    undefined
]) {

    test(`Reject invalid linked state ${state}`, () => {

        assert.throws(
            () => build({
                attempt: {
                    ...attempt,
                    state
                }
            }),
            {
                code:
                    "INVALID_VERIFICATION_ATTEMPT_STATE"
            }
        );
    });
}


// ==================================================
// 10. RESERVATION AND COMPLETED PAYMENT EVIDENCE
// ==================================================

for (const state of [
    "none",
    "active",
    "released",
    "consumed"
]) {

    test(`Preserve reservation state ${state}`, () => {

        const result = build({
            order: {
                ...order,
                reservation_status: state
            }
        });

        assert.equal(
            result.reservationStatus,
            state
        );
    });
}

test("Completed payment permits evidence verification", () => {

    const result = build({
        order: {
            ...order,
            status: "confirmed",
            payment_status: "paid",
            reservation_status: "consumed",
            inventory_deducted: true
        },
        attempt: {
            ...attempt,
            state: "completed"
        }
    });

    assert.equal(result.orderStatus, "confirmed");
    assert.equal(result.paymentStatus, "paid");
    assert.equal(result.inventoryDeducted, true);
    assert.equal(result.attemptState, "completed");
});

test("Expired reservation does not suppress evidence", () => {

    const result = build({
        order: {
            ...order,
            reservation_expires_at:
                "2000-01-01T00:00:00.000Z"
        }
    });

    assert.equal(result.orderId, 42);
    assert.equal(result.inventoryDeducted, false);
});


// ==================================================
// 11. REQUEST FIELD PROTECTION
// ==================================================

for (const field of [
    "amount",
    "currency",
    "customerId",
    "user_id",
    "attemptId",
    "payment_status",
    "inventory_deducted",
    "admin",
    "apiSecret"
]) {

    test(`Reject unexpected request field ${field}`, () => {

        assert.throws(
            () => build({
                request: {
                    ...request,
                    [field]: "synthetic"
                }
            })
        );
    });
}

for (const field of Object.keys(request)) {

    test(`Reject missing request field ${field}`, () => {

        const body = { ...request };

        delete body[field];

        assert.throws(
            () => build({ request: body })
        );
    });
}


// ==================================================
// 12. RESPONSE PRIVACY
// ==================================================

test("Exclude secrets and private customer data", () => {

    const result = build({
        order: {
            ...order,
            shipping_address: "Synthetic address",
            privateEmail: "synthetic@example.test"
        },
        attempt: {
            ...attempt,
            privateData: "synthetic-private-data"
        }
    });

    const serialized = JSON.stringify(result);

    for (const privateValue of [
        secret,
        signature,
        "Synthetic address",
        "synthetic@example.test",
        "synthetic-private-data",
        attempt.receipt
    ]) {

        assert.equal(
            serialized.includes(privateValue),
            false
        );
    }

    assert.equal(
        Object.hasOwn(result, "apiSecret"),
        false
    );

    assert.equal(
        Object.hasOwn(result, "razorpay_signature"),
        false
    );
});

test("Context does not authorize fulfillment", () => {

    const result = build();

    for (const key of [
        "fulfillmentCandidate",
        "captureVerified",
        "paymentCaptured",
        "success"
    ]) {

        assert.equal(
            Object.hasOwn(result, key),
            false
        );
    }
});


// ==================================================
// 13. DATABASE DEPENDENCY VALIDATION
// ==================================================

for (const [index, pool] of [
    null,
    undefined,
    {},
    [],
    true,
    { connect: null },
    { connect: "invalid" }
].entries()) {

    test(`Reject invalid pool ${index}`, () => {

        assert.throws(
            () => validateVerificationPool(pool),
            { code: "INVALID_PAYMENT_DATABASE" }
        );
    });
}

test("Accept valid pool interface", () => {

    const pool = {
        connect() {}
    };

    assert.equal(
        validateVerificationPool(pool),
        pool
    );
});


// ==================================================
// 14. EXACT PAYMENT ATTEMPT LOOKUP
// ==================================================

test("Lookup uses parameterized exact provider identity", async () => {

    let calls = 0;

    const client = {

        async query(sql, params) {

            calls++;

            assert.match(
                sql,
                /FROM public\.payment_attempts/i
            );

            assert.match(
                sql,
                /order_id\s*=\s*\$1/i
            );

            assert.match(
                sql,
                /razorpay_order_id\s*=\s*\$2/i
            );

            assert.match(sql, /FOR UPDATE/i);

            assert.deepEqual(
                params,
                [42, providerOrderId]
            );

            return {
                rows: [{ ...attempt }]
            };
        }
    };

    const result = await findVerificationAttempt(
        client,
        42,
        providerOrderId
    );

    assert.deepEqual(result, attempt);
    assert.equal(calls, 1);
});

test("Missing payment attempt returns safe error", async () => {

    const client = {
        async query() {
            return { rows: [] };
        }
    };

    await assert.rejects(
        () => findVerificationAttempt(
            client,
            42,
            providerOrderId
        ),
        { code: "PAYMENT_ATTEMPT_NOT_FOUND" }
    );
});

test("Duplicate payment attempts fail closed", async () => {

    const client = {
        async query() {
            return {
                rows: [
                    { ...attempt },
                    { ...attempt, id: "2" }
                ]
            };
        }
    };

    await assert.rejects(
        () => findVerificationAttempt(
            client,
            42,
            providerOrderId
        ),
        { code: "DUPLICATE_PAYMENT_ATTEMPTS" }
    );
});


// ==================================================
// 15. MOCK DATABASE TRANSACTION FIXTURE
// ==================================================

function databaseFixture(options = {}) {

    const calls = [];

    let releases = 0;

    const releaseArguments = [];

    const client = {

        async query(sql, params = []) {

            const normalized =
                sql.trim().replace(/\s+/g, " ");

            if (/^BEGIN\b/i.test(normalized)) {

                calls.push("BEGIN");

                return { rows: [] };
            }

            if (/^SET LOCAL\b/i.test(normalized)) {

                calls.push("SET LOCAL");

                return { rows: [] };
            }

                        if (/^COMMIT\b/i.test(normalized)) {

                calls.push("COMMIT");

                if (options.commitError) {
                    throw new Error(
                        "Synthetic commit failure"
                    );
                }

                return {
                    command: "COMMIT",
                    rows: [],
                    rowCount: null
                };
            }

            if (/^ROLLBACK\b/i.test(normalized)) {

                calls.push("ROLLBACK");

                return { rows: [] };
            }

            if (
                /\bFROM\s+(?:public\.)?orders\b/i
                    .test(normalized)
            ) {

                calls.push("ORDER");

                assert.match(
                    normalized,
                    /FOR UPDATE/i
                );

                assert.equal(params.length, 2);

                assert.deepEqual(
                    [...params].sort((a, b) => a - b),
                    [7, 42]
                );

                return {
                    rows: options.missingOrder
                        ? []
                        : [{ ...order }]
                };
            }

            if (
                /\bFROM\s+public\.payment_attempts\b/i
                    .test(normalized)
            ) {

                calls.push("ATTEMPT");

                assert.match(
                    normalized,
                    /FOR UPDATE/i
                );

                assert.deepEqual(
                    params,
                    [42, providerOrderId]
                );

                if (options.queryError) {

                    throw new Error(
                        "Synthetic query failure"
                    );
                }

                return {
                    rows: options.missingAttempt
                        ? []
                        : [{
                            ...attempt,
                            ...options.attemptChanges
                        }]
                };
            }

            throw new Error(
                "Unexpected SQL in verification test"
            );
        },

               release(discard = false) {

            releases++;

            releaseArguments.push(discard);

            calls.push("RELEASE");
        }
    };

    const pool = {

        async connect() {

            calls.push("CONNECT");

            return client;
        }
    };

        return {
        pool,
        calls,
        releaseArguments,
        releases: () => releases
    };
}


// ==================================================
// 16. TRANSACTION ORDERING AND SAFETY
// ==================================================

test("Verify ownership before locking payment attempt", async () => {

    const f = databaseFixture();

    const result =
        await preparePaymentVerification(
            f.pool,
            customerId,
            request,
            secret
        );

    assert.equal(result.orderId, 42);

    assert.deepEqual(
        f.calls.filter(call => call !== "SET LOCAL"),
        [
            "CONNECT",
            "BEGIN",
            "ORDER",
            "ATTEMPT",
            "COMMIT",
            "RELEASE"
        ]
    );

    assert.equal(f.releases(), 1);
        assert.deepEqual(
        f.releaseArguments,
        [false]
    );
});

test("Missing order blocks payment attempt lookup", async () => {

    const f = databaseFixture({
        missingOrder: true
    });

    await assert.rejects(
        () => preparePaymentVerification(
            f.pool,
            customerId,
            request,
            secret
        )
    );

    assert.equal(f.calls.includes("ATTEMPT"), false);
    assert.equal(f.calls.includes("COMMIT"), false);
    assert.equal(f.calls.includes("ROLLBACK"), true);
    assert.equal(f.releases(), 1);
});

test("Missing attempt rolls back transaction", async () => {

    const f = databaseFixture({
        missingAttempt: true
    });

    await assert.rejects(
        () => preparePaymentVerification(
            f.pool,
            customerId,
            request,
            secret
        ),
        { code: "PAYMENT_ATTEMPT_NOT_FOUND" }
    );

    assert.equal(f.calls.includes("ROLLBACK"), true);
    assert.equal(f.calls.includes("COMMIT"), false);
    assert.equal(f.releases(), 1);
});

test("Incorrect signature rolls back transaction", async () => {

    const f = databaseFixture();

    const replacement =
        signature[0] === "a" ? "b" : "a";

    await assert.rejects(
        () => preparePaymentVerification(
            f.pool,
            customerId,
            {
                ...request,
                razorpay_signature:
                    replacement + signature.slice(1)
            },
            secret
        ),
        { code: "INVALID_CHECKOUT_SIGNATURE" }
    );

    assert.equal(f.calls.includes("ROLLBACK"), true);
    assert.equal(f.calls.includes("COMMIT"), false);
    assert.equal(f.releases(), 1);
});

test("Stored amount mismatch rolls back transaction", async () => {

    const f = databaseFixture({
        attemptChanges: {
            amount_paise: "1"
        }
    });

    await assert.rejects(
        () => preparePaymentVerification(
            f.pool,
            customerId,
            request,
            secret
        )
    );

    assert.equal(f.calls.includes("ROLLBACK"), true);
    assert.equal(f.calls.includes("COMMIT"), false);
    assert.equal(f.releases(), 1);
});

test("Database query failure releases connection", async () => {

    const f = databaseFixture({
        queryError: true
    });

    await assert.rejects(
        () => preparePaymentVerification(
            f.pool,
            customerId,
            request,
            secret
        )
    );

    assert.equal(f.calls.includes("ROLLBACK"), true);
    assert.equal(f.calls.includes("COMMIT"), false);
    assert.equal(f.releases(), 1);
});
test("Commit failure cannot return verified context", async () => {

    const f = databaseFixture({
        commitError: true
    });

    await assert.rejects(

        () => preparePaymentVerification(
            f.pool,
            customerId,
            request,
            secret
        ),

        error => {

            assert.equal(
                error.name,
                "UncertainCommitError"
            );

            assert.equal(
                error.code,
                "DATABASE_COMMIT_UNCERTAIN"
            );

            assert.equal(error.status, 503);

            assert.equal(
                error.commitOutcome,
                "unknown"
            );

            assert.equal(
                error.recoveryRequired,
                true
            );

            assert.equal(
                error.safeToRetryAutomatically,
                false
            );

            assert.equal(
                error.cause.message,
                "Synthetic commit failure"
            );

            return true;
        }
    );

    assert.equal(
        f.calls.includes("COMMIT"),
        true
    );

    assert.equal(
        f.calls.includes("ROLLBACK"),
        false
    );

    assert.equal(f.releases(), 1);

    assert.deepEqual(
        f.releaseArguments,
        [true]
    );
});
// ==================================================
// 17. INVALID INPUT BEFORE DATABASE ACCESS
// ==================================================

for (const scenario of [
    {
        name: "Invalid customer",
        customer: 0,
        body: request,
        secret
    },
    {
        name: "Malformed signature",
        customer: customerId,
        body: {
            ...request,
            razorpay_signature: "invalid"
        },
        secret
    },
    {
        name: "Invalid API secret",
        customer: customerId,
        body: request,
        secret: ""
    },
    {
        name: "Unexpected amount field",
        customer: customerId,
        body: {
            ...request,
            amount: 1
        },
        secret
    }
]) {

    test(`${scenario.name} blocks database access`, async () => {

        let connections = 0;

        const pool = {

            async connect() {

                connections++;

                throw new Error(
                    "Database access prohibited"
                );
            }
        };

        await assert.rejects(
            () => preparePaymentVerification(
                pool,
                scenario.customer,
                scenario.body,
                scenario.secret
            )
        );

        assert.equal(connections, 0);
    });
}
// ==================================================
// 18. F122 POST-FULFILLMENT REVIEW MARKER
// ==================================================

for (const scenario of [
    {
        name: "F122-VC01: Load persistent review marker",
        marker: "POST_FULFILLMENT_REVIEW_REQUIRED"
    },
    {
        name: "F122-VC02: Preserve null review marker",
        marker: null
    },
    {
        name: "F122-VC03: Preserve unrelated error code",
        marker: "SYNTHETIC_OTHER_ERROR"
    }
]) {

    test(scenario.name, async () => {

        const storedAttempt = Object.freeze({
            ...attempt,
            state: "completed",
            last_error_code: scenario.marker
        });

        let calls = 0;

        const client = {

            async query(sql, params) {

                calls++;

                const normalized =
                    sql.trim().replace(/\s+/g, " ");

                // The marker must be explicitly selected.

                assert.match(
                    normalized,
                    /SELECT\b[^;]*\blast_error_code\b[^;]*FROM public\.payment_attempts/i
                );

                // Preserve exact order identity.

                assert.match(
                    normalized,
                    /WHERE order_id = \$1/i
                );

                // Preserve exact provider identity.

                assert.match(
                    normalized,
                    /AND razorpay_order_id = \$2/i
                );

                // Preserve row locking.

                assert.match(
                    normalized,
                    /FOR UPDATE/i
                );

                assert.deepEqual(
                    params,
                    [42, providerOrderId]
                );

                return {
                    rows: [{ ...storedAttempt }]
                };
            }
        };

        const result =
            await findVerificationAttempt(
                client,
                42,
                providerOrderId
            );

        assert.equal(calls, 1);

        assert.equal(result.id, "1");

        assert.equal(result.order_id, 42);

        assert.equal(
            result.razorpay_order_id,
            providerOrderId
        );

        assert.equal(
            result.state,
            "completed"
        );

        assert.equal(
            result.last_error_code,
            scenario.marker
        );

        assert.deepEqual(
            result,
            storedAttempt
        );
    });
}


// ==================================================
// END OF F122 VERIFICATION MARKER TESTS
// ==================================================