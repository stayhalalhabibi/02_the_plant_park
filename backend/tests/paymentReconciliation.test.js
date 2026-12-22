
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
    validateDependencies,
    validateObservation,
    serializeLinkedAttempt,
    createPaymentReconciliationService
} = require("../utils/paymentReconciliation");


// ==================================================
// 1. SYNTHETIC FIXTURES
// ==================================================

const ATTEMPT_ID = "142";
const ORDER_ID = 391;
const CUSTOMER_ID = 1;

const RECEIPT = "tpp_reconciliation_test_001";
const PROVIDER_ORDER_ID = "order_TestOrder00001";
const AMOUNT = 54800;


function makeAttempt(overrides = {}) {

    return {
        id: ATTEMPT_ID,
        order_id: ORDER_ID,
        state: "creating",
        razorpay_order_id: null,
        receipt: RECEIPT,
        amount_paise: AMOUNT,
        currency: "INR",
        ...overrides
    };
}


function makeProviderOrder(overrides = {}) {

    return {
        entity: "order",
        id: PROVIDER_ORDER_ID,
        amount: AMOUNT,
        currency: "INR",
        receipt: RECEIPT,
        status: "created",
        ...overrides
    };
}


function makeObservation(overrides = {}) {

    return {
        outcome: "matched",
        attemptId: ATTEMPT_ID,
        order: makeProviderOrder(),
        ...overrides
    };
}


function makeLinkedAttempt(overrides = {}) {

    return makeAttempt({
        state: "awaiting_payment",
        razorpay_order_id: PROVIDER_ORDER_ID,
        ...overrides
    });
}


// ==================================================
// 2. MOCK DEPENDENCIES
// ==================================================

function makeDependencies() {

    const calls = {
        connect: 0,
        discover: 0
    };

    const pool = {
        async connect() {

            calls.connect++;

            throw new Error(
                "Unexpected database connection"
            );
        }
    };

    const adapter = {
        async discoverOrder() {

            calls.discover++;

            throw new Error(
                "Unexpected provider request"
            );
        }
    };

    return {
        pool,
        adapter,
        calls
    };
}


// ==================================================
// 3. DEPENDENCY VALIDATION
// ==================================================

test("RS01: accepts valid dependencies", () => {

    const { pool, adapter, calls } =
        makeDependencies();

    assert.doesNotThrow(() => {

        validateDependencies(pool, adapter);
    });

    const service =
        createPaymentReconciliationService({
            pool,
            adapter
        });

    assert.equal(
        typeof service.reconcileAttempt,
        "function"
    );

    assert.equal(Object.isFrozen(service), true);

    assert.equal(calls.connect, 0);
    assert.equal(calls.discover, 0);
});


test("RS02: rejects invalid dependencies", () => {

    const { pool, adapter } = makeDependencies();

    const invalid = [
        {},
        { pool },
        { adapter },
        { pool: {}, adapter },
        { pool, adapter: {} },
        { pool: null, adapter },
        { pool, adapter: null }
    ];

    for (const dependencies of invalid) {

        assert.throws(
            () => createPaymentReconciliationService(
                dependencies
            ),
            {
                code:
                    "INVALID_RECONCILIATION_DEPENDENCIES"
            }
        );
    }
});


// ==================================================
// 4. IDENTIFIER VALIDATION
// ==================================================

test("RS03: rejects invalid customer IDs", async () => {

    const { pool, adapter, calls } =
        makeDependencies();

    const service =
        createPaymentReconciliationService({
            pool,
            adapter
        });

    for (const id of [
        null, 0, -1, 1.5, "invalid", 2147483648
    ]) {

        await assert.rejects(
            () => service.reconcileAttempt(
                id,
                ORDER_ID,
                ATTEMPT_ID
            )
        );
    }

    assert.equal(calls.connect, 0);
    assert.equal(calls.discover, 0);
});


