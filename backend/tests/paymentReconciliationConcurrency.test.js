
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
    createPaymentReconciliationService
} = require("../utils/paymentReconciliation");


// ==================================================
// 1. TEST CONSTANTS
// ==================================================

const CUSTOMER_ID = 1;
const ORDER_ID = 391;
const ATTEMPT_ID = "142";

const RECEIPT = "tpp_reconciliation_test_001";
const AMOUNT = 54800;

const PROVIDER_ID = "order_TestOrder00001";
const OTHER_PROVIDER_ID = "order_TestOrder00002";


// ==================================================
// 2. SYNTHETIC DATABASE FIXTURES
// ==================================================

function makeOrder(overrides = {}) {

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


function makeAttempt(overrides = {}) {

    return {
        id: ATTEMPT_ID,
        order_id: ORDER_ID,
        state: "creating",
        receipt: RECEIPT,
        amount_paise: AMOUNT,
        currency: "INR",
        razorpay_order_id: null,
        provider_linked_at: null,
        last_error_code: null,
        ...overrides
    };
}


function makeProviderOrder(overrides = {}) {

    return {
        entity: "order",
        id: PROVIDER_ID,
        amount: AMOUNT,
        currency: "INR",
        receipt: RECEIPT,
        status: "created",
        ...overrides
    };
}


// ==================================================
// 3. MOCK TRANSACTION HARNESS
// ==================================================

function makeHarness({
    concurrentChanges = {},
    providerChanges = {},
    reservationExpires = false
} = {}) {

    const order = makeOrder();

    let storedAttempt = makeAttempt();

    let reservationValid = true;

    let activeTransactions = 0;

    const calls = {
        connect: 0,
        begin: 0,
        commit: 0,
        rollback: 0,
        release: 0,
        discover: 0,
        link: 0,
        escalate: 0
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


                    // A. Begin transaction.

                    if (
                        text ===
                        "BEGIN ISOLATION LEVEL READ COMMITTED"
                    ) {

                        assert.equal(inTransaction, false);

                        inTransaction = true;

                        activeTransactions++;
                        calls.begin++;

                        return { rows: [] };
                    }

                    assert.equal(inTransaction, true);


                    // B. Transaction configuration.

                    if (
                        text === "SET LOCAL lock_timeout = '5s'" ||
                        text === "SET LOCAL statement_timeout = '15s'"
                    ) {
                        return { rows: [] };
                    }


                    // C. Commit.

                    if (text === "COMMIT") {

                        if (pendingAttempt !== null) {

                            storedAttempt =
                                structuredClone(pendingAttempt);
                        }

                        inTransaction = false;

                        activeTransactions--;
                        calls.commit++;

                        return { command: "COMMIT", rows: [] };
                    }


                    // D. Rollback.

                    if (text === "ROLLBACK") {

                        pendingAttempt = null;

                        inTransaction = false;

                        activeTransactions--;
                        calls.rollback++;

                        return { rows: [] };
                    }


                    // E. Lock customer order.

                    if (
                        text.startsWith(
                            "SELECT * FROM public.orders"
                        ) &&
                        text.endsWith("FOR UPDATE")
                    ) {

                        const matches = (
                            Number(params[0]) === ORDER_ID &&
                            Number(params[1]) === CUSTOMER_ID
                        );

                        return {
                            rows: matches
                                ? [structuredClone(order)]
                                : []
                        };
                    }


                    // F. Lock exact payment attempt.

                    if (
                        text.startsWith(
                            "SELECT * FROM public.payment_attempts"
                        ) &&
                        text.endsWith("FOR UPDATE")
                    ) {

                        const current =
                            pendingAttempt || storedAttempt;

                        const matches = (
                            current.id === params[0] &&
                            current.order_id === Number(params[1])
                        );

                        return {
                            rows: matches
                                ? [structuredClone(current)]
                                : []
                        };
                    }


                    // G. Reservation expiry check.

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
                            rows: [
                                { valid: reservationValid }
                            ]
                        };
                    }


                    // H. Initial provider linking.

                    if (
                        text.startsWith(
                            "UPDATE public.payment_attempts SET razorpay_order_id"
                        )
                    ) {

                        calls.link++;

                        const [
                            providerId,
                            nextState,
                            errorCode,
                            attemptId,
                            orderId
                        ] = params;

                        if (
                            storedAttempt.id !== attemptId ||
                            storedAttempt.order_id !== Number(orderId) ||
                            ![
                                "creating",
                                "creation_unknown"
                            ].includes(storedAttempt.state)
                        ) {
                            return {
                                rows: [],
                                rowCount: 0
                            };
                        }

                        pendingAttempt = {

                            ...storedAttempt,

                            razorpay_order_id: providerId,

                            provider_linked_at: new Date(),

                            state: nextState,

                            last_error_code: errorCode,

                            updated_at: new Date()
                        };

                        return {
                            rows: [
                                structuredClone(pendingAttempt)
                            ],
                            rowCount: 1
                        };
                    }


                    // I. Escalate concurrent linked attempt.

                    if (
                        text.startsWith(
                            "UPDATE public.payment_attempts SET state = 'review_required'"
                        )
                    ) {

                        calls.escalate++;

                        const [
                            attemptId,
                            orderId,
                            providerId
                        ] = params;

                        if (
                            storedAttempt.id !== attemptId ||
                            storedAttempt.order_id !== Number(orderId) ||
                            storedAttempt.razorpay_order_id !== providerId ||
                            storedAttempt.state !== "awaiting_payment"
                        ) {
                            return {
                                rows: [],
                                rowCount: 0
                            };
                        }

                        pendingAttempt = {

                            ...storedAttempt,

                            state: "review_required",

                            last_error_code:
                                "PROVIDER_ORDER_REVIEW_REQUIRED",

                            updated_at: new Date()
                        };

                        return {
                            rows: [
                                structuredClone(pendingAttempt)
                            ],
                            rowCount: 1
                        };
                    }


                    throw new Error(
                        "UNEXPECTED_MOCK_SQL: " + text
                    );
                },


                release() {

                    assert.equal(released, false);

                    assert.equal(inTransaction, false);

                    released = true;

                    calls.release++;
                }
            };
        }
    };


    // Simulate another committed transaction
    // during the external provider request.

    const adapter = {

        async discoverOrder(snapshot) {

            calls.discover++;

            assert.equal(activeTransactions, 0);

            assert.equal(calls.connect, calls.release);

            assert.equal(Object.isFrozen(snapshot), true);

            assert.equal(snapshot.id, ATTEMPT_ID);

            assert.equal(snapshot.state, "creating");


            storedAttempt = {

                ...storedAttempt,

                ...structuredClone(concurrentChanges)
            };


            if (reservationExpires) {

                reservationValid = false;
            }


            return {

                outcome: "matched",

                attemptId: ATTEMPT_ID,

                order: makeProviderOrder(providerChanges)
            };
        }
    };


    const service = createPaymentReconciliationService({
        pool,
        adapter
    });


    return {

        calls,

        reconcile() {

            return service.reconcileAttempt(
                CUSTOMER_ID,
                ORDER_ID,
                ATTEMPT_ID
            );
        },

        getAttempt() {

            return structuredClone(storedAttempt);
        },

        getActiveTransactions() {

            return activeTransactions;
        }
    };
}


