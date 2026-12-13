"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
    generateReceipt
} = require("../utils/paymentAttempts");

const {
    validateRecordingContext,
    validateBoundObservation,
    classifyObservation,
    findPaymentTransaction,
    assertTransactionIdentity,
    mergeProviderEvidence,
    hasOtherFinancialPayment,
    hasLiveReservation,
    insertPaymentTransaction,
    updatePaymentTransaction,
    updateAttemptEvidence,
    recordPaymentObservation
} = require("../utils/paymentTransactions");


// ==================================================
// 1. SYNTHETIC FIXTURES
// ==================================================

const context = Object.freeze({
    customerId: 7,
    orderId: 42,
    attemptId: "1",
    providerOrderId: "order_SyntheticLedger001",
    providerPaymentId: "pay_SyntheticLedger001",
    expectedAmountPaise: 119900,
    currency: "INR"
});

const payment = Object.freeze({
    entity: "payment",
    id: context.providerPaymentId,
    order_id: context.providerOrderId,
    amount: 119900,
    currency: "INR",
    status: "captured",
    captured: true,
    amount_refunded: 0
});

const order = Object.freeze({
    id: 42,
    user_id: 7,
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
    razorpay_order_id: context.providerOrderId,
    state: "awaiting_payment"
});

const stored = Object.freeze({
    id: "10",
    payment_attempt_id: "1",
    razorpay_payment_id: payment.id,
    amount_paise: "119900",
    currency: "INR",
    provider_status: "captured",
    processing_status: "observed",
    amount_refunded_paise: "0"
});


// ==================================================
// 2. RECORDING CONTEXT VALIDATION
// ==================================================

test("Accept valid recording context", () => {
    assert.deepEqual(
        validateRecordingContext(context),
        context
    );
});

test("Recording context is immutable", () => {
    assert.equal(
        Object.isFrozen(
            validateRecordingContext(context)
        ),
        true
    );
});

test("Exclude unexpected context properties", () => {
    const result = validateRecordingContext({
        ...context,
        apiSecret: "synthetic-secret",
        privateData: "synthetic-private-data"
    });

    assert.deepEqual(result, context);
});

for (const [index, value] of [
    null,
    undefined,
    [],
    true,
    false,
    123,
    "invalid"
].entries()) {

    test(`Reject invalid context ${index}`, () => {
        assert.throws(
            () => validateRecordingContext(value),
            { code: "INVALID_RECORDING_CONTEXT" }
        );
    });
}

const invalidFields = {

    customerId: [
        0, -1, 1.5, null, true,
        "invalid", 2147483648
    ],

    orderId: [
        0, -1, 1.5, null, true,
        "invalid", 2147483648
    ],

    attemptId: [
        0, 1, null, "", "0", "-1",
        "01", "1.5", "abc",
        "9223372036854775808"
    ],

    providerOrderId: [
        null, "", "invalid", "order_",
        "pay_abc", "order_bad-id",
        "order_abc\n",
        "order_" + "a".repeat(95)
    ],

    providerPaymentId: [
        null, "", "invalid", "pay_",
        "order_abc", "pay_bad-id",
        "pay_abc\n",
        "pay_" + "a".repeat(97)
    ],

    expectedAmountPaise: [
        null, 0, -1, 1.5, true,
        "119900", NaN, Infinity,
        10000000000
    ],

    currency: [
        null, "", "USD", "EUR",
        "GBP", "inr", "IN"
    ]
};

for (const [field, values] of
    Object.entries(invalidFields)) {

    for (const [index, value] of values.entries()) {

        test(`Reject invalid ${field} ${index}`, () => {

            assert.throws(() =>
                validateRecordingContext({
                    ...context,
                    [field]: value
                })
            );
        });
    }
}


// ==================================================
// 3. PROVIDER OBSERVATION VALIDATION
// ==================================================