test("RS04: rejects invalid order IDs", async () => {

    const { pool, adapter, calls } =
        makeDependencies();

    const service =
        createPaymentReconciliationService({
            pool,
            adapter
        });

    for (const id of [
        null, 0, -1, 1.5, "invalid", 2147483648
    ]) {

        await assert.rejects(
            () => service.reconcileAttempt(
                CUSTOMER_ID,
                id,
                ATTEMPT_ID
            )
        );
    }

    assert.equal(calls.connect, 0);
    assert.equal(calls.discover, 0);
});


test("RS05: rejects invalid attempt IDs", async () => {

    const { pool, adapter, calls } =
        makeDependencies();

    const service =
        createPaymentReconciliationService({
            pool,
            adapter
        });

    for (const id of [
        null,
        0,
        142,
        "0",
        "0142",
        "-1",
        "invalid",
        "9223372036854775808"
    ]) {

        await assert.rejects(
            () => service.reconcileAttempt(
                CUSTOMER_ID,
                ORDER_ID,
                id
            ),
            {
                code: "INVALID_ATTEMPT_ID"
            }
        );
    }

    assert.equal(calls.connect, 0);
    assert.equal(calls.discover, 0);
});


// ==================================================
// 5. PROVIDER OBSERVATION VALIDATION
// ==================================================

test("RS06: accepts verified provider observation", () => {

    const result = validateObservation(
        makeObservation(),
        makeAttempt()
    );

    assert.equal(result.outcome, "matched");
    assert.equal(result.attemptId, ATTEMPT_ID);

    assert.equal(
        result.order.id,
        PROVIDER_ORDER_ID
    );

    assert.equal(result.order.amount, AMOUNT);
    assert.equal(result.order.currency, "INR");
    assert.equal(result.order.receipt, RECEIPT);
});


test("RS07: preserves non-match outcomes", () => {

    for (const outcome of [
        "not_found",
        "ambiguous",
        "conflict",
        "search_incomplete"
    ]) {

        const result = validateObservation(
            {
                outcome,
                attemptId: ATTEMPT_ID
            },
            makeAttempt()
        );

        assert.deepEqual(result, {
            outcome,
            attemptId: ATTEMPT_ID
        });

        assert.equal(Object.isFrozen(result), true);
    }
});


test("RS08: rejects mismatched attempt identity", () => {

    assert.throws(
        () => validateObservation(
            makeObservation({
                attemptId: "143"
            }),
            makeAttempt()
        ),
        {
            code: "PAYMENT_RECONCILIATION_REQUIRED"
        }
    );
});


test("RS09: rejects malformed observations", () => {

    for (const observation of [
        null,
        [],
        {},
        {
            outcome: "unknown",
            attemptId: ATTEMPT_ID
        },
        {
            outcome: "not_found",
            attemptId: ATTEMPT_ID,
            order: makeProviderOrder()
        }
    ]) {

        assert.throws(
            () => validateObservation(
                observation,
                makeAttempt()
            )
        );
    }
});


test("RS10: rejects conflicting financial evidence", () => {

    const invalidOrders = [
        makeProviderOrder({
            amount: AMOUNT + 1
        }),

        makeProviderOrder({
            currency: "USD"
        }),

        makeProviderOrder({
            receipt: "incorrect_receipt"
        }),

        makeProviderOrder({
            id: "invalid"
        }),

        makeProviderOrder({
            partial_payment: true
        })
    ];

    for (const order of invalidOrders) {

        assert.throws(
            () => validateObservation(
                makeObservation({ order }),
                makeAttempt()
            )
        );
    }
});


test("RS11: sanitizes and freezes provider evidence", () => {

    const attempt = makeAttempt();

    const before = structuredClone(attempt);

    const result = validateObservation(
        makeObservation({
            order: makeProviderOrder({
                notes: {
                    private: "synthetic_private_value"
                },
                unexpected: "private_data"
            })
        }),
        attempt
    );

    assert.equal(Object.isFrozen(result), true);
    assert.equal(Object.isFrozen(result.order), true);

    assert.deepEqual(attempt, before);

    assert.deepEqual(
        Object.keys(result.order).sort(),
        [
            "entity",
            "id",
            "amount",
            "currency",
            "receipt",
            "status"
        ].sort()
    );

    assert.throws(() => {
        result.order.amount = 1;
    }, TypeError);
});


