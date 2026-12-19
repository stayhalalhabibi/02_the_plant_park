"use strict";

// ======================================================
// THE PLANT PARK
// WEBHOOK COMPLETION REGRESSION
// F122: DURABLE FINANCIAL REVIEW PROTECTION
// ======================================================

const test = require("node:test");
const assert = require("node:assert/strict");

const {
    WEBHOOK_COMPLETION_OUTCOMES,
    inspectWebhookCompletion
} = require("../utils/paymentWebhookCompletion");

const {
    inspectRecoveryCompletion
} = require("../utils/paymentRecoveryCompletion");

const {
    generateReceipt
} = require("../utils/paymentAttempts");


// ======================================================
// 1. SYNTHETIC IDENTITIES
// ======================================================

const EVENT_ID = "50";
const ATTEMPT_ID = "1";
const TRANSACTION_ID = "10";
const ORDER_ID = 42;
const CUSTOMER_ID = 7;

const PROVIDER_ORDER_ID =
    "order_SyntheticRecovery001";

const PROVIDER_PAYMENT_ID =
    "pay_SyntheticRecovery001";

const REVIEW_MARKER =
    "POST_FULFILLMENT_REVIEW_REQUIRED";


// ======================================================
// 2. MOCK DATABASE FIXTURE
// ======================================================