test("Accept correctly bound payment", () => {

    const result = validateBoundObservation(
        context,
        payment
    );

    assert.deepEqual(result, {
        id: payment.id,
        order_id: payment.order_id,
        amount: payment.amount,
        currency: payment.currency,
        status: payment.status,
        captured: payment.captured,
        amount_refunded: payment.amount_refunded
    });

    assert.equal(
        Object.hasOwn(result, "entity"),
        false
    );
    assert.equal(Object.isFrozen(result), true);
});

test("Reject mismatched provider payment ID", () => {

    assert.throws(
        () => validateBoundObservation(
            context,
            {
                ...payment,
                id: "pay_Different001"
            }
        ),
        { code: "PAYMENT_IDENTITY_MISMATCH" }
    );
});

test("Reject mismatched provider order ID", () => {

    assert.throws(
        () => validateBoundObservation(
            context,
            {
                ...payment,
                order_id: "order_Different001"
            }
        ),
        { code: "PAYMENT_IDENTITY_MISMATCH" }
    );
});

for (const field of Object.keys(payment)) {

    test(`Reject missing provider field ${field}`, () => {

        const observation = { ...payment };

        delete observation[field];

        assert.throws(
            () => validateBoundObservation(
                context,
                observation
            )
        );
    });
}


// ==================================================
// 4. FINANCIAL CLASSIFICATION
// ==================================================

test("Exact captured payment is eligible", () => {

    assert.deepEqual(
        classifyObservation(payment, 119900),
        {
            eligible: true,
            review: false,
            reason: "CAPTURE_OBSERVED"
        }
    );
});

for (const amount of [
    1,
    100,
    119899,
    119901,
    120000,
    9999999999
]) {

    test(`Review incorrect amount ${amount}`, () => {

        assert.deepEqual(
            classifyObservation(
                { ...payment, amount },
                119900
            ),
            {
                eligible: false,
                review: true,
                reason: "PAYMENT_AMOUNT_MISMATCH"
            }
        );
    });
}

for (const currency of [
    "USD",
    "EUR",
    "GBP",
    "JPY"
]) {

    test(`Review incorrect currency ${currency}`, () => {

        assert.deepEqual(
            classifyObservation(
                { ...payment, currency },
                119900
            ),
            {
                eligible: false,
                review: true,
                reason: "PAYMENT_CURRENCY_MISMATCH"
            }
        );
    });
}

for (const amount_refunded of [
    1,
    100,
    119899,
    119900
]) {

    test(`Review refund amount ${amount_refunded}`, () => {

        assert.deepEqual(
            classifyObservation(
                {
                    ...payment,
                    amount_refunded
                },
                119900
            ),
            {
                eligible: false,
                review: true,
                reason: "PAYMENT_REFUND_DETECTED"
            }
        );
    });
}

for (const status of [
    "created",
    "authorized",
    "failed"
]) {

    test(`${status} remains unfulfilled`, () => {

        assert.deepEqual(
            classifyObservation(
                {
                    ...payment,
                    status,
                    captured: false
                },
                119900
            ),
            {
                eligible: false,
                review: false,
                reason: "PAYMENT_NOT_CAPTURED"
            }
        );
    });

    test(`${status} with captured flag requires review`, () => {

        assert.deepEqual(
            classifyObservation(
                {
                    ...payment,
                    status,
                    captured: true
                },
                119900
            ),
            {
                eligible: false,
                review: true,
                reason: "INCONSISTENT_CAPTURE_STATUS"
            }
        );
    });
}

test("Captured status with false flag requires review", () => {

    assert.deepEqual(
        classifyObservation(
            {
                ...payment,
                captured: false
            },
            119900
        ),
        {
            eligible: false,
            review: true,
            reason: "INCONSISTENT_CAPTURE_STATUS"
        }
    );
});

test("Refunded provider status requires review", () => {

    assert.equal(
        classifyObservation(
            {
                ...payment,
                status: "refunded",
                amount_refunded: 119900
            },
            119900
        ).review,
        true
    );
});


