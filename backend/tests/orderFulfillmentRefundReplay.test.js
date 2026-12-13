"use strict";

// ==================================================
// THE PLANT PARK
// H.7.4(E): Refund Replay Security
// Mock database only
// ==================================================

const test = require("node:test");
const assert = require("node:assert/strict");

const {
    fulfillOrder
} = require("../utils/orderFulfillment");

const {
    createMockPool
} = require("./fixtures/fulfillmentMock");

const CUSTOMER_ID = 1;

const REFERENCE = Object.freeze({
    orderId: 10,
    attemptId: "20",
    transactionId: "30",
    providerPaymentId: "pay_TestPayment123"
});

// ==================================================
// 1. HELPERS
// ==================================================

async function execute(mock) {

    return fulfillOrder(
        mock.pool,
        CUSTOMER_ID,
        REFERENCE
    );
}

async function completedFixtures() {

    const mock = createMockPool();

    const response = await execute(mock);

    assert.equal(response.fulfilled, true);
    assert.equal(response.replayed, false);

    const state = mock.snapshot();

    assert.equal(state.markers.length, 1);
    assert.equal(state.plants[0].stock, 7);
    assert.equal(state.plants[0].reserved_stock, 0);

    return state;
}

function assertNoWrites(mock) {

    const writes = mock.queries.filter(
        entry =>
            /^(insert|update|delete|truncate)\b/
                .test(entry.sql)
    );

    assert.equal(
        writes.length,
        0,
        "Refund replay must not modify records"
    );
}

async function assertRefundRejected(fixtures) {

    const mock = createMockPool(fixtures);

    const before = mock.snapshot();

    await assert.rejects(
        () => execute(mock),
        {
            code:
                "FULFILLMENT_REFUND_REVIEW_REQUIRED"
        }
    );

    assert.deepEqual(
        mock.snapshot(),
        before,
        "Historical fulfillment must remain unchanged"
    );

    assertNoWrites(mock);

    assert.equal(
        mock.operations.filter(
            name => name === "rollback"
        ).length,
        1
    );

    assert.equal(
        mock.operations.includes("commit"),
        false
    );

    assert.equal(mock.getConnections(), 1);
    assert.equal(mock.getReleases(), 1);
}

// ==================================================
// 2. VALID UNREFUNDED REPLAY
// ==================================================

for (const amount of ["0", 0]) {

    test(
        `Allow captured unrefunded replay (${typeof amount})`,
        async () => {

            const fixtures =
                await completedFixtures();

            fixtures.payment.amount_refunded_paise =
                amount;

            const mock = createMockPool(fixtures);

            const before = mock.snapshot();

            const response = await execute(mock);

            assert.equal(response.fulfilled, true);
            assert.equal(response.replayed, true);

            assert.deepEqual(
                mock.snapshot(),
                before
            );

            assertNoWrites(mock);
        }
    );
}

// ==================================================
// 3. PARTIAL AND FULL REFUNDS
// ==================================================

for (const amount of [
    "1",
    "100",
    "27400",
    "54799",
    "54800",
    1,
    100,
    27400,
    54799,
    54800
]) {

    test(
        `Reject refunded replay: ${amount} paise (${typeof amount})`,
        async () => {

            const fixtures =
                await completedFixtures();

            fixtures.payment.amount_refunded_paise =
                amount;

            // Simulate stale processing status.
            fixtures.payment.processing_status =
                "completed";

            await assertRefundRejected(fixtures);
        }
    );
}

// ==================================================
// 4. INVALID PROVIDER PAYMENT STATES
// ==================================================

for (const status of [
    "created",
    "authorized",
    "failed",
    "refunded",
    null,
    undefined
]) {

    test(
        `Reject replay with provider status ${status}`,
        async () => {

            const fixtures =
                await completedFixtures();

            fixtures.payment.provider_status =
                status;

            await assertRefundRejected(fixtures);
        }
    );
}

// ==================================================
// 5. INVALID REFUND AMOUNTS
// ==================================================

for (const amount of [
    null,
    undefined,
    "",
    " ",
    "-1",
    -1,
    "0.00",
    "00",
    NaN,
    Infinity,
    false,
    true,
    {},
    []
]) {

    test(
        `Reject invalid refund evidence: ${String(amount)} (${typeof amount})`,
        async () => {

            const fixtures =
                await completedFixtures();

            fixtures.payment.amount_refunded_paise =
                amount;

            await assertRefundRejected(fixtures);
        }
    );
}

// ==================================================
// 6. HISTORICAL LEDGER PROTECTION
// ==================================================

test("Refund replay preserves historical fulfillment marker", async () => {

    const fixtures = await completedFixtures();

    fixtures.payment.provider_status = "refunded";

    fixtures.payment.amount_refunded_paise =
        "54800";

    const mock = createMockPool(fixtures);

    const originalMarker =
        structuredClone(fixtures.markers[0]);

    await assert.rejects(
        () => execute(mock),
        {
            code:
                "FULFILLMENT_REFUND_REVIEW_REQUIRED"
        }
    );

    assert.deepEqual(
        mock.snapshot().markers[0],
        originalMarker
    );

    assert.equal(
        mock.snapshot().markers.length,
        1
    );

    assertNoWrites(mock);
});

test("Refund replay does not automatically restore inventory", async () => {

    const fixtures = await completedFixtures();

    fixtures.payment.amount_refunded_paise =
        "54800";

    const mock = createMockPool(fixtures);

    const originalInventory =
        structuredClone(fixtures.plants);

    await assert.rejects(
        () => execute(mock),
        {
            code:
                "FULFILLMENT_REFUND_REVIEW_REQUIRED"
        }
    );

    assert.deepEqual(
        mock.snapshot().plants,
        originalInventory
    );

    assertNoWrites(mock);
});

test("Refund replay preserves shopping cart", async () => {

    const fixtures = await completedFixtures();

    fixtures.payment.amount_refunded_paise =
        "100";

    const mock = createMockPool(fixtures);

    const originalCart =
        structuredClone(fixtures.cart);

    await assert.rejects(
        () => execute(mock),
        {
            code:
                "FULFILLMENT_REFUND_REVIEW_REQUIRED"
        }
    );

    assert.deepEqual(
        mock.snapshot().cart,
        originalCart
    );

    assertNoWrites(mock);
});

// ==================================================
// END OF H.7.4(E)
// ==================================================