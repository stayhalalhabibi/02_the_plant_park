"use strict";

// ======================================================
// THE PLANT PARK
// CUSTOMER PAYMENT RECOVERY REGRESSION
// F122: DURABLE POST-FULFILLMENT REVIEW PROTECTION
// ======================================================

const test = require("node:test");
const assert = require("node:assert/strict");

const {
    RECOVERY_STATES,
    classifyRecoveryState,
    serializeRecoveryStatus,
    createCustomerPaymentRecoveryService
} = require("../services/customerPaymentRecoveryService");


// ======================================================
// 1. SYNTHETIC FIXTURES
// ======================================================

const CUSTOMER_ID = 7;
const ORDER_ID = 42;
const ATTEMPT_ID = "1";

const REVIEW_MARKER =
    "POST_FULFILLMENT_REVIEW_REQUIRED";

const completedRow = Object.freeze({

    order_id: ORDER_ID,

    payment_status: "paid",

    inventory_deducted: true,

    razorpay_order_id: "order_SyntheticRecovery001",

    razorpay_payment_id: "pay_SyntheticRecovery001",

    attempt_id: ATTEMPT_ID,

    attempt_state: "completed",

    attempt_count: "1",

    has_fulfillment: true,

    has_payment_transaction: true,

    has_review_transaction: false

});

function completed(changes = {}) {

    return {
        ...completedRow,
        ...changes
    };

}

function pending(changes = {}) {

    return completed({

        payment_status: "pending",

        inventory_deducted: false,

        razorpay_order_id: null,

        razorpay_payment_id: null,

        attempt_state: "awaiting_payment",

        has_fulfillment: false,

        has_payment_transaction: false,

        ...changes

    });

}


// ======================================================
// 2. MOCK DATABASE AND SERVICE
// ======================================================

function fixture(options = {}) {

    const queries = [];

    let providerCalls = 0;

    let reconciliationCalls = 0;

    const pool = {

        async query(sql, params) {

            const normalized =
                sql.trim().replace(/\s+/g, " ");

            queries.push({
                sql: normalized,
                params: [...params]
            });

            assert.match(
                normalized,
                /^SELECT\b/i
            );

            assert.doesNotMatch(
                normalized,
                /\b(INSERT|UPDATE|DELETE|TRUNCATE|ALTER|DROP)\b/i
            );

            assert.match(
                normalized,
                /WHERE o\.id = \$1 AND o\.user_id = \$2/i
            );

            assert.equal(params.length, 2);

            if (
                params[0] !== ORDER_ID ||
                params[1] !== CUSTOMER_ID
            ) {

                return { rows: [] };

            }

            if (options.missingOrder) {

                return { rows: [] };

            }

            const row =
                options.row ?? completed();

            return {
                rows: [{ ...row }]
            };

        }

    };

    const serviceProvider = () => {

        providerCalls++;

        return {

            async reconcileAttempt() {

                reconciliationCalls++;

                throw new Error(
                    "Unexpected reconciliation invocation"
                );

            }

        };

    };

    const service =
        createCustomerPaymentRecoveryService({

            pool,
            serviceProvider

        });

    return {

        service,

        queries,

        providerCalls: () => providerCalls,

        reconciliationCalls:
            () => reconciliationCalls

    };

}


// ======================================================
// 3. ASSERTION HELPERS
// ======================================================

function assertReviewRequired(status) {

    assert.equal(
        status.state,
        RECOVERY_STATES.REVIEW_REQUIRED
    );

    assert.equal(status.fulfilled, false);

    assert.equal(status.requires_review, true);

    assert.equal(status.recovery_required, true);

    assert.equal(
        status.safe_to_retry_automatically,
        false
    );

}

function assertNoFinancialCalls(f) {

    assert.equal(f.providerCalls(), 0);

    assert.equal(f.reconciliationCalls(), 0);

}


// ======================================================
// 4. F122 CUSTOMER STATUS REGRESSION
// ======================================================

