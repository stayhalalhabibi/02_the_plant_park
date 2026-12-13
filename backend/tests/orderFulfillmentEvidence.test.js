"use strict";

// ==================================================
// THE PLANT PARK
// H.7.4(B): Payment Evidence and State Validation
// Mock database only
// ==================================================

const test = require("node:test");
const assert = require("node:assert/strict");

const {
    fulfillOrder
} = require("../utils/orderFulfillment");

// ==================================================
// 1. SYNTHETIC PAYMENT REFERENCE
// ==================================================

const CUSTOMER_ID = 1;

const REFERENCE = Object.freeze({
    orderId: 10,
    attemptId: "20",
    transactionId: "30",
    providerPaymentId: "pay_TestPayment123"
});

// ==================================================
// 2. SYNTHETIC DATABASE FIXTURES
// ==================================================

function createFixtures() {

    return {

        order: {
            id: 10,
            user_id: 1,
            total_amount: "548.00",
            shipping_address: "Synthetic test address",
            status: "pending",
            payment_status: "pending",
            inventory_deducted: false,
            reservation_status: "active",
            razorpay_order_id: "order_TestOrder123",
            razorpay_payment_id: null,
            subtotal: "499.00",
            bundle_discount: "0.00",
            percentage_discount: "0.00",
            shipping_charge: "49.00",
            reserved_at: new Date(),
            reservation_expires_at: new Date(
                Date.now() + 900000
            )
        },

        attempt: {
            id: "20",
            order_id: 10,
            amount_paise: "54800",
            currency: "INR",
            razorpay_order_id: "order_TestOrder123",
            state: "captured"
        },

        payment: {
            id: "30",
            payment_attempt_id: "20",
            razorpay_payment_id: "pay_TestPayment123",
            amount_paise: "54800",
            currency: "INR",
            provider_status: "captured",
            processing_status: "observed",
            amount_refunded_paise: "0"
        },

        competingPayment: false,

        reservationLive: true,

        marker: null
    };
}

// ==================================================
// 3. STRICT MOCK DATABASE
// ==================================================

function createMockPool(fixtures) {

    const queries = [];

    let connections = 0;
    let releases = 0;

    function result(rows = []) {

        return {
            rows,
            rowCount: rows.length
        };
    }

    const client = {

        async query(sql, params = []) {

            const normalized = String(sql)
                .replace(/\s+/g, " ")
                .trim()
                .toLowerCase();

            queries.push({
                sql: normalized,
                params
            });

            // Transaction controls.

            if (
                normalized.startsWith("begin") ||
                normalized.startsWith("set local") ||
                normalized === "rollback" ||
                normalized === "commit"
            ) {
                return result();
            }

            // Customer advisory lock.

            if (
                normalized.includes(
                    "pg_advisory_xact_lock"
                )
            ) {

                assert.deepEqual(
                    params,
                    [90211, CUSTOMER_ID]
                );

                return result([{}]);
            }

            // Competing payment check.

            if (
                normalized.includes("select exists") &&
                normalized.includes(
                    "payment_transactions"
                ) &&
                normalized.includes(
                    "payment_attempts"
                )
            ) {

                assert.deepEqual(
                    params,
                    [10, "30"]
                );

                return result([
                    {
                        found:
                            fixtures.competingPayment
                    }
                ]);
            }

            // Reservation expiry check.

            if (
                normalized.includes("select exists") &&
                normalized.includes("public.orders") &&
                normalized.includes(
                    "reservation_expires_at"
                )
            ) {

                assert.deepEqual(params, [10]);

                return result([
                    {
                        valid:
                            fixtures.reservationLive
                    }
                ]);
            }

            // Existing fulfillment marker.

            if (
                normalized.includes(
                    "from public.order_fulfillments"
                )
            ) {

                assert.deepEqual(params, [10]);

                return result(
                    fixtures.marker
                        ? [fixtures.marker]
                        : []
                );
            }

            // Customer-owned order.

            if (
                /\bfrom (public\.)?orders\b/
                    .test(normalized) &&
                normalized.includes("for update")
            ) {

                assert.ok(
                    params.includes(10),
                    "Order ID must be parameterized"
                );

                assert.ok(
                    params.includes(CUSTOMER_ID),
                    "Customer ID must be parameterized"
                );

                if (
                    !fixtures.order ||
                    fixtures.order.user_id !==
                        CUSTOMER_ID
                ) {
                    return result();
                }

                return result([fixtures.order]);
            }

            // Payment attempt.

            if (
                normalized.includes(
                    "from public.payment_attempts"
                ) &&
                normalized.includes("for update")
            ) {

                assert.deepEqual(
                    params,
                    ["20", 10]
                );

                if (
                    !fixtures.attempt ||
                    fixtures.attempt.order_id !== 10
                ) {
                    return result();
                }

                return result([fixtures.attempt]);
            }

            // Payment transaction.

            if (
                normalized.includes(
                    "from public.payment_transactions"
                ) &&
                normalized.includes("for update")
            ) {

                assert.deepEqual(
                    params,
                    ["30", "20"]
                );

                if (
                    !fixtures.payment ||
                    fixtures.payment
                        .payment_attempt_id !== "20"
                ) {
                    return result();
                }

                return result([fixtures.payment]);
            }

            // Stop before inventory operations.
            // This phase tests payment eligibility only.

            if (
                normalized.includes(
                    "from public.order_items"
                ) &&
                normalized.includes("for update")
            ) {

                throw new Error(
                    "TEST_INVENTORY_BOUNDARY"
                );
            }

            // Unexpected queries must fail the test.

            throw new Error(
                `UNEXPECTED_TEST_QUERY: ${normalized}`
            );
        },

        release() {
            releases++;
        }
    };

    const pool = {

        async connect() {
            connections++;
            return client;
        },

        async query() {

            throw new Error(
                "UNEXPECTED_POOL_QUERY"
            );
        }
    };

    return {

        pool,

        queries,

        getConnections() {
            return connections;
        },

        getReleases() {
            return releases;
        }
    };
}