// ==================================================
// 5. IMMUTABLE TRANSACTION IDENTITY
// ==================================================

test("Accept matching transaction identity", () => {

    assert.equal(
        assertTransactionIdentity(
            stored,
            "1",
            payment
        ),
        true
    );
});

for (const [field, value] of [

    ["payment_attempt_id", "2"],

    ["razorpay_payment_id", "pay_Different001"],

    ["amount_paise", "119899"],

    ["amount_paise", "119901"],

    ["currency", "USD"]

]) {

    test(`Reject changed identity ${field} ${value}`, () => {

        assert.throws(
            () => assertTransactionIdentity(
                {
                    ...stored,
                    [field]: value
                },
                "1",
                payment
            ),
            { code: "PAYMENT_TRANSACTION_CONFLICT" }
        );
    });
}


// ==================================================
// 6. PROVIDER STATUS TRANSITION MATRIX
// ==================================================

const statuses = [
    "created",
    "authorized",
    "captured",
    "refunded",
    "failed"
];

const transitions = {

    created: [
        "created",
        "authorized",
        "captured",
        "failed",
        "refunded"
    ],

    authorized: [
        "authorized",
        "captured",
        "failed",
        "refunded"
    ],

    captured: [
        "captured",
        "refunded"
    ],

    refunded: [
        "refunded"
    ],

    failed: [
        "failed"
    ]
};

for (const previous of statuses) {

    for (const incoming of statuses) {

        test(`${previous} to ${incoming}`, () => {

            const allowed =
                transitions[previous].includes(incoming);

            const result = mergeProviderEvidence(
                {
                    ...stored,
                    provider_status: previous
                },
                {
                    ...payment,
                    status: incoming
                }
            );

            assert.equal(
                result.conflict,
                !allowed
            );

            assert.equal(
                result.providerStatus,
                allowed ? incoming : previous
            );
        });
    }
}


// ==================================================
// 7. REFUND MONOTONICITY
// ==================================================

for (const previous of [
    0, 1, 100, 119899, 119900
]) {

    for (const incoming of [
        0, 1, 100, 119899, 119900
    ]) {

        test(`Refund ${previous} to ${incoming}`, () => {

            const result = mergeProviderEvidence(
                {
                    ...stored,
                    amount_refunded_paise:
                        String(previous)
                },
                {
                    ...payment,
                    amount_refunded: incoming
                }
            );

            assert.equal(
                result.amountRefunded,
                Math.max(previous, incoming)
            );

            assert.equal(
                result.conflict,
                incoming < previous
            );
        });
    }
}

for (const value of [
    "-1",
    "1.5",
    "119901",
    "invalid",
    "Infinity"
]) {

    test(`Reject invalid stored refund ${value}`, () => {

        assert.throws(
            () => mergeProviderEvidence(
                {
                    ...stored,
                    amount_refunded_paise: value
                },
                payment
            ),
            { code: "INVALID_STORED_REFUND" }
        );
    });
}


// ==================================================
// 8. MOCK TRANSACTION DATABASE
// ==================================================