// ==================================================
// 4. COMMON SAFETY ASSERTIONS
// ==================================================

function assertTransactionsReleased(harness) {

    assert.equal(
        harness.getActiveTransactions(),
        0
    );

    assert.equal(
        harness.calls.connect,
        harness.calls.release
    );

    assert.equal(
        harness.calls.begin,
        harness.calls.commit + harness.calls.rollback
    );
}


function assertNoWrites(harness) {

    assert.equal(harness.calls.link, 0);

    assert.equal(harness.calls.escalate, 0);

    assertTransactionsReleased(harness);
}


// ==================================================
// RS41: CONCURRENT SAME PROVIDER ID
// ==================================================

test("RS41: concurrent same provider ID does not relink", async () => {

    const harness = makeHarness({

        concurrentChanges: {

            state: "awaiting_payment",

            razorpay_order_id: PROVIDER_ID,

            provider_linked_at: new Date()
        }
    });


    const result = await harness.reconcile();


    assert.equal(result.outcome, "linked");

    assert.equal(result.state, "awaiting_payment");

    assert.equal(result.requiresReview, false);

    assert.equal(
        harness.getAttempt().razorpay_order_id,
        PROVIDER_ID
    );

    assert.equal(harness.calls.commit, 2);

    assertNoWrites(harness);
});


// ==================================================
// RS42: CONFLICTING PROVIDER IDENTITIES
// ==================================================

test("RS42: rejects concurrent conflicting provider ID", async () => {

    const harness = makeHarness({

        concurrentChanges: {

            state: "awaiting_payment",

            razorpay_order_id: OTHER_PROVIDER_ID,

            provider_linked_at: new Date()
        }
    });


    await assert.rejects(

        () => harness.reconcile(),

        {
            code: "PROVIDER_ORDER_CONFLICT"
        }
    );


    assert.equal(
        harness.getAttempt().razorpay_order_id,
        OTHER_PROVIDER_ID
    );

    assert.equal(harness.calls.rollback, 1);

    assertNoWrites(harness);
});


// ==================================================
// RS43: PAID EVIDENCE AFTER LINKING
// ==================================================

test("RS43: paid evidence escalates concurrent linked attempt", async () => {

    const linkedAt = new Date("2026-01-01T00:00:00Z");

    const harness = makeHarness({

        concurrentChanges: {

            state: "awaiting_payment",

            razorpay_order_id: PROVIDER_ID,

            provider_linked_at: linkedAt
        },

        providerChanges: {

            status: "paid"
        }
    });


    const result = await harness.reconcile();

    const stored = harness.getAttempt();


    assert.equal(result.state, "review_required");

    assert.equal(result.requiresReview, true);

    assert.equal(stored.state, "review_required");

    assert.equal(stored.razorpay_order_id, PROVIDER_ID);

    assert.deepEqual(stored.provider_linked_at, linkedAt);

    assert.equal(
        stored.last_error_code,
        "PROVIDER_ORDER_REVIEW_REQUIRED"
    );

    assert.equal(harness.calls.link, 0);

    assert.equal(harness.calls.escalate, 1);

    assertTransactionsReleased(harness);
});