// ==================================================
// 4. TEST ASSERTION HELPERS
// ==================================================

function assertSafeRollback(mock) {

    assert.equal(
        mock.getConnections(),
        1
    );

    assert.equal(
        mock.getReleases(),
        1
    );

    assert.equal(
        mock.queries.filter(
            entry => entry.sql === "rollback"
        ).length,
        1,
        "Exactly one rollback required"
    );

    assert.equal(
        mock.queries.filter(
            entry => entry.sql === "commit"
        ).length,
        0,
        "Rejected fulfillment must not commit"
    );

    const writes = mock.queries.filter(
        entry =>
            /^(insert|update|delete|truncate)\b/
                .test(entry.sql)
    );

    assert.equal(
        writes.length,
        0,
        "Rejected payment must not modify records"
    );
}

async function assertRejected(
    fixtures,
    expectedCode = null
) {

    const mock = createMockPool(fixtures);

    await assert.rejects(

        () => fulfillOrder(
            mock.pool,
            CUSTOMER_ID,
            REFERENCE
        ),

        error => {

            assert.ok(error instanceof Error);

            assert.notEqual(
                error.message,
                "TEST_INVENTORY_BOUNDARY"
            );

            assert.ok(
                !error.message.startsWith(
                    "UNEXPECTED_TEST_QUERY"
                ),
                error.message
            );

            assert.notEqual(
                error.message,
                "UNEXPECTED_POOL_QUERY"
            );

            assert.notEqual(
                error.name,
                "AssertionError"
            );

            assert.notEqual(
                error.name,
                "TypeError"
            );

            assert.notEqual(
                error.name,
                "ReferenceError"
            );

            if (expectedCode !== null) {

                assert.equal(
                    error.code,
                    expectedCode
                );
            }

            return true;
        }
    );

    assertSafeRollback(mock);
}

// ==================================================
// 5. CUSTOMER OWNERSHIP
// ==================================================

test("Reject missing order", async () => {

    const fixtures = createFixtures();

    fixtures.order = null;

    await assertRejected(fixtures);
});

test("Reject another customer's order", async () => {

    const fixtures = createFixtures();

    fixtures.order.user_id = 2;

    await assertRejected(fixtures);
});

// ==================================================
// 6. PAYMENT ATTEMPT OWNERSHIP
// ==================================================

