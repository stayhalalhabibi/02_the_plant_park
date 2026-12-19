"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
    COMPLETION_OUTCOMES,
    classifyCompletionEvidence,
    inspectRecoveryCompletion
} = require("../utils/paymentRecoveryCompletion");

const {
    generateReceipt
} = require("../utils/paymentAttempts");


// ======================================================
// 1. SYNTHETIC FINANCIAL FIXTURES
// ======================================================

const REVIEW_MARKER =
    "POST_FULFILLMENT_REVIEW_REQUIRED";

const providerOrderId =
    "order_SyntheticRecovery001";

const providerPaymentId =
    "pay_SyntheticRecovery001";

function createFixture() {

    return {

        attemptId: "1",

        order: {
            id: 42,
            user_id: 7,
            total_amount: "1199.00",
            status: "confirmed",
            payment_status: "paid",
            reservation_status: "consumed",
            inventory_deducted: true,
            razorpay_order_id: providerOrderId,
            razorpay_payment_id: providerPaymentId
        },

        attempt: {
            id: "1",
            order_id: 42,
            receipt: generateReceipt(),
            amount_paise: "119900",
            currency: "INR",
            razorpay_order_id: providerOrderId,
            state: "completed",
            last_error_code: null
        },

        transactions: [{
            id: "10",
            payment_attempt_id: "1",
            razorpay_payment_id: providerPaymentId,
            amount_paise: "119900",
            currency: "INR",
            provider_status: "captured",
            processing_status: "completed",
            amount_refunded_paise: "0",
            captured: true
        }],

        marker: {
            id: "100",
            order_id: 42,
            payment_attempt_id: "1",
            payment_transaction_id: "10",
            amount_paise: "119900",
            currency: "INR",
            fulfilled_at:
                "2026-01-01T00:00:00.000Z"
        }

    };

}


// ======================================================
// 2. SHARED ASSERTIONS
// ======================================================

function assertReview(result, reason) {

    assert.equal(
        result.outcome,
        COMPLETION_OUTCOMES.REVIEW_REQUIRED
    );

    assert.equal(result.completed, false);

    assert.equal(result.requiresReview, true);

    assert.equal(result.attemptId, "1");

    assert.equal(result.orderId, 42);

    if (reason !== undefined) {
        assert.equal(result.reason, reason);
    }

    assert.equal(Object.isFrozen(result), true);

}


// ======================================================
// 3. PERSISTENT FINANCIAL REVIEW
// ======================================================

test(
    "F122-RC01: completed payment preserves persistent review",
    () => {

        const fixture = createFixture();

        fixture.attempt.last_error_code =
            REVIEW_MARKER;

        const before = structuredClone(fixture);

        const result =
            classifyCompletionEvidence(fixture);

        assertReview(result, REVIEW_MARKER);

        assert.deepEqual(fixture, before);

    }
);


// ======================================================
// 4. NORMAL COMPLETION COMPATIBILITY
// ======================================================

test(
    "F122-RC02: clean completed payment remains completed",
    () => {

        const fixture = createFixture();

        const before = structuredClone(fixture);

        const result =
            classifyCompletionEvidence(fixture);

        assert.equal(
            result.outcome,
            COMPLETION_OUTCOMES.COMPLETED
        );

        assert.equal(result.completed, true);

        assert.equal(result.requiresReview, false);

        assert.equal(result.transactionId, "10");

        assert.equal(result.reason, "ALREADY_FULFILLED");

        assert.equal(Object.isFrozen(result), true);

        assert.deepEqual(fixture, before);

    }
);


test(
    "F122-RC03: unrelated error code does not trigger persistent review",
    () => {

        const fixture = createFixture();

        fixture.attempt.last_error_code =
            "SYNTHETIC_UNRELATED_ERROR";

        const result =
            classifyCompletionEvidence(fixture);

        assert.equal(
            result.outcome,
            COMPLETION_OUTCOMES.COMPLETED
        );

        assert.equal(result.completed, true);

        assert.equal(result.requiresReview, false);

    }
);


// ======================================================
// 5. REFUND EVIDENCE PROTECTION
// ======================================================

test(
    "F122-RC04: refunded amount prevents clean completion",
    () => {

        const fixture = createFixture();

        fixture.transactions[0]
            .amount_refunded_paise = "100";

        const result =
            classifyCompletionEvidence(fixture);

        assertReview(
            result,
            "PAYMENT_REFUND_REVIEW_REQUIRED"
        );

    }
);


// ======================================================
// 6. MISSING FULFILLMENT EVIDENCE
// ======================================================

test(
    "F122-RC05: missing fulfillment marker requires review",
    () => {

        const fixture = createFixture();

        fixture.marker = null;

        const result =
            classifyCompletionEvidence(fixture);

        assertReview(
            result,
            "FULFILLMENT_STATE_CONFLICT"
        );

    }
);


// ======================================================
// 7. COMPETING FINANCIAL PAYMENTS
// ======================================================

test(
    "F122-RC06: competing financial payments require review",
    () => {

        const fixture = createFixture();

        fixture.transactions.push({

            ...fixture.transactions[0],

            id: "11",

            razorpay_payment_id:
                "pay_SyntheticRecovery002"

        });

        const result =
            classifyCompletionEvidence(fixture);

        assertReview(
            result,
            "COMPETING_PAYMENT"
        );

    }
);


// ======================================================
// 8. DATABASE ERROR PROPAGATION
// ======================================================

test(
    "F122-RC07: database failure must propagate unchanged",
    async () => {

        const failure = new Error(
            "Synthetic database failure"
        );

        failure.code = "ECONNRESET";

        let calls = 0;

        const client = {

            async query() {

                calls++;

                throw failure;

            }

        };

        await assert.rejects(

            () => inspectRecoveryCompletion(
                client,
                "1"
            ),

            error => {

                assert.equal(error, failure);

                return true;

            }

        );

        assert.equal(calls, 1);

    }
);


// ======================================================
// 9. PERSISTENT REVIEW REPLAY
// ======================================================

test(
    "F122-RC08: repeated inspection cannot clear review",
    () => {

        const fixture = createFixture();

        fixture.attempt.last_error_code =
            REVIEW_MARKER;

        const before = structuredClone(fixture);

        for (let i = 0; i < 100; i++) {

            const result =
                classifyCompletionEvidence(fixture);

            assertReview(result, REVIEW_MARKER);

        }

        assert.deepEqual(fixture, before);

    }
);


// ======================================================
// END OF RECOVERY COMPLETION REGRESSION
// ======================================================