// ==================================================
// 6. LINKED ATTEMPT SERIALIZATION
// ==================================================

test("RS12: serializes awaiting payment", () => {

    const result = serializeLinkedAttempt(
        makeLinkedAttempt(),
        makeAttempt(),
        makeProviderOrder()
    );

    assert.deepEqual(result, {
        outcome: "linked",
        attemptId: ATTEMPT_ID,
        state: "awaiting_payment",
        requiresReview: false
    });

    assert.equal(Object.isFrozen(result), true);
});


test("RS13: serializes review required", () => {

    const result = serializeLinkedAttempt(
        makeLinkedAttempt({
            state: "review_required"
        }),
        makeAttempt(),
        makeProviderOrder()
    );

    assert.deepEqual(result, {
        outcome: "linked",
        attemptId: ATTEMPT_ID,
        state: "review_required",
        requiresReview: true
    });
});


test("RS14: rejects inconsistent linked attempts", () => {

    const invalidAttempts = [

        null,

        [],

        makeLinkedAttempt({
            id: "143"
        }),

        makeLinkedAttempt({
            receipt: "incorrect_receipt"
        }),

        makeLinkedAttempt({
            amount_paise: AMOUNT + 1
        }),

        makeLinkedAttempt({
            currency: "USD"
        }),

        makeLinkedAttempt({
            razorpay_order_id: "order_TestOrder00002"
        }),

        makeLinkedAttempt({
            state: "completed"
        }),

        makeLinkedAttempt({
            state: "creating"
        })
    ];

    for (const linked of invalidAttempts) {

        assert.throws(
            () => serializeLinkedAttempt(
                linked,
                makeAttempt(),
                makeProviderOrder()
            )
        );
    }
});


test("RS15: preserves PostgreSQL BIGINT amounts", () => {

    const result = serializeLinkedAttempt(
        makeLinkedAttempt({
            amount_paise: String(AMOUNT)
        }),
        makeAttempt(),
        makeProviderOrder()
    );

    assert.equal(result.outcome, "linked");
    assert.equal(result.attemptId, ATTEMPT_ID);
});

 

// ==================================================
// 7. MOCK DATABASE TRANSACTION INFRASTRUCTURE
// ==================================================

function makeOrderRow(overrides = {}) {

    return {
        id: ORDER_ID,
        user_id: CUSTOMER_ID,
        total_amount: "548.00",
        status: "pending",
        payment_status: "pending",
        inventory_deducted: false,
        reservation_status: "active",
        razorpay_order_id: null,
        razorpay_payment_id: null,
        ...overrides
    };
}