test("Reject missing payment attempt", async () => {

    const fixtures = createFixtures();

    fixtures.attempt = null;

    await assertRejected(
        fixtures,
        "PAYMENT_ATTEMPT_NOT_FOUND"
    );
});

test("Reject attempt belonging to another order", async () => {

    const fixtures = createFixtures();

    fixtures.attempt.order_id = 999;

    await assertRejected(
        fixtures,
        "PAYMENT_ATTEMPT_NOT_FOUND"
    );
});

// ==================================================
// 7. PAYMENT TRANSACTION OWNERSHIP
// ==================================================

test("Reject missing payment transaction", async () => {

    const fixtures = createFixtures();

    fixtures.payment = null;

    await assertRejected(
        fixtures,
        "PAYMENT_TRANSACTION_NOT_FOUND"
    );
});

test("Reject transaction belonging to another attempt", async () => {

    const fixtures = createFixtures();

    fixtures.payment.payment_attempt_id = "999";

    await assertRejected(
        fixtures,
        "PAYMENT_TRANSACTION_NOT_FOUND"
    );
});

// ==================================================
// 8. PAYMENT AMOUNT VALIDATION
// ==================================================

for (const target of ["attempt", "payment"]) {

    for (const amount of [
        "1",
        "54799",
        "54801",
        "9999999999"
    ]) {

        test(
            `Reject ${target} amount ${amount}`,
            async () => {

                const fixtures = createFixtures();

                fixtures[target].amount_paise =
                    amount;

                await assertRejected(
                    fixtures,
                    "PAYMENT_BINDING_MISMATCH"
                );
            }
        );
    }
}

// ==================================================
// 9. CURRENCY VALIDATION
// ==================================================

for (const target of ["attempt", "payment"]) {

    for (const currency of [
        "USD",
        "EUR",
        "GBP",
        "JPY",
        "inr",
        null
    ]) {

        test(
            `Reject ${target} currency ${currency}`,
            async () => {

                const fixtures = createFixtures();

                fixtures[target].currency =
                    currency;

                await assertRejected(
                    fixtures,
                    "PAYMENT_BINDING_MISMATCH"
                );
            }
        );
    }
}

// ==================================================
// 10. PROVIDER IDENTITY VALIDATION
// ==================================================

for (const providerOrderId of [
    null,
    "",
    "invalid",
    "pay_Test123",
    "order_Test-123"
]) {

    test(
        `Reject invalid provider order ID ${providerOrderId}`,
        async () => {

            const fixtures = createFixtures();

            fixtures.attempt.razorpay_order_id =
                providerOrderId;

            await assertRejected(
                fixtures,
                "PAYMENT_BINDING_MISMATCH"
            );
        }
    );
}

test("Reject mismatched provider payment ID", async () => {

    const fixtures = createFixtures();

    fixtures.payment.razorpay_payment_id =
        "pay_OtherPayment123";

    await assertRejected(
        fixtures,
        "PAYMENT_BINDING_MISMATCH"
    );
});

test("Reject mismatched stored order ID", async () => {

    const fixtures = createFixtures();

    fixtures.order.razorpay_order_id =
        "order_OtherOrder123";

    await assertRejected(
        fixtures,
        "PAYMENT_BINDING_MISMATCH"
    );
});

test("Reject mismatched stored payment ID", async () => {

    const fixtures = createFixtures();

    fixtures.order.razorpay_payment_id =
        "pay_OtherPayment123";

    await assertRejected(
        fixtures,
        "PAYMENT_BINDING_MISMATCH"
    );
});

// ==================================================
// 11. COMPETING FINANCIAL PAYMENTS
// ==================================================

test("Reject competing captured payment", async () => {

    const fixtures = createFixtures();

    fixtures.competingPayment = true;

    await assertRejected(
        fixtures,
        "COMPETING_PAYMENT"
    );
});

// ==================================================
// 12. ORDER STATE VALIDATION
// ==================================================

for (const status of [
    "confirmed",
    "cancelled",
    "shipped",
    "delivered",
    null
]) {

    test(
        `Reject order status ${status}`,
        async () => {

            const fixtures = createFixtures();

            fixtures.order.status = status;

            await assertRejected(
                fixtures,
                "PAYMENT_NOT_FULFILLABLE"
            );
        }
    );
}

