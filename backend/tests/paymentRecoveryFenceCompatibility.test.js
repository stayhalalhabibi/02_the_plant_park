"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
    assertRecoveryFenceIdentity
} = require("../utils/paymentRecoveryFence");

function createContext() {

    return {
        fence: {
            attemptId: "101",
            claimToken:
                "12345678-1234-4234-8234-123456789abc"
        },

        expected: {
            customerId: 1,
            orderId: 10,
            attemptId: "101",
            providerOrderId: "order_Test123",
            providerPaymentId: "pay_Test123"
        },

        order: {
            id: 10,
            user_id: 1,
            status: "pending",
            payment_status: "pending",
            inventory_deducted: false,
            reservation_status: "active",
            razorpay_order_id: "order_Test123"
        },

        attempt: {
            id: "101",
            order_id: 10,
            state: "awaiting_payment",
            razorpay_order_id: "order_Test123"
        },

        payment: {
            id: "pay_Test123",
            order_id: "order_Test123"
        }
    };
}

function assertRejected(context, code) {

    assert.throws(
        () => assertRecoveryFenceIdentity(context),
        error => error.code === code
    );
}

test("RF01: accepts matching provider identities", () => {

    const context = createContext();

    assert.equal(
        assertRecoveryFenceIdentity(context),
        true
    );
});

test("RF02: accepts valid pending order with null provider ID", () => {

    const context = createContext();

    context.order.razorpay_order_id = null;

    assert.equal(
        assertRecoveryFenceIdentity(context),
        true
    );
});

test("RF03: rejects conflicting order provider ID", () => {

    const context = createContext();

    context.order.razorpay_order_id = "order_Other123";

    assertRejected(
        context,
        "PAYMENT_IDENTITY_MISMATCH"
    );
});

test("RF04: rejects conflicting attempt provider ID", () => {

    const context = createContext();

    context.attempt.razorpay_order_id = "order_Other123";

    assertRejected(
        context,
        "PAYMENT_IDENTITY_MISMATCH"
    );
});

test("RF05: null order provider ID cannot bypass attempt binding", () => {

    const context = createContext();

    context.order.razorpay_order_id = null;
    context.attempt.razorpay_order_id = "order_Other123";

    assertRejected(
        context,
        "PAYMENT_IDENTITY_MISMATCH"
    );
});

test("RF06: rejects missing order provider ID field", () => {

    const context = createContext();

    delete context.order.razorpay_order_id;

    assertRejected(
        context,
        "PAYMENT_IDENTITY_MISMATCH"
    );
});

test("RF07: rejects wrong customer", () => {

    const context = createContext();

    context.order.user_id = 2;

    assertRejected(
        context,
        "RECOVERY_ORDER_IDENTITY_MISMATCH"
    );
});

test("RF08: rejects wrong provider payment ID", () => {

    const context = createContext();

    context.payment.id = "pay_Other123";

    assertRejected(
        context,
        "PAYMENT_IDENTITY_MISMATCH"
    );
});

test("RF09: rejects wrong provider payment order binding", () => {

    const context = createContext();

    context.payment.order_id = "order_Other123";

    assertRejected(
        context,
        "PAYMENT_IDENTITY_MISMATCH"
    );
});

test("RF10: accepts matching persisted payment transaction", () => {

    const context = createContext();

    context.payment = {
        id: "201",
        payment_attempt_id: "101",
        razorpay_payment_id: "pay_Test123"
    };

    assert.equal(
        assertRecoveryFenceIdentity(context),
        true
    );
});

test("RF11: rejects persisted payment from another attempt", () => {

    const context = createContext();

    context.payment = {
        id: "201",
        payment_attempt_id: "102",
        razorpay_payment_id: "pay_Test123"
    };

    assertRejected(
        context,
        "RECOVERY_ATTEMPT_ID_MISMATCH"
    );
});

test("RF12: rejects null provider ID on fulfilled order", () => {

    const context = createContext();

    context.order.status = "confirmed";
    context.order.payment_status = "paid";
    context.order.inventory_deducted = true;
    context.order.reservation_status = "consumed";
    context.order.razorpay_order_id = null;

    assertRejected(
        context,
        "PAYMENT_IDENTITY_MISMATCH"
    );
});
test("RF13: accepts captured attempt before fulfillment", () => {

    const context = createContext();

    context.order.razorpay_order_id = null;
    context.attempt.state = "captured";

    assert.equal(
        assertRecoveryFenceIdentity(context),
        true
    );
});