function makeTransactionHarness({

    order = makeOrderRow(),

    attempt = makeAttempt(),

    reservationValid = true,

    observation = makeObservation(),

    providerError = null,

    failUpdate = false

} = {}) {

    let storedAttempt = structuredClone(attempt);

    let activeTransactions = 0;

    const calls = {

        connect: 0,
        begin: 0,
        commit: 0,
        rollback: 0,
        release: 0,
        discover: 0,
        update: 0,

        queries: [],
        events: [],
        discarded: []
    };


    const pool = {

        async connect() {

            calls.connect++;

            let inTransaction = false;

            let pendingAttempt = null;

            let released = false;


            return {

                async query(sql, params = []) {

                    assert.equal(released, false);

                    const text = sql
                        .replace(/\s+/g, " ")
                        .trim();

                    calls.queries.push({
                        sql: text,
                        params: [...params]
                    });


                    // A. BEGIN TRANSACTION

                    if (
                        text ===
                        "BEGIN ISOLATION LEVEL READ COMMITTED"
                    ) {

                        assert.equal(
                            inTransaction,
                            false
                        );

                        inTransaction = true;

                        activeTransactions++;

                        calls.begin++;

                        calls.events.push("begin");

                        return { rows: [] };
                    }


                    assert.equal(
                        inTransaction,
                        true
                    );


                    // B. TRANSACTION TIMEOUTS

                    if (
                        text ===
                            "SET LOCAL lock_timeout = '5s'" ||

                        text ===
                            "SET LOCAL statement_timeout = '15s'"
                    ) {

                        return { rows: [] };
                    }


                    // C. COMMIT

                    if (text === "COMMIT") {

                        if (pendingAttempt !== null) {

                            storedAttempt =
                                structuredClone(
                                    pendingAttempt
                                );
                        }

                        inTransaction = false;

                        activeTransactions--;

                        calls.commit++;

                        calls.events.push("commit");

                        return { command: "COMMIT", rows: [] };
                    }


                    // D. ROLLBACK

                    if (text === "ROLLBACK") {

                        pendingAttempt = null;

                        inTransaction = false;

                        activeTransactions--;

                        calls.rollback++;

                        calls.events.push("rollback");

                        return { rows: [] };
                    }


                    // E. LOCK CUSTOMER-OWNED ORDER

                    if (
                        text.startsWith(
                            "SELECT * FROM public.orders"
                        ) &&

                        text.endsWith("FOR UPDATE")
                    ) {

                        calls.events.push(
                            "lock_order"
                        );

                        const matches = (

                            order !== null &&

                            order.id ===
                                Number(params[0]) &&

                            order.user_id ===
                                Number(params[1])
                        );

                        return {
                            rows: matches
                                ? [structuredClone(order)]
                                : []
                        };
                    }


                    // F. LOCK PAYMENT ATTEMPT

                    if (
                        text.startsWith(
                            "SELECT * FROM public.payment_attempts"
                        ) &&

                        text.endsWith("FOR UPDATE")
                    ) {

                        calls.events.push(
                            "lock_attempt"
                        );

                        const current =
                            pendingAttempt ||
                            storedAttempt;

                        const matches = (

                            current !== null &&

                            current.id === params[0] &&

                            current.order_id ===
                                Number(params[1])
                        );

                        return {
                            rows: matches
                                ? [structuredClone(current)]
                                : []
                        };
                    }


                    // G. RESERVATION VALIDITY

                    if (
                        text.startsWith(
                            "SELECT reservation_expires_at"
                        )
                    ) {

                        assert.equal(
                            Number(params[0]),
                            ORDER_ID
                        );

                        return {
                            rows: [{
                                valid: reservationValid
                            }]
                        };
                    }


                    // H. LINK VERIFIED PROVIDER ORDER

                    if (
                        text.startsWith(
                            "UPDATE public.payment_attempts SET razorpay_order_id"
                        )
                    ) {

                        calls.update++;

                        calls.events.push(
                            "update_attempt"
                        );

                        if (failUpdate) {

                            throw new Error(
                                "SYNTHETIC_UPDATE_FAILURE"
                            );
                        }

                        const [
                            providerId,
                            nextState,
                            errorCode,
                            attemptId,
                            orderId
                        ] = params;


                        assert.equal(
                            attemptId,
                            ATTEMPT_ID
                        );

                        assert.equal(
                            Number(orderId),
                            ORDER_ID
                        );

                        if (
                            storedAttempt === null ||

                            storedAttempt.id !==
                                attemptId ||

                            storedAttempt.order_id !==
                                Number(orderId) ||

                            ![
                                "creating",
                                "creation_unknown"
                            ].includes(
                                storedAttempt.state
                            )
                        ) {

                            return {
                                rows: [],
                                rowCount: 0
                            };
                        }


                        pendingAttempt = {

                            ...storedAttempt,

                            razorpay_order_id:
                                providerId,

                            state: nextState,

                            last_error_code:
                                errorCode,

                            provider_linked_at:
                                new Date(),

                            updated_at:
                                new Date()
                        };


                        return {

                            rows: [
                                structuredClone(
                                    pendingAttempt
                                )
                            ],

                            rowCount: 1
                        };
                    }


                    // Fail closed for unexpected SQL.
                    // No inventory or order mutations.

                    throw new Error(
                        "UNEXPECTED_MOCK_SQL: " + text
                    );
                },


                release(discard = false) {

                    assert.equal(released, false);

                    assert.equal(
                        inTransaction,
                        false
                    );

                    released = true;

                    calls.release++;

                    calls.discarded.push(discard);

                    calls.events.push("release");
                }
            };
        }
    };


    // ==============================================
    // MOCK PROVIDER
    // ==============================================

    const adapter = {

        async discoverOrder(snapshot) {

            calls.discover++;

            calls.events.push("discover");

            assert.equal(
                activeTransactions,
                0,
                "Provider request must run outside DB transactions"
            );

            assert.equal(
                calls.connect,
                calls.release,
                "Database connection must be released"
            );

            assert.equal(
                Object.isFrozen(snapshot),
                true
            );

            assert.equal(
                snapshot.id,
                ATTEMPT_ID
            );

            if (providerError !== null) {

                throw providerError;
            }

            return structuredClone(observation);
        }
    };


    const service =
        createPaymentReconciliationService({
            pool,
            adapter
        });


    return {

        service,

        calls,

        getAttempt() {

            return structuredClone(
                storedAttempt
            );
        },

        getActiveTransactions() {

            return activeTransactions;
        }
    };
}