test(
    "F122-CS01: completed payment with review evidence remains under review",
    async () => {

        const f = fixture({

            row: completed({
                has_review_transaction: true
            })

        });

        const result = await f.service.getStatus(
            CUSTOMER_ID,
            ORDER_ID
        );

        assertReviewRequired(result);

        assert.equal(result.order_id, ORDER_ID);

        assert.equal(result.attempt_id, ATTEMPT_ID);

        assert.equal(f.queries.length, 1);

        assertNoFinancialCalls(f);

    }
);


test(
    "F122-CS02: clean completed payment remains fulfilled",
    async () => {

        const f = fixture();

        const result = await f.service.getStatus(
            CUSTOMER_ID,
            ORDER_ID
        );

        assert.equal(
            result.state,
            RECOVERY_STATES.FULFILLED
        );

        assert.equal(result.fulfilled, true);

        assert.equal(result.requires_review, false);

        assert.equal(result.recovery_required, false);

        assert.equal(
            result.safe_to_retry_automatically,
            false
        );

        assertNoFinancialCalls(f);

    }
);


test(
    "F122-CS03: refund review evidence overrides fulfillment",
    () => {

        const result = serializeRecoveryStatus(

            completed({
                has_review_transaction: true
            })

        );

        assertReviewRequired(result);

    }
);


test(
    "F122-CS04: multiple historical attempts require review",
    () => {

        const result = serializeRecoveryStatus(

            completed({
                attempt_count: "2"
            })

        );

        assertReviewRequired(result);

    }
);


test(
    "F122-CS05: missing fulfillment evidence requires review",
    () => {

        const result = serializeRecoveryStatus(

            completed({
                has_fulfillment: false
            })

        );

        assertReviewRequired(result);

    }
);


test(
    "F122-CS06: foreign-owned order cannot be inspected",
    async () => {

        const f = fixture();

        await assert.rejects(

            () => f.service.getStatus(
                CUSTOMER_ID + 1,
                ORDER_ID
            ),

            {
                code: "ORDER_NOT_FOUND",
                status: 404
            }

        );

        assert.equal(f.queries.length, 1);

        assert.deepEqual(
            f.queries[0].params,
            [ORDER_ID, CUSTOMER_ID + 1]
        );

        assertNoFinancialCalls(f);

    }
);


test(
    "F122-CS07: SQL includes durable review-marker and refund protection",
    async () => {

        const f = fixture();

        await f.service.getStatus(
            CUSTOMER_ID,
            ORDER_ID
        );

        assert.equal(f.queries.length, 1);

        const sql = f.queries[0].sql;

        assert.match(

            sql,

            /EXISTS\s*\(\s*SELECT 1 FROM public\.payment_attempts a WHERE a\.order_id = o\.id AND a\.state = 'completed' AND starts_with\s*\(\s*a\.last_error_code,\s*'POST_FULFILLMENT_REVIEW_'\s*\)\s*\)\s*OR EXISTS/i

        );

        assert.match(
            sql,
            /pt\.processing_status IN\s*\(\s*'review_required',\s*'refund_pending',\s*'refunded'\s*\)/i
        );

        assert.match(
            sql,
            /pt\.provider_status = 'refunded'/i
        );

        assert.match(
            sql,
            /pt\.amount_refunded_paise > 0/i
        );

        assert.match(
            sql,
            /AS has_review_transaction/i
        );

        assertNoFinancialCalls(f);

    }
);


test(
    "F122-CS08: manual review blocks reconciliation",
    async () => {

        const f = fixture({

            row: completed({
                has_review_transaction: true
            })

        });

        const result = await f.service.reconcile(

            CUSTOMER_ID,

            ORDER_ID,

            ATTEMPT_ID

        );

        assert.equal(
            result.outcome,
            "status_only"
        );

        assertReviewRequired(result.status);

        assert.equal(f.queries.length, 1);

        assertNoFinancialCalls(f);

    }
);


// ======================================================
// 5. ADDITIONAL SAFETY REGRESSION
// ======================================================