test("RF14: accepts matching identity with released reservation", () => {

    const context = createContext();

    context.order.razorpay_order_id = null;
    context.order.reservation_status = "released";

    assert.equal(
        assertRecoveryFenceIdentity(context),
        true
    );
});

test("RF15: rejects null provider ID after inventory deduction", () => {

    const context = createContext();

    context.order.razorpay_order_id = null;
    context.order.inventory_deducted = true;

    assertRejected(
        context,
        "PAYMENT_IDENTITY_MISMATCH"
    );
});

test("RF16: rejects null provider ID on paid order", () => {

    const context = createContext();

    context.order.razorpay_order_id = null;
    context.order.payment_status = "paid";

    assertRejected(
        context,
        "PAYMENT_IDENTITY_MISMATCH"
    );
});

test("RF17: rejects null provider ID with closed attempt", () => {

    const context = createContext();

    context.order.razorpay_order_id = null;
    context.attempt.state = "closed";

    assertRejected(
        context,
        "PAYMENT_IDENTITY_MISMATCH"
    );
});

test("RF18: rejects null provider ID with missing lifecycle state", () => {

    const context = createContext();

    context.order.razorpay_order_id = null;

    delete context.order.reservation_status;

    assertRejected(
        context,
        "PAYMENT_IDENTITY_MISMATCH"
    );
});

test("RF19: accepts persisted captured payment before fulfillment", () => {

    const context = createContext();

    context.order.razorpay_order_id = null;
    context.attempt.state = "captured";

    context.payment = {
        id: "201",
        payment_attempt_id: "101",
        razorpay_payment_id: "pay_Test123"
    };

    assert.equal(
        assertRecoveryFenceIdentity(context),
        true
    );
});

test("RF20: null provider ID cannot bypass payment identity", () => {

    const context = createContext();

    context.order.razorpay_order_id = null;
    context.payment.id = "pay_Other123";

    assertRejected(
        context,
        "PAYMENT_IDENTITY_MISMATCH"
    );
});
test("RF21: accepts captured evidence identity with released reservation", () => {

    const context = createContext();

    context.order.razorpay_order_id = null;
    context.order.reservation_status = "released";
    context.attempt.state = "captured";

    context.payment = {
        id: "201",
        payment_attempt_id: "101",
        razorpay_payment_id: "pay_Test123"
    };

    assert.equal(
        assertRecoveryFenceIdentity(context),
        true
    );
});

test("RF22: permits evidence identity for review-required attempt", () => {

    const context = createContext();

    context.order.razorpay_order_id = null;
    context.attempt.state = "review_required";

    assert.equal(
        assertRecoveryFenceIdentity(context),
        true
    );
});

test("RF23: released reservation cannot bypass provider identity", () => {

    const context = createContext();

    context.order.razorpay_order_id = null;
    context.order.reservation_status = "released";
    context.attempt.razorpay_order_id = "order_Other123";

    assertRejected(
        context,
        "PAYMENT_IDENTITY_MISMATCH"
    );
});

test("RF24: review-required attempt cannot bypass payment identity", () => {

    const context = createContext();

    context.order.razorpay_order_id = null;
    context.attempt.state = "review_required";
    context.payment.id = "pay_Other123";

    assertRejected(
        context,
        "PAYMENT_IDENTITY_MISMATCH"
    );
});
test("RF25: accepts review-required attempt with released reservation", () => {

    const context = createContext();

    context.order.razorpay_order_id = null;
    context.order.reservation_status = "released";
    context.attempt.state = "review_required";

    assert.equal(
        assertRecoveryFenceIdentity(context),
        true
    );
});

test("RF26: released reservation cannot bypass customer ownership", () => {

    const context = createContext();

    context.order.razorpay_order_id = null;
    context.order.reservation_status = "released";
    context.order.user_id = 2;

    assertRejected(
        context,
        "RECOVERY_ORDER_IDENTITY_MISMATCH"
    );
});