// ==================================================
// 8. EXECUTION HELPER
// ==================================================

async function reconcileFixture(harness) {

    return harness.service.reconcileAttempt(

        CUSTOMER_ID,

        ORDER_ID,

        ATTEMPT_ID
    );
}


// ==================================================
// 9. ORDER OWNERSHIP
// ==================================================

test("RS16: enforces customer ownership", async () => {

    const harness = makeTransactionHarness({

        order: makeOrderRow({
            user_id: 2
        })
    });


    await assert.rejects(

        () => reconcileFixture(harness),

        {
            code: "ORDER_NOT_FOUND"
        }
    );


    assert.equal(harness.calls.rollback, 1);

    assert.equal(harness.calls.discover, 0);

    assert.equal(harness.calls.update, 0);

    assert.equal(harness.calls.release, 1);
});


// ==================================================
// 10. MISSING PAYMENT ATTEMPT
// ==================================================

test("RS17: rejects missing payment attempt", async () => {

    const harness = makeTransactionHarness({

        attempt: null
    });


    await assert.rejects(

        () => reconcileFixture(harness),

        {
            code: "PAYMENT_ATTEMPT_NOT_FOUND"
        }
    );


    assert.equal(harness.calls.rollback, 1);

    assert.equal(harness.calls.discover, 0);

    assert.equal(harness.calls.update, 0);
});


// ==================================================
// 11. STORED AMOUNT MISMATCH
// ==================================================

test("RS18: rejects stored amount mismatch", async () => {

    const harness = makeTransactionHarness({

        attempt: makeAttempt({

            amount_paise: AMOUNT + 1
        })
    });


    await assert.rejects(

        () => reconcileFixture(harness),

        {
            code: "STORED_ATTEMPT_MISMATCH"
        }
    );


    assert.equal(harness.calls.rollback, 1);

    assert.equal(harness.calls.discover, 0);

    assert.equal(harness.calls.update, 0);
});


// ==================================================
// 12. ALREADY PROCESSED ATTEMPT
// ==================================================

test("RS19: skips already processed attempt", async () => {

    const harness = makeTransactionHarness({

        attempt: makeLinkedAttempt()
    });


    const before = harness.getAttempt();

    const result =
        await reconcileFixture(harness);


    assert.deepEqual(result, {

        outcome: "already_processed",

        attemptId: ATTEMPT_ID,

        state: "awaiting_payment",

        requiresReview: false
    });


    assert.deepEqual(
        harness.getAttempt(),
        before
    );

    assert.equal(harness.calls.discover, 0);

    assert.equal(harness.calls.update, 0);

    assert.equal(harness.calls.commit, 1);
});


// ==================================================
// 13. NO PROVIDER MATCH
// ==================================================