// ==================================================
// RS44: ATTEMPTED EVIDENCE AFTER LINKING
// ==================================================

test("RS44: attempted evidence escalates linked attempt", async () => {

    const harness = makeHarness({

        concurrentChanges: {

            state: "awaiting_payment",

            razorpay_order_id: PROVIDER_ID,

            provider_linked_at: new Date()
        },

        providerChanges: {

            status: "attempted"
        }
    });


    const result = await harness.reconcile();


    assert.equal(result.state, "review_required");

    assert.equal(result.requiresReview, true);

    assert.equal(harness.calls.link, 0);

    assert.equal(harness.calls.escalate, 1);

    assertTransactionsReleased(harness);
});


// ==================================================
// RS45: PRESERVE REVIEW REQUIRED
// ==================================================

test("RS45: older evidence cannot downgrade review required", async () => {

    const harness = makeHarness({

        concurrentChanges: {

            state: "review_required",

            razorpay_order_id: PROVIDER_ID,

            provider_linked_at: new Date(),

            last_error_code:
                "PROVIDER_ORDER_REVIEW_REQUIRED"
        }
    });


    const result = await harness.reconcile();


    assert.equal(result.state, "review_required");

    assert.equal(result.requiresReview, true);

    assert.equal(
        harness.getAttempt().state,
        "review_required"
    );

    assertNoWrites(harness);
});


// ==================================================
// RS46: PROTECT CAPTURED STATE
// ==================================================

test("RS46: cannot downgrade captured attempt", async () => {

    const harness = makeHarness({

        concurrentChanges: {

            state: "captured",

            razorpay_order_id: PROVIDER_ID,

            provider_linked_at: new Date()
        }
    });


    await assert.rejects(

        () => harness.reconcile(),

        {
            code: "INVALID_ATTEMPT_TRANSITION"
        }
    );


    assert.equal(
        harness.getAttempt().state,
        "captured"
    );

    assertNoWrites(harness);
});


// ==================================================
// RS47: PROTECT COMPLETED STATE
// ==================================================

test("RS47: cannot downgrade completed attempt", async () => {

    const harness = makeHarness({

        concurrentChanges: {

            state: "completed",

            razorpay_order_id: PROVIDER_ID,

            provider_linked_at: new Date()
        }
    });


    await assert.rejects(

        () => harness.reconcile(),

        {
            code: "INVALID_ATTEMPT_TRANSITION"
        }
    );


    assert.equal(
        harness.getAttempt().state,
        "completed"
    );

    assertNoWrites(harness);
});


// ==================================================
// RS48: PROTECT CLOSED STATE
// ==================================================

test("RS48: cannot reopen closed attempt", async () => {

    const harness = makeHarness({

        concurrentChanges: {

            state: "closed",

            closed_at: new Date()
        }
    });


    await assert.rejects(

        () => harness.reconcile(),

        {
            code: "INVALID_ATTEMPT_TRANSITION"
        }
    );


    assert.equal(
        harness.getAttempt().state,
        "closed"
    );

    assertNoWrites(harness);
});


// ==================================================
// RS49: STALE FINANCIAL EVIDENCE
// ==================================================

test("RS49: rejects financial changes during provider discovery", async () => {

    const changes = [

        {
            receipt: "tpp_changed_receipt"
        },

        {
            amount_paise: AMOUNT + 1
        },

        {
            currency: "USD"
        }
    ];


    for (const concurrentChanges of changes) {

        const harness = makeHarness({
            concurrentChanges
        });


        await assert.rejects(

            () => harness.reconcile(),

            {
                code: "STALE_RECONCILIATION_SNAPSHOT"
            }
        );


        const stored = harness.getAttempt();


        for (
            const [key, value]
            of Object.entries(concurrentChanges)
        ) {

            assert.equal(stored[key], value);
        }


        assert.equal(
            stored.razorpay_order_id,
            null
        );

        assert.equal(harness.calls.rollback, 1);

        assertNoWrites(harness);
    }
});


// ==================================================
// RS50: RESERVATION EXPIRES DURING DISCOVERY
// ==================================================

test("RS50: concurrent linked attempt expires during discovery", async () => {

    const harness = makeHarness({

        concurrentChanges: {

            state: "awaiting_payment",

            razorpay_order_id: PROVIDER_ID,

            provider_linked_at: new Date()
        },

        reservationExpires: true
    });


    const result = await harness.reconcile();


    assert.equal(result.state, "review_required");

    assert.equal(result.requiresReview, true);

    assert.equal(
        harness.getAttempt().razorpay_order_id,
        PROVIDER_ID
    );

    assert.equal(harness.calls.link, 0);

    assert.equal(harness.calls.escalate, 1);

    assertTransactionsReleased(harness);
});