function createFixture(options = {}) {

    const queries = [];

    const event = {

        id: EVENT_ID,

        event_type: "payment.captured",

        provider_order_id: PROVIDER_ORDER_ID,

        provider_payment_id: PROVIDER_PAYMENT_ID,

        provider_refund_id: null,

        recovery_ready: true,

        ...options.event

    };

    const order = {

        id: ORDER_ID,

        user_id: CUSTOMER_ID,

        total_amount: "1199.00",

        status: "confirmed",

        payment_status: "paid",

        reservation_status: "consumed",

        inventory_deducted: true,

        razorpay_order_id: PROVIDER_ORDER_ID,

        razorpay_payment_id: PROVIDER_PAYMENT_ID

    };

    const attempt = {

        id: ATTEMPT_ID,

        order_id: ORDER_ID,

        receipt: generateReceipt(),

        amount_paise: "119900",

        currency: "INR",

        razorpay_order_id: PROVIDER_ORDER_ID,

        state: "completed",

        last_error_code: null,

        ...options.attempt

    };

    const payment = {

        id: TRANSACTION_ID,

        payment_attempt_id: ATTEMPT_ID,

        razorpay_payment_id: PROVIDER_PAYMENT_ID,

        amount_paise: "119900",

        currency: "INR",

        provider_status: "captured",

        processing_status: "completed",

        amount_refunded_paise: "0",

        ...options.payment

    };

    const marker = {

        id: "100",

        order_id: ORDER_ID,

        payment_attempt_id: ATTEMPT_ID,

        payment_transaction_id: TRANSACTION_ID,

        amount_paise: "119900",

        currency: "INR",

        fulfilled_at:
            "2026-01-01T00:00:00.000Z"

    };


    function response(rows) {

        return {

            rows: structuredClone(rows),

            rowCount: rows.length

        };

    }


    const client = {

        async query(sql, params = []) {

            const normalized =
                sql.trim().replace(/\s+/g, " ");

            // No mutation is permitted during inspection.

            assert.match(
                normalized,
                /^SELECT\b/i
            );

            assert.doesNotMatch(
                normalized,
                /\b(INSERT|DELETE|TRUNCATE|ALTER|DROP)\b/i
            );

            if (options.databaseError) {

                throw options.databaseError;

            }


            // A. Durable webhook event

            if (
                /FROM public\.payment_webhook_events\b/i
                    .test(normalized)
            ) {

                queries.push("EVENT");

                assert.deepEqual(params, [EVENT_ID]);

                assert.match(
                    normalized,
                    /WHERE id = \$1::bigint FOR UPDATE/i
                );

                return response([event]);

            }


            // B. Webhook-to-attempt mapping

            if (
                /FROM public\.payment_attempts WHERE razorpay_order_id = \$1$/i
                    .test(normalized)
            ) {

                queries.push("WEBHOOK_MAPPING");

                assert.deepEqual(
                    params,
                    [PROVIDER_ORDER_ID]
                );

                if (options.missingAttempt) {

                    return response([]);

                }

                if (options.duplicateAttempts) {

                    return response([
                        { attempt_id: ATTEMPT_ID },
                        { attempt_id: "2" }
                    ]);

                }

                return response([
                    { attempt_id: ATTEMPT_ID }
                ]);

            }


            // C. Trusted recovery mapping

            if (
                /FROM public\.payment_attempts AS attempt INNER JOIN public\.orders AS orders/i
                    .test(normalized)
            ) {

                queries.push("RECOVERY_MAPPING");

                assert.deepEqual(
                    params,
                    [ATTEMPT_ID]
                );

                assert.match(
                    normalized,
                    /ON orders\.id = attempt\.order_id/i
                );

                assert.match(
                    normalized,
                    /WHERE attempt\.id = \$1/i
                );

                return response([{

                    attempt_id: ATTEMPT_ID,

                    order_id: ORDER_ID,

                    razorpay_order_id: PROVIDER_ORDER_ID,

                    customer_id: CUSTOMER_ID

                }]);

            }


            // D. Lock customer-owned order

            if (
                /FROM public\.orders WHERE id = \$1 AND user_id = \$2 FOR UPDATE/i
                    .test(normalized)
            ) {

                queries.push("ORDER");

                assert.deepEqual(
                    params,
                    [ORDER_ID, CUSTOMER_ID]
                );

                return response([order]);

            }


            // E. Lock exact payment attempt

            if (
                /FROM public\.payment_attempts WHERE order_id = \$1 AND razorpay_order_id = \$2 FOR UPDATE/i
                    .test(normalized)
            ) {

                queries.push("ATTEMPT");

                assert.deepEqual(
                    params,
                    [ORDER_ID, PROVIDER_ORDER_ID]
                );

                // Persistent review evidence must be loaded.

                assert.match(
                    normalized,
                    /SELECT\b.*\blast_error_code\b.*FROM public\.payment_attempts/i
                );

                return response([attempt]);

            }


            // F. Load stored financial transactions

            if (
                /FROM public\.payment_transactions WHERE payment_attempt_id = \$1 ORDER BY id FOR UPDATE/i
                    .test(normalized)
            ) {

                queries.push("TRANSACTIONS");

                assert.deepEqual(
                    params,
                    [ATTEMPT_ID]
                );

                return response([payment]);

            }


            // G. Load immutable fulfillment marker

            if (
                /FROM public\.order_fulfillments WHERE order_id = \$1/i
                    .test(normalized)
            ) {

                queries.push("FULFILLMENT_MARKER");

                assert.deepEqual(
                    params,
                    [ORDER_ID]
                );

                return response([marker]);

            }


            // H. Verify exact webhook payment binding

            if (
                /FROM public\.payment_transactions AS payment JOIN public\.payment_attempts AS attempt/i
                    .test(normalized)
            ) {

                queries.push("PAYMENT_BINDING");

                assert.deepEqual(
                    params,
                    [TRANSACTION_ID, ATTEMPT_ID]
                );

                assert.match(
                    normalized,
                    /WHERE payment\.id = \$1::bigint AND payment\.payment_attempt_id = \$2::bigint/i
                );

                return response([{

                    transaction_id: TRANSACTION_ID,

                    attempt_id: ATTEMPT_ID,

                    razorpay_payment_id:
                        payment.razorpay_payment_id,

                    provider_status:
                        payment.provider_status,

                    processing_status:
                        payment.processing_status,

                    amount_refunded_paise:
                        payment.amount_refunded_paise,

                    razorpay_order_id:
                        PROVIDER_ORDER_ID

                }]);

            }

            throw new Error(
                `Unexpected SQL: ${normalized}`
            );

        }

    };


    function snapshot() {

        return structuredClone({

            event,

            order,

            attempt,

            payment,

            marker

        });

    }


    return {

        client,

        queries,

        snapshot

    };

}


// ======================================================
// 3. ASSERTION HELPERS
// ======================================================