test("RS20: preserves attempt when order is not found", async () => {

    const harness = makeTransactionHarness({

        observation: {

            outcome: "not_found",

            attemptId: ATTEMPT_ID
        }
    });


    const before = harness.getAttempt();

    const result =
        await reconcileFixture(harness);


    assert.deepEqual(result, {

        outcome: "not_found",

        attemptId: ATTEMPT_ID,

        requiresReview: false
    });


    assert.deepEqual(
        harness.getAttempt(),
        before
    );

    assert.equal(harness.calls.update, 0);

    assert.equal(harness.calls.discover, 1);
});


// ==================================================
// 14. AMBIGUOUS PROVIDER EVIDENCE
// ==================================================

test("RS21: preserves ambiguous provider evidence", async () => {

    const harness = makeTransactionHarness({

        observation: {

            outcome: "ambiguous",

            attemptId: ATTEMPT_ID
        }
    });


    const before = harness.getAttempt();

    const result =
        await reconcileFixture(harness);


    assert.equal(result.outcome, "ambiguous");

    assert.equal(result.requiresReview, true);

    assert.deepEqual(
        harness.getAttempt(),
        before
    );

    assert.equal(harness.calls.update, 0);
});


// ==================================================
// 15. CONFLICTING PROVIDER EVIDENCE
// ==================================================

test("RS22: preserves conflicting provider evidence", async () => {

    const harness = makeTransactionHarness({

        observation: {

            outcome: "conflict",

            attemptId: ATTEMPT_ID
        }
    });


    const before = harness.getAttempt();

    const result =
        await reconcileFixture(harness);


    assert.equal(result.outcome, "conflict");

    assert.equal(result.requiresReview, true);

    assert.deepEqual(
        harness.getAttempt(),
        before
    );

    assert.equal(harness.calls.update, 0);
});


// ==================================================
// 16. INCOMPLETE PROVIDER SEARCH
// ==================================================

test("RS23: preserves incomplete provider search", async () => {

    const harness = makeTransactionHarness({

        observation: {

            outcome: "search_incomplete",

            attemptId: ATTEMPT_ID
        }
    });


    const before = harness.getAttempt();

    const result =
        await reconcileFixture(harness);


    assert.equal(
        result.outcome,
        "search_incomplete"
    );

    assert.equal(result.requiresReview, false);

    assert.deepEqual(
        harness.getAttempt(),
        before
    );

    assert.equal(harness.calls.update, 0);
});


// ==================================================
// 17. PROVIDER UNAVAILABLE
// ==================================================

test("RS24: preserves attempt on provider failure", async () => {

    const error = Object.assign(

        new Error(
            "Payment reconciliation is temporarily unavailable."
        ),

        {
            code:
                "PROVIDER_RECONCILIATION_UNAVAILABLE"
        }
    );


    const harness = makeTransactionHarness({

        providerError: error
    });


    const before = harness.getAttempt();


    await assert.rejects(

        () => reconcileFixture(harness),

        {
            code:
                "PROVIDER_RECONCILIATION_UNAVAILABLE"
        }
    );


    assert.deepEqual(
        harness.getAttempt(),
        before
    );

    assert.equal(harness.calls.update, 0);

    assert.equal(harness.calls.commit, 1);

    assert.equal(
        harness.getActiveTransactions(),
        0
    );
});


// ==================================================
// 18. SUCCESSFUL PROVIDER LINKING
// ==================================================

test("RS25: links eligible provider order", async () => {

    const harness = makeTransactionHarness();

    const result =
        await reconcileFixture(harness);


    assert.deepEqual(result, {

        outcome: "linked",

        attemptId: ATTEMPT_ID,

        state: "awaiting_payment",

        requiresReview: false
    });


    const stored = harness.getAttempt();


    assert.equal(
        stored.razorpay_order_id,
        PROVIDER_ORDER_ID
    );

    assert.equal(
        stored.state,
        "awaiting_payment"
    );

    assert.equal(stored.last_error_code, null);

    assert.equal(harness.calls.update, 1);

    assert.equal(harness.calls.commit, 2);

    assert.equal(harness.calls.rollback, 0);
});


// ==================================================
// 19. EXPIRED RESERVATION
// ==================================================