for (const status of [
    "paid",
    "failed",
    "refunded",
    "inventory_issue",
    null
]) {

    test(
        `Reject order payment status ${status}`,
        async () => {

            const fixtures = createFixtures();

            fixtures.order.payment_status = status;

            await assertRejected(
                fixtures,
                "PAYMENT_NOT_FULFILLABLE"
            );
        }
    );
}

test("Reject already deducted inventory without marker", async () => {

    const fixtures = createFixtures();

    fixtures.order.inventory_deducted = true;

    await assertRejected(
        fixtures,
        "PAYMENT_NOT_FULFILLABLE"
    );
});

// ==================================================
// 13. RESERVATION STATE VALIDATION
// ==================================================

for (const status of [
    "none",
    "released",
    "consumed",
    null
]) {

    test(
        `Reject reservation status ${status}`,
        async () => {

            const fixtures = createFixtures();

            fixtures.order.reservation_status =
                status;

            await assertRejected(
                fixtures,
                "PAYMENT_NOT_FULFILLABLE"
            );
        }
    );
}

// ==================================================
// 14. PAYMENT ATTEMPT STATE VALIDATION
// ==================================================

for (const state of [
    "creating",
    "awaiting_payment",
    "creation_unknown",
    "completed",
    "review_required",
    "closed",
    null
]) {

    test(
        `Reject payment attempt state ${state}`,
        async () => {

            const fixtures = createFixtures();

            fixtures.attempt.state = state;

            await assertRejected(
                fixtures,
                "PAYMENT_NOT_FULFILLABLE"
            );
        }
    );
}

// ==================================================
// 15. PROVIDER PAYMENT STATUS
// ==================================================

for (const status of [
    "created",
    "authorized",
    "failed",
    "refunded",
    null
]) {

    test(
        `Reject provider payment status ${status}`,
        async () => {

            const fixtures = createFixtures();

            fixtures.payment.provider_status =
                status;

            await assertRejected(
                fixtures,
                "PAYMENT_NOT_FULFILLABLE"
            );
        }
    );
}

// ==================================================
// 16. PAYMENT PROCESSING STATUS
// ==================================================

for (const status of [
    "completed",
    "review_required",
    "refund_pending",
    "refunded",
    null
]) {

    test(
        `Reject processing status ${status}`,
        async () => {

            const fixtures = createFixtures();

            fixtures.payment.processing_status =
                status;

            await assertRejected(
                fixtures,
                "PAYMENT_NOT_FULFILLABLE"
            );
        }
    );
}

// ==================================================
// 17. REFUND VALIDATION
// ==================================================

for (const refundedAmount of [
    "1",
    "100",
    "27400",
    "54799",
    "54800",
    1,
    null
]) {

    test(
        `Reject refunded amount ${refundedAmount}`,
        async () => {

            const fixtures = createFixtures();

            fixtures.payment.amount_refunded_paise =
                refundedAmount;

            await assertRejected(
                fixtures,
                "PAYMENT_NOT_FULFILLABLE"
            );
        }
    );
}

// ==================================================
// 18. RESERVATION EXPIRY
// ==================================================

test("Reject expired reservation", async () => {

    const fixtures = createFixtures();

    fixtures.reservationLive = false;

    await assertRejected(
        fixtures,
        "RESERVATION_EXPIRED"
    );
});

// ==================================================
// 19. VALID PAYMENT ELIGIBILITY
// ==================================================

for (const zeroRefund of ["0", 0]) {

    test(
        `Valid capture reaches inventory boundary (${typeof zeroRefund})`,
        async () => {

            const fixtures = createFixtures();

            fixtures.payment.amount_refunded_paise =
                zeroRefund;

            const mock = createMockPool(fixtures);

            await assert.rejects(
                () => fulfillOrder(
                    mock.pool,
                    CUSTOMER_ID,
                    REFERENCE
                ),
                {
                    message:
                        "TEST_INVENTORY_BOUNDARY"
                }
            );

            assertSafeRollback(mock);

            assert.ok(
                mock.queries.some(
                    entry =>
                        entry.sql.includes(
                            "from public.order_items"
                        )
                )
            );
        }
    );
}

// ==================================================
// END OF H.7.4(B)
// ==================================================