function assertReview(result, reason) {

    assert.equal(
        result.outcome,
        WEBHOOK_COMPLETION_OUTCOMES.REVIEW_REQUIRED
    );

    assert.equal(result.completed, false);

    assert.equal(result.requiresReview, true);

    assert.equal(result.eventId, EVENT_ID);

    assert.equal(result.reason, reason);

    assert.equal(Object.isFrozen(result), true);

}


const REVIEW_QUERY_SEQUENCE = [

    "EVENT",

    "WEBHOOK_MAPPING",

    "RECOVERY_MAPPING",

    "ORDER",

    "ATTEMPT",

    "TRANSACTIONS",

    "FULFILLMENT_MARKER"

];


// ======================================================
// 4. WEBHOOK COMPLETION REGRESSION
// ======================================================

test(
    "F122-WC01: persistent review marker blocks webhook completion",
    async () => {

        const f = createFixture({

            attempt: {
                last_error_code: REVIEW_MARKER
            }

        });

        const before = f.snapshot();

        const result =
            await inspectWebhookCompletion(
                f.client,
                EVENT_ID
            );

        assertReview(result, REVIEW_MARKER);

        assert.equal(result.attemptId, ATTEMPT_ID);

        assert.deepEqual(
            f.queries,
            REVIEW_QUERY_SEQUENCE
        );

        assert.deepEqual(f.snapshot(), before);

    }
);


test(
    "F122-WC02: clean completed payment remains completed",
    async () => {

        const f = createFixture();

        const before = f.snapshot();

        const result =
            await inspectWebhookCompletion(
                f.client,
                EVENT_ID
            );

        assert.equal(
            result.outcome,
            WEBHOOK_COMPLETION_OUTCOMES.COMPLETED
        );

        assert.equal(result.completed, true);

        assert.equal(result.requiresReview, false);

        assert.equal(
            result.reason,
            "WEBHOOK_ALREADY_FULFILLED"
        );

        assert.deepEqual(f.queries, [

            ...REVIEW_QUERY_SEQUENCE,

            "PAYMENT_BINDING"

        ]);

        assert.deepEqual(f.snapshot(), before);

    }
);


test(
    "F122-WC03: conflicting webhook payment identity requires review",
    async () => {

        const f = createFixture({

            event: {

                provider_payment_id:
                    "pay_SyntheticRecovery002"

            }

        });

        const result =
            await inspectWebhookCompletion(
                f.client,
                EVENT_ID
            );

        assertReview(
            result,
            "WEBHOOK_COMPLETION_PAYMENT_CONFLICT"
        );

        assert.equal(
            f.queries.includes("PAYMENT_BINDING"),
            true
        );

    }
);


test(
    "F122-WC04: order.paid preserves persistent financial review",
    async () => {

        const f = createFixture({

            event: {
                event_type: "order.paid"
            },

            attempt: {
                last_error_code: REVIEW_MARKER
            }

        });

        const result =
            await inspectWebhookCompletion(
                f.client,
                EVENT_ID
            );

        assertReview(result, REVIEW_MARKER);

        assert.deepEqual(
            f.queries,
            REVIEW_QUERY_SEQUENCE
        );

    }
);


test(
    "F122-WC05: missing attempt cannot authorize completion",
    async () => {

        const f = createFixture({
            missingAttempt: true
        });

        const result =
            await inspectWebhookCompletion(
                f.client,
                EVENT_ID
            );

        assert.equal(
            result.outcome,
            WEBHOOK_COMPLETION_OUTCOMES.NOT_COMPLETED
        );

        assert.equal(result.completed, false);

        assert.equal(result.requiresReview, false);

        assert.equal(
            result.reason,
            "WEBHOOK_PAYMENT_ATTEMPT_NOT_FOUND"
        );

        assert.deepEqual(f.queries, [
            "EVENT",
            "WEBHOOK_MAPPING"
        ]);

    }
);


test(
    "F122-WC06: duplicate attempt mapping requires review",
    async () => {

        const f = createFixture({
            duplicateAttempts: true
        });

        const result =
            await inspectWebhookCompletion(
                f.client,
                EVENT_ID
            );

        assertReview(
            result,
            "WEBHOOK_PAYMENT_MAPPING_CONFLICT"
        );

        assert.deepEqual(f.queries, [
            "EVENT",
            "WEBHOOK_MAPPING"
        ]);

    }
);