test("RS26: links expired reservation for review", async () => {

    const harness = makeTransactionHarness({

        reservationValid: false
    });


    const result =
        await reconcileFixture(harness);


    assert.equal(result.outcome, "linked");

    assert.equal(
        result.state,
        "review_required"
    );

    assert.equal(result.requiresReview, true);


    const stored = harness.getAttempt();


    assert.equal(
        stored.razorpay_order_id,
        PROVIDER_ORDER_ID
    );

    assert.equal(
        stored.last_error_code,
        "PROVIDER_ORDER_REVIEW_REQUIRED"
    );

    assert.equal(harness.calls.update, 1);

    assert.equal(harness.calls.commit, 2);
});


// ==================================================
// 20. PROVIDER PAID STATUS
// ==================================================

test("RS27: paid provider order requires review", async () => {

    const harness = makeTransactionHarness({

        observation: makeObservation({

            order: makeProviderOrder({

                status: "paid"
            })
        })
    });


    const result =
        await reconcileFixture(harness);


    assert.equal(
        result.state,
        "review_required"
    );

    assert.equal(result.requiresReview, true);

    assert.equal(
        harness.getAttempt().state,
        "review_required"
    );

    assert.equal(harness.calls.update, 1);
});


// ==================================================
// 21. DATABASE ROLLBACK
// ==================================================

test("RS28: rolls back failed provider linking", async () => {

    const harness = makeTransactionHarness({

        failUpdate: true
    });


    const before = harness.getAttempt();


    await assert.rejects(

        () => reconcileFixture(harness),

        /SYNTHETIC_UPDATE_FAILURE/
    );


    assert.deepEqual(
        harness.getAttempt(),
        before
    );

    assert.equal(harness.calls.commit, 1);

    assert.equal(harness.calls.rollback, 1);

    assert.equal(harness.calls.release, 2);

    assert.equal(
        harness.getActiveTransactions(),
        0
    );
});


// ==================================================
// 22. TRANSACTION BOUNDARIES
// ==================================================

test("RS29: provider access occurs outside transactions", async () => {

    const harness = makeTransactionHarness();

    await reconcileFixture(harness);


    assert.deepEqual(

        harness.calls.events,

        [

            "begin",

            "lock_order",

            "lock_attempt",

            "commit",

            "release",

            "discover",

            "begin",

            "lock_order",

            "lock_attempt",

            "update_attempt",

            "commit",

            "release"
        ]
    );


    assert.equal(
        harness.getActiveTransactions(),
        0
    );

    assert.equal(harness.calls.connect, 2);

    assert.equal(harness.calls.release, 2);
});


// ==================================================
// 23. REPEATED RECONCILIATION
// ==================================================

test("RS30: repeated reconciliation does not relink", async () => {

    const harness = makeTransactionHarness();


    const first =
        await reconcileFixture(harness);

    const before = harness.getAttempt();

    const second =
        await reconcileFixture(harness);


    assert.equal(first.outcome, "linked");

    assert.equal(
        second.outcome,
        "already_processed"
    );

    assert.equal(
        second.state,
        "awaiting_payment"
    );

    assert.deepEqual(
        harness.getAttempt(),
        before
    );

    assert.equal(harness.calls.discover, 1);

    assert.equal(harness.calls.update, 1);

    assert.equal(harness.calls.commit, 3);

    assert.equal(harness.calls.release, 3);
});



// ==================================================
// 24. RECONCILIATION SNAPSHOT PROTECTION
// ==================================================

const {
    assertReconciliationSnapshot
} = require("../utils/paymentAttempts");


function makeExpectedSnapshot(overrides = {}) {

    return Object.freeze({

        id: ATTEMPT_ID,

        state: "creating",

        razorpay_order_id: null,

        receipt: RECEIPT,

        amount_paise: AMOUNT,

        currency: "INR",

        ...overrides
    });
}


function assertStaleSnapshot(attempt, snapshot) {

    assert.throws(

        () => assertReconciliationSnapshot(
            attempt,
            snapshot
        ),

        {
            code: "STALE_RECONCILIATION_SNAPSHOT"
        }
    );
}


// ==================================================
// RS31: UNCHANGED FINANCIAL SNAPSHOT
// ==================================================