test(
    "F122-CS09: fulfilled payment blocks reconciliation",
    async () => {

        const f = fixture();

        const result = await f.service.reconcile(

            CUSTOMER_ID,

            ORDER_ID,

            ATTEMPT_ID

        );

        assert.equal(result.outcome, "status_only");

        assert.equal(result.status.fulfilled, true);

        assertNoFinancialCalls(f);

    }
);


test(
    "F122-CS10: incorrect attempt identity blocks reconciliation",
    async () => {

        const f = fixture();

        await assert.rejects(

            () => f.service.reconcile(
                CUSTOMER_ID,
                ORDER_ID,
                "2"
            ),

            {
                code: "PAYMENT_ATTEMPT_NOT_FOUND",
                status: 404
            }

        );

        assertNoFinancialCalls(f);

    }
);


test(
    "F122-CS11: awaiting payment cannot trigger reconciliation",
    async () => {

        const f = fixture({
            row: pending()
        });

        const result = await f.service.reconcile(

            CUSTOMER_ID,

            ORDER_ID,

            ATTEMPT_ID

        );

        assert.equal(result.outcome, "status_only");

        assert.equal(
            result.status.state,
            RECOVERY_STATES.AWAITING_PAYMENT
        );

        assert.equal(
            result.status.safe_to_retry_automatically,
            false
        );

        assertNoFinancialCalls(f);

    }
);


test(
    "F122-CS12: missing order blocks reconciliation",
    async () => {

        const f = fixture({
            missingOrder: true
        });

        await assert.rejects(

            () => f.service.reconcile(
                CUSTOMER_ID,
                ORDER_ID,
                ATTEMPT_ID
            ),

            {
                code: "ORDER_NOT_FOUND",
                status: 404
            }

        );

        assertNoFinancialCalls(f);

    }
);


test(
    "F122-CS13: internal review marker is not exposed publicly",
    () => {

        const result = serializeRecoveryStatus(

            completed({

                last_error_code: REVIEW_MARKER,

                has_review_transaction: true

            })

        );

        assertReviewRequired(result);

        assert.equal(
            Object.hasOwn(result, "last_error_code"),
            false
        );

        assert.equal(
            JSON.stringify(result).includes(REVIEW_MARKER),
            false
        );

        assert.equal(Object.isFrozen(result), true);

    }
);


test(
    "F122-CS14: contradictory inventory evidence requires review",
    () => {

        assertReviewRequired(

            serializeRecoveryStatus(

                completed({
                    inventory_deducted: false
                })

            )

        );

    }
);


test(
    "F122-CS15: repeated status checks preserve manual review",
    async () => {

        const f = fixture({

            row: completed({
                has_review_transaction: true
            })

        });

        for (let i = 0; i < 10; i++) {

            const result = await f.service.getStatus(
                CUSTOMER_ID,
                ORDER_ID
            );

            assertReviewRequired(result);

        }

        assert.equal(f.queries.length, 10);

        assertNoFinancialCalls(f);

    }
);


test(
    "F122-CS16: every recovery state prohibits automatic retry",
    () => {

        const scenarios = [

            {
                row: pending({
                    attempt_id: null,
                    attempt_state: null,
                    attempt_count: "0"
                }),
                state: RECOVERY_STATES.NO_ATTEMPT
            },

            {
                row: pending(),
                state: RECOVERY_STATES.AWAITING_PAYMENT
            },

            {
                row: pending({
                    attempt_state: "creation_unknown"
                }),
                state: RECOVERY_STATES.RECOVERY_PENDING
            },

            {
                row: completed(),
                state: RECOVERY_STATES.FULFILLED
            },

            {
                row: completed({
                    has_review_transaction: true
                }),
                state: RECOVERY_STATES.REVIEW_REQUIRED
            }

        ];

        for (const scenario of scenarios) {

            assert.equal(
                classifyRecoveryState(scenario.row),
                scenario.state
            );

            const result =
                serializeRecoveryStatus(scenario.row);

            assert.equal(
                result.safe_to_retry_automatically,
                false
            );

        }

    }
);


// ======================================================
// END OF CUSTOMER PAYMENT RECOVERY REGRESSION
// ======================================================