test(
    "F122-WC07: non-capture event remains not applicable",
    async () => {

        const f = createFixture({

            event: {
                event_type: "payment.failed"
            }

        });

        const result =
            await inspectWebhookCompletion(
                f.client,
                EVENT_ID
            );

        assert.equal(
            result.outcome,
            WEBHOOK_COMPLETION_OUTCOMES.NOT_APPLICABLE
        );

        assert.equal(result.completed, false);

        assert.equal(result.requiresReview, false);

        assert.deepEqual(f.queries, ["EVENT"]);

    }
);


test(
    "F122-WC08: database error propagates unchanged",
    async () => {

        const failure = new Error(
            "Synthetic database failure"
        );

        failure.code = "ECONNRESET";

        const f = createFixture({
            databaseError: failure
        });

        await assert.rejects(

            () => inspectWebhookCompletion(
                f.client,
                EVENT_ID
            ),

            error => {

                assert.equal(error, failure);

                return true;

            }

        );

    }
);


test(
    "F122-WC09: refunded amount requires review",
    async () => {

        const f = createFixture({

            payment: {
                amount_refunded_paise: "100"
            }

        });

        const result =
            await inspectWebhookCompletion(
                f.client,
                EVENT_ID
            );

        assertReview(
            result,
            "PAYMENT_REFUND_REVIEW_REQUIRED"
        );

        assert.equal(
            f.queries.includes("PAYMENT_BINDING"),
            false
        );

    }
);


test(
    "F122-WC10: 100 repeated webhook inspections preserve review",
    async () => {

        const f = createFixture({

            attempt: {
                last_error_code: REVIEW_MARKER
            }

        });

        const before = f.snapshot();

        for (let i = 0; i < 100; i++) {

            const result =
                await inspectWebhookCompletion(
                    f.client,
                    EVENT_ID
                );

            assertReview(result, REVIEW_MARKER);

        }

        assert.equal(
            f.queries.length,
            100 * REVIEW_QUERY_SEQUENCE.length
        );

        assert.equal(
            f.queries.includes("PAYMENT_BINDING"),
            false
        );

        assert.deepEqual(f.snapshot(), before);

    }
);


// ======================================================
// 5. DIRECT RECOVERY COMPLETION INTEGRATION
// ======================================================

test(
    "F122-WC11: recovery inspection loads persistent review evidence",
    async () => {

        const f = createFixture({

            attempt: {
                last_error_code: REVIEW_MARKER
            }

        });

        const before = f.snapshot();

        const result =
            await inspectRecoveryCompletion(
                f.client,
                ATTEMPT_ID
            );

        assert.equal(
            result.outcome,
            "review_required"
        );

        assert.equal(result.completed, false);

        assert.equal(result.requiresReview, true);

        assert.equal(result.reason, REVIEW_MARKER);

        assert.equal(result.attemptId, ATTEMPT_ID);

        assert.equal(result.orderId, ORDER_ID);

        assert.deepEqual(
            f.queries,
            REVIEW_QUERY_SEQUENCE.slice(2)
        );

        assert.deepEqual(f.snapshot(), before);

    }
);


test(
    "F122-WC12: clean recovery inspection preserves completion",
    async () => {

        const f = createFixture();

        const before = f.snapshot();

        const result =
            await inspectRecoveryCompletion(
                f.client,
                ATTEMPT_ID
            );

        assert.equal(result.outcome, "completed");

        assert.equal(result.completed, true);

        assert.equal(result.requiresReview, false);

        assert.equal(
            result.transactionId,
            TRANSACTION_ID
        );

        assert.equal(
            result.reason,
            "ALREADY_FULFILLED"
        );

        assert.deepEqual(
            f.queries,
            REVIEW_QUERY_SEQUENCE.slice(2)
        );

        assert.deepEqual(f.snapshot(), before);

    }
);


// ======================================================
// END OF WEBHOOK COMPLETION REGRESSION
// ======================================================