test("RS31: accepts unchanged financial snapshot", () => {

    const attempt = makeAttempt();

    const snapshot = makeExpectedSnapshot();

    const before = structuredClone(attempt);

    assert.doesNotThrow(() => {

        assertReconciliationSnapshot(
            attempt,
            snapshot
        );
    });

    assert.deepEqual(attempt, before);

    assert.equal(
        Object.isFrozen(snapshot),
        true
    );
});


// ==================================================
// RS32: CHANGED RECEIPT
// ==================================================

test("RS32: rejects changed stored receipt", () => {

    const attempt = makeAttempt({

        receipt: "tpp_changed_receipt"
    });

    assertStaleSnapshot(

        attempt,

        makeExpectedSnapshot()
    );
});


// ==================================================
// RS33: CHANGED AMOUNT
// ==================================================

test("RS33: rejects changed stored amount", () => {

    const attempt = makeAttempt({

        amount_paise: AMOUNT + 1
    });

    assertStaleSnapshot(

        attempt,

        makeExpectedSnapshot()
    );
});


// ==================================================
// RS34: CHANGED CURRENCY
// ==================================================

test("RS34: rejects changed stored currency", () => {

    const attempt = makeAttempt({

        currency: "USD"
    });

    assertStaleSnapshot(

        attempt,

        makeExpectedSnapshot()
    );
});


// ==================================================
// RS35: CHANGED ATTEMPT IDENTITY
// ==================================================

test("RS35: rejects changed attempt identity", () => {

    const attempt = makeAttempt({

        id: "143"
    });

    assertStaleSnapshot(

        attempt,

        makeExpectedSnapshot()
    );
});


// ==================================================
// RS36: INVALID SNAPSHOT PROVIDER ID
// ==================================================

test("RS36: rejects previously linked snapshot", () => {

    const snapshot = makeExpectedSnapshot({

        razorpay_order_id: PROVIDER_ORDER_ID
    });

    assertStaleSnapshot(

        makeAttempt(),

        snapshot
    );
});


// ==================================================
// RS37: CREATION UNCERTAINTY TRANSITION
// ==================================================

test("RS37: accepts creation uncertainty transition", () => {

    const attempt = makeAttempt({

        state: "creation_unknown"
    });

    assert.doesNotThrow(() => {

        assertReconciliationSnapshot(

            attempt,

            makeExpectedSnapshot()
        );
    });
});


// ==================================================
// RS38: NORMAL PAYMENT CREATION COMPATIBILITY
// ==================================================

test("RS38: permits omitted reconciliation snapshot", () => {

    assert.doesNotThrow(() => {

        assertReconciliationSnapshot(

            makeAttempt()
        );
    });
});


// ==================================================
// RS39: POSTGRESQL BIGINT COMPATIBILITY
// ==================================================

test("RS39: accepts equivalent BIGINT amounts", () => {

    const attempt = makeAttempt({

        amount_paise: String(AMOUNT)
    });

    assert.doesNotThrow(() => {

        assertReconciliationSnapshot(

            attempt,

            makeExpectedSnapshot()
        );
    });

    assert.doesNotThrow(() => {

        assertReconciliationSnapshot(

            makeAttempt(),

            makeExpectedSnapshot({

                amount_paise: String(AMOUNT)
            })
        );
    });
});


// ==================================================
// RS40: INVALID SNAPSHOT STRUCTURE AND STATE
// ==================================================

test("RS40: rejects invalid reconciliation snapshots", () => {

    const invalidSnapshots = [

        null,

        [],

        {},

        "invalid_snapshot",

        makeExpectedSnapshot({

            state: "awaiting_payment"
        }),

        makeExpectedSnapshot({

            state: "captured"
        }),

        makeExpectedSnapshot({

            state: "completed"
        }),

        makeExpectedSnapshot({

            state: "review_required"
        }),

        makeExpectedSnapshot({

            state: "closed"
        })
    ];

    for (const snapshot of invalidSnapshots) {

        assertStaleSnapshot(

            makeAttempt(),

            snapshot
        );
    }
});