function databaseFixture(options = {}) {

    const calls = [];

    let currentOrder = {
        ...order,
        ...options.order
    };

    let currentAttempt = {
        ...attempt,
        ...options.attempt
    };

    let transaction = options.transaction
        ? { ...options.transaction }
        : null;

    let snapshot = null;
    let releases = 0;

    const client = {

        async query(sql, params = []) {

            const query =
                sql.trim().replace(/\s+/g, " ");

            if (/^BEGIN\b/i.test(query)) {

                calls.push("BEGIN");

                snapshot = {
                    order: { ...currentOrder },
                    attempt: { ...currentAttempt },
                    transaction: transaction
                        ? { ...transaction }
                        : null
                };

                return { rows: [] };
            }

            if (/^SET LOCAL\b/i.test(query)) {
                return { rows: [] };
            }

            if (/^COMMIT\b/i.test(query)) {

                calls.push("COMMIT");

                if (options.commitError) {
                    throw new Error(
                        "Synthetic commit failure"
                    );
                }

                snapshot = null;

                return { rows: [] };
            }

            if (/^ROLLBACK\b/i.test(query)) {

                calls.push("ROLLBACK");

                if (snapshot) {

                    currentOrder = snapshot.order;
                    currentAttempt = snapshot.attempt;
                    transaction = snapshot.transaction;
                }

                return { rows: [] };
            }

            if (
                /^SELECT EXISTS/i.test(query) &&
                /JOIN public\.payment_attempts/i.test(query)
            ) {

                calls.push("OTHER_PAYMENT");

                assert.deepEqual(
                    params,
                    [42, payment.id]
                );

                return {
                    rows: [{
                        found: options.otherPayment === true
                    }]
                };
            }

            if (
                /^SELECT EXISTS/i.test(query) &&
                /FROM public\.orders/i.test(query)
            ) {

                calls.push("RESERVATION");

                assert.deepEqual(params, [42]);

                return {
                    rows: [{
                        valid:
                            options.liveReservation !== false
                    }]
                };
            }

            if (
                /^SELECT\b/i.test(query) &&
                /\bFROM\s+(?:public\.)?orders\b/i.test(query)
            ) {

                calls.push("ORDER");

                assert.match(query, /FOR UPDATE/i);

                assert.deepEqual(
                    [...params].sort((a, b) => a - b),
                    [7, 42]
                );

                return {
                    rows: options.missingOrder
                        ? []
                        : [{ ...currentOrder }]
                };
            }

            if (
                /^SELECT\b/i.test(query) &&
                /FROM public\.payment_attempts/i.test(query)
            ) {

                calls.push("ATTEMPT");

                assert.match(query, /FOR UPDATE/i);

                assert.equal(params.length, 2);
                assert.ok(params.includes(42));
                assert.ok(params.includes("1"));

                return {
                    rows: options.missingAttempt
                        ? []
                        : [{ ...currentAttempt }]
                };
            }

            if (
                /^SELECT\b/i.test(query) &&
                /FROM public\.payment_transactions/i.test(query)
            ) {

                calls.push("TRANSACTION");

                assert.match(query, /FOR UPDATE/i);

                assert.deepEqual(params, [payment.id]);

                return {
                    rows: transaction
                        ? [{ ...transaction }]
                        : []
                };
            }

            if (
                /^INSERT INTO public\.payment_transactions/i
                    .test(query)
            ) {

                calls.push("INSERT_TRANSACTION");

                assert.match(
                    query,
                    /ON CONFLICT\s*\(razorpay_payment_id\)/i
                );

                if (options.insertError) {
                    throw new Error(
                        "Synthetic insert failure"
                    );
                }

                if (options.insertConflict) {

                    transaction = {
                        ...stored,
                        ...options.conflictTransaction
                    };

                    return { rows: [] };
                }

                transaction = {
                    id: "10",
                    payment_attempt_id: params[0],
                    razorpay_payment_id: params[1],
                    amount_paise: String(params[2]),
                    currency: params[3],
                    provider_status: params[4],
                    processing_status: params[5],
                    amount_refunded_paise:
                        String(params[6])
                };

                return {
                    rows: [{ ...transaction }]
                };
            }

            if (
                /^UPDATE public\.payment_transactions/i
                    .test(query)
            ) {

                calls.push("UPDATE_TRANSACTION");

                if (options.updateError) {
                    throw new Error(
                        "Synthetic update failure"
                    );
                }

                assert.equal(params[3], transaction.id);

                transaction = {
                    ...transaction,
                    provider_status: params[0],
                    amount_refunded_paise:
                        String(params[1]),
                    processing_status: params[2]
                };

                return {
                    rows: [{ ...transaction }]
                };
            }

            if (
                /^UPDATE public\.payment_attempts/i
                    .test(query)
            ) {

                calls.push("UPDATE_ATTEMPT");

                if (options.attemptUpdateError) {
                    throw new Error(
                        "Synthetic attempt update failure"
                    );
                }

                assert.equal(params[2], currentAttempt.id);
                assert.equal(params[3], currentAttempt.state);

                currentAttempt = {
                    ...currentAttempt,
                    state: params[0],
                    last_error_code: params[1]
                };

                return {
                    rows: [{
                        state: currentAttempt.state
                    }]
                };
            }

            throw new Error(
                "Unexpected SQL: " + query
            );
        },

        release() {

            releases++;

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

        record(observation = payment) {

            return recordPaymentObservation(
                pool,
                context,
                observation
            );
        },

        state() {

            return {
                order: { ...currentOrder },
                attempt: { ...currentAttempt },
                transaction: transaction
                    ? { ...transaction }
                    : null
            };
        },

        releases: () => releases
    };
}


// ==================================================
// 9. FIRST CAPTURE AND DUPLICATE CALLBACK
// ==================================================

test("First capture is recorded without fulfillment", async () => {

    const f = databaseFixture();

    const result = await f.record();

    assert.equal(result.inserted, true);
    assert.equal(result.replayed, false);
    assert.equal(result.fulfillmentCandidate, true);
    assert.equal(result.alreadyCompleted, false);

    assert.equal(
        f.state().transaction.processing_status,
        "observed"
    );

    assert.equal(
        f.state().attempt.state,
        "captured"
    );

    assert.deepEqual(f.state().order, order);

    assert.equal(f.calls.includes("COMMIT"), true);
    assert.equal(f.releases(), 1);
});

test("Order lock precedes payment attempt lock", async () => {

    const f = databaseFixture();

    await f.record();

    assert.ok(
        f.calls.indexOf("ORDER") <
        f.calls.indexOf("ATTEMPT")
    );

    assert.ok(
        f.calls.indexOf("ATTEMPT") <
        f.calls.indexOf("TRANSACTION")
    );
});

test("Repeated callbacks reuse one ledger record", async () => {

    const f = databaseFixture();

    const first = await f.record();

    for (let index = 0; index < 20; index++) {

        const replay = await f.record();

        assert.equal(replay.inserted, false);
        assert.equal(replay.replayed, true);

        assert.equal(
            replay.transactionId,
            first.transactionId
        );
    }

    assert.equal(
        f.calls.filter(
            call => call === "INSERT_TRANSACTION"
        ).length,
        1
    );

    assert.deepEqual(f.state().order, order);
});

test("Insert conflict safely reuses existing payment", async () => {

    const f = databaseFixture({
        insertConflict: true
    });

    const result = await f.record();

    assert.equal(result.inserted, false);
    assert.equal(result.replayed, true);
    assert.equal(result.transactionId, stored.id);
});


// ==================================================
// 10. MULTIPLE PAYMENTS AND FINANCIAL REVIEW
// ==================================================

test("Second financial payment requires review", async () => {

    const f = databaseFixture({
        otherPayment: true
    });

    const result = await f.record();

    assert.equal(result.reviewRequired, true);
    assert.equal(result.fulfillmentCandidate, false);
    assert.equal(result.reason, "MULTIPLE_ORDER_PAYMENTS");

    assert.equal(
        f.state().transaction.processing_status,
        "review_required"
    );

    assert.deepEqual(f.state().order, order);
});

for (const scenario of [

    {
        name: "Underpayment",
        changes: { amount: 100 },
        reason: "PAYMENT_AMOUNT_MISMATCH"
    },

    {
        name: "Overpayment",
        changes: { amount: 120000 },
        reason: "PAYMENT_AMOUNT_MISMATCH"
    },

    {
        name: "Incorrect currency",
        changes: { currency: "USD" },
        reason: "PAYMENT_CURRENCY_MISMATCH"
    },

    {
        name: "Partial refund",
        changes: { amount_refunded: 100 },
        reason: "PAYMENT_REFUND_DETECTED"
    },

    {
        name: "Full refund",
        changes: {
            status: "refunded",
            amount_refunded: 119900
        },
        reason: "PAYMENT_REFUND_DETECTED"
    }

]) {

    test(`${scenario.name} evidence is preserved`, async () => {

        const f = databaseFixture();

        const result = await f.record({
            ...payment,
            ...scenario.changes
        });

        assert.equal(result.reviewRequired, true);
        assert.equal(result.fulfillmentCandidate, false);
        assert.equal(result.reason, scenario.reason);

        assert.equal(
            f.state().transaction.processing_status,
            "review_required"
        );

        assert.equal(
            f.state().attempt.state,
            "review_required"
        );

        assert.deepEqual(f.state().order, order);

        assert.equal(
            f.calls.includes("COMMIT"),
            true
        );
    });
}


// ==================================================
// 11. AUTHORIZED AND EXPIRED PAYMENTS
// ==================================================

test("Authorized payment is observed but not fulfilled", async () => {

    const f = databaseFixture();

    const result = await f.record({
        ...payment,
        status: "authorized",
        captured: false
    });

    assert.equal(result.fulfillmentCandidate, false);
    assert.equal(result.reviewRequired, false);
    assert.equal(result.reason, "PAYMENT_NOT_CAPTURED");

    assert.equal(
        f.state().attempt.state,
        "awaiting_payment"
    );
});

test("Authorized payment can later become captured", async () => {

    const f = databaseFixture();

    const first = await f.record({
        ...payment,
        status: "authorized",
        captured: false
    });

    const second = await f.record();

    assert.equal(first.fulfillmentCandidate, false);
    assert.equal(second.fulfillmentCandidate, true);

    assert.equal(
        first.transactionId,
        second.transactionId
    );

    assert.equal(second.replayed, true);
});

test("Expired reservation preserves capture evidence", async () => {

    const f = databaseFixture({
        liveReservation: false
    });

    const result = await f.record();

    assert.equal(result.reviewRequired, true);
    assert.equal(result.fulfillmentCandidate, false);

    assert.equal(
        result.reason,
        "RESERVATION_NOT_FULFILLABLE"
    );

    assert.equal(
        f.state().transaction.provider_status,
        "captured"
    );
});


// ==================================================
// 12. COMPLETED PAYMENT PROTECTION
// ==================================================

function completedFixture() {

    return databaseFixture({

        order: {
            status: "confirmed",
            payment_status: "paid",
            reservation_status: "consumed",
            inventory_deducted: true
        },

        attempt: {
            state: "completed"
        },

        transaction: {
            ...stored,
            processing_status: "completed"
        }
    });
}

test("Completed payment replay cannot fulfill again", async () => {

    const f = completedFixture();

    const result = await f.record();

    assert.equal(result.alreadyCompleted, true);
    assert.equal(result.fulfillmentCandidate, false);
    assert.equal(result.reason, "ALREADY_COMPLETED");

    assert.equal(
        f.state().transaction.processing_status,
        "completed"
    );

    assert.equal(
        f.state().attempt.state,
        "completed"
    );
});

test("Refund after fulfillment preserves completion marker", async () => {

    const f = completedFixture();

    const result = await f.record({
        ...payment,
        status: "refunded",
        amount_refunded: 119900
    });

    assert.equal(result.reviewRequired, true);
    assert.equal(result.fulfillmentCandidate, false);
    assert.equal(result.alreadyCompleted, false);

    assert.equal(
        f.state().transaction.processing_status,
        "completed"
    );

    assert.equal(
        f.state().transaction.amount_refunded_paise,
        "119900"
    );

    assert.equal(
        f.state().order.inventory_deducted,
        true
    );
});


// ==================================================
// 13. STICKY REVIEW AND STALE PROVIDER RESPONSES
// ==================================================

test("Existing review cannot silently become eligible", async () => {

    const f = databaseFixture({
        attempt: {
            state: "review_required"
        },
        transaction: {
            ...stored,
            processing_status: "review_required"
        }
    });

    const result = await f.record();

    assert.equal(result.reviewRequired, true);
    assert.equal(result.fulfillmentCandidate, false);

    assert.equal(
        f.state().transaction.processing_status,
        "review_required"
    );
});

test("Stale authorization cannot reverse capture", async () => {

    const f = databaseFixture({
        attempt: {
            state: "captured"
        },
        transaction: stored
    });

    const result = await f.record({
        ...payment,
        status: "authorized",
        captured: false
    });

    assert.equal(result.reviewRequired, true);
    assert.equal(result.fulfillmentCandidate, false);

    assert.equal(
        f.state().transaction.provider_status,
        "captured"
    );
});

test("Older refund response cannot decrease recorded refund", async () => {

    const f = databaseFixture({
        attempt: {
            state: "review_required"
        },
        transaction: {
            ...stored,
            amount_refunded_paise: "200",
            processing_status: "review_required"
        }
    });

    const result = await f.record({
        ...payment,
        amount_refunded: 100
    });

    assert.equal(result.reviewRequired, true);

    assert.equal(
        f.state().transaction.amount_refunded_paise,
        "200"
    );
});


// ==================================================
// 14. TRANSACTION ROLLBACK
// ==================================================

for (const scenario of [

    {
        name: "Missing order",
        options: { missingOrder: true }
    },

    {
        name: "Missing attempt",
        options: { missingAttempt: true }
    },

    {
        name: "Insert failure",
        options: { insertError: true }
    },

    {
        name: "Attempt update failure",
        options: { attemptUpdateError: true }
    },

    {
        name: "Existing transaction update failure",
        options: {
            transaction: stored,
            updateError: true
        }
    },

    {
        name: "Stored transaction identity conflict",
        options: {
            transaction: {
                ...stored,
                payment_attempt_id: "2"
            }
        }
    },

    {
        name: "Stored provider order changed",
        options: {
            attempt: {
                razorpay_order_id:
                    "order_Different001"
            }
        }
    },

    {
        name: "Stored order amount changed",
        options: {
            order: {
                total_amount: "1200.00"
            },
            attempt: {
                amount_paise: "120000"
            }
        }
    }

]) {

    test(`${scenario.name} rolls back`, async () => {

        const f = databaseFixture(
            scenario.options
        );

        const before = f.state();

        await assert.rejects(
            () => f.record()
        );

        assert.equal(
            f.calls.includes("ROLLBACK"),
            true
        );

        assert.equal(
            f.calls.includes("COMMIT"),
            false
        );

        assert.equal(f.releases(), 1);

        assert.deepEqual(f.state(), before);
    });
}

test("Commit failure cannot return success", async () => {

    const f = databaseFixture({
        commitError: true
    });

    await assert.rejects(
        () => f.record()
    );

    assert.equal(
        f.calls.includes("COMMIT"),
        true
    );

    assert.equal(f.releases(), 1);
});


// ==================================================
// 15. INVALID INPUT BEFORE DATABASE ACCESS
// ==================================================

test("Invalid context cannot access database", async () => {

    let connections = 0;

    const pool = {

        connect() {

            connections++;

            throw new Error(
                "Database access prohibited"
            );
        }
    };

    await assert.rejects(
        () => recordPaymentObservation(
            pool,
            {
                ...context,
                customerId: 0
            },
            payment
        )
    );

    assert.equal(connections, 0);
});

test("Wrong provider identity cannot access database", async () => {

    let connections = 0;

    const pool = {

        connect() {

            connections++;

            throw new Error(
                "Database access prohibited"
            );
        }
    };

    await assert.rejects(
        () => recordPaymentObservation(
            pool,
            context,
            {
                ...payment,
                id: "pay_Different001"
            }
        ),
        { code: "PAYMENT_IDENTITY_MISMATCH" }
    );

    assert.equal(connections, 0);
});


// ==================================================
// 16. RESULT PRIVACY
// ==================================================

test("Ledger result excludes private provider fields", async () => {

    const f = databaseFixture();

    const result = await f.record({
        ...payment,
        email: "synthetic@example.test",
        contact: "synthetic-contact",
        card: {
            private: "synthetic-card-data"
        },
        notes: {
            private: "synthetic-note"
        }
    });

    const serialized = JSON.stringify(result);

    for (const value of [
        "synthetic@example.test",
        "synthetic-contact",
        "synthetic-card-data",
        "synthetic-note"
    ]) {

        assert.equal(
            serialized.includes(value),
            false
        );
    }

    assert.equal(Object.isFrozen(result), true);
});


// ==================================================
// 17. DIRECT SQL HELPER TESTS
// ==================================================

test("Duplicate transaction lookup fails closed", async () => {

    const client = {

        async query() {

            return {
                rows: [
                    stored,
                    {
                        ...stored,
                        id: "11"
                    }
                ]
            };
        }
    };

    await assert.rejects(
        () => findPaymentTransaction(
            client,
            payment.id
        ),
        { code: "DUPLICATE_PAYMENT_TRANSACTIONS" }
    );
});

test("Missing transaction returns null", async () => {

    const client = {
        async query() {
            return { rows: [] };
        }
    };

    assert.equal(
        await findPaymentTransaction(
            client,
            payment.id
        ),
        null
    );
});

for (const found of [true, false]) {

    test(`Other payment detection: ${found}`, async () => {

        const client = {

            async query(sql, params) {

                assert.match(
                    sql,
                    /JOIN public\.payment_attempts/i
                );

                assert.deepEqual(
                    params,
                    [42, payment.id]
                );

                return {
                    rows: [{ found }]
                };
            }
        };

        assert.equal(
            await hasOtherFinancialPayment(
                client,
                42,
                payment.id
            ),
            found
        );
    });
}

for (const valid of [true, false]) {

    test(`Reservation validity: ${valid}`, async () => {

        const client = {

            async query(sql, params) {

                assert.match(
                    sql,
                    /clock_timestamp\(\)/i
                );

                assert.deepEqual(params, [42]);

                return {
                    rows: [{ valid }]
                };
            }
        };

        assert.equal(
            await hasLiveReservation(
                client,
                42
            ),
            valid
        );
    });
}

test("Insert conflict without existing record fails closed", async () => {

    const client = {

        async query() {

            return { rows: [] };
        }
    };

    await assert.rejects(
        () => insertPaymentTransaction(
            client,
            "1",
            payment,
            "observed"
        ),
        { code: "PAYMENT_RECORDING_CONFLICT" }
    );
});

test("Missing transaction update fails closed", async () => {

    const client = {

        async query() {

            return { rows: [] };
        }
    };

    await assert.rejects(
        () => updatePaymentTransaction(
            client,
            stored,
            {
                providerStatus: "captured",
                amountRefunded: 0
            },
            "observed"
        ),
        { code: "PAYMENT_UPDATE_FAILED" }
    );
});

test("Missing attempt update fails closed", async () => {

    const client = {

        async query() {

            return { rows: [] };
        }
    };

    await assert.rejects(
        () => updateAttemptEvidence(
            client,
            attempt,
            true,
            false,
            "CAPTURE_OBSERVED"
        ),
        { code: "PAYMENT_ATTEMPT_UPDATE_FAILED" }
    );
});

for (const state of ["completed", "closed"]) {

    test(`Preserve final attempt state ${state}`, async () => {

        const client = {

            async query() {

                throw new Error(
                    "Unexpected state modification"
                );
            }
        };

        assert.equal(
            await updateAttemptEvidence(
                client,
                {
                    ...attempt,
                    state
                },
                false,
                true,
                "SYNTHETIC_REVIEW"
            ),
            state
        );
    });
}
