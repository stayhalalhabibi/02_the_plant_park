"use strict";

const {
    isValidIntId,
    isPlainObject
} = require("./inputValidation");

const MAX_AMOUNT_PAISE = 9999999999;
const PAYMENT_CURRENCY = "INR";
const MAX_PROVIDER_ID_LENGTH = 100;

const PROVIDER_PAYMENT_STATUSES = Object.freeze([
    "created",
    "authorized",
    "captured",
    "refunded",
    "failed"
]);

class PaymentError extends Error {
    constructor(code, message, status = 400) {
        super(message);
        this.name = "PaymentError";
        this.code = code;
        this.status = status;
    }
}

// ================================================
// 1. INTERNAL IDENTIFIER VALIDATION
// ================================================

function validateOrderId(value) {
    if (!isValidIntId(value)) {
        throw new PaymentError(
            "INVALID_ORDER_ID",
            "Invalid order ID."
        );
    }

    return Number(value);
}

function validateCustomerId(value) {
    if (!isValidIntId(value)) {
        throw new PaymentError(
            "INVALID_CUSTOMER_ID",
            "Invalid customer identity.",
            401
        );
    }

    return Number(value);
}

// ================================================
// 2. PROVIDER IDENTIFIER VALIDATION
// ================================================

function isValidRazorpayOrderId(value) {
    return (
        typeof value === "string" &&
        value.length <= MAX_PROVIDER_ID_LENGTH &&
        /^order_[A-Za-z0-9]+$/.test(value) &&
        !/[\r\n]/.test(value)
    );
}

function isValidRazorpayPaymentId(value) {
    return (
        typeof value === "string" &&
        value.length <= MAX_PROVIDER_ID_LENGTH &&
        /^pay_[A-Za-z0-9]+$/.test(value) &&
        !/[\r\n]/.test(value)
    );
}

function isValidPaymentSignature(value) {
    return (
        typeof value === "string" &&
        value.length === 64 &&
        /^[a-fA-F0-9]{64}$/.test(value)
    );
}

function isValidReceipt(value) {
    return (
        typeof value === "string" &&
        value.length >= 1 &&
        value.length <= 40 &&
        /^[A-Za-z0-9_-]+$/.test(value) &&
        !/[\r\n]/.test(value)
    );
}

// ================================================
// 3. EXACT MONETARY VALIDATION
// ================================================

function isValidAmountPaise(value) {
    return (
        typeof value === "number" &&
        Number.isSafeInteger(value) &&
        value >= 1 &&
        value <= MAX_AMOUNT_PAISE
    );
}

function normalizeStoredAmountPaise(value) {
    if (typeof value === "string") {
        if (!/^[1-9][0-9]{0,9}$/.test(value) ||
            /[\r\n]/.test(value)) {
            throw new PaymentError(
                "INVALID_STORED_AMOUNT",
                "Invalid stored payment amount.",
                500
            );
        }

        value = Number(value);
    }

    if (!isValidAmountPaise(value)) {
        throw new PaymentError(
            "INVALID_STORED_AMOUNT",
            "Invalid stored payment amount.",
            500
        );
    }

    return value;
}

function rupeesToPaise(value) {
    // PostgreSQL NUMERIC values should arrive as strings.
    // Reject floating-point inputs rather than round them.

    if (
        typeof value !== "string" ||
        !/^[0-9]{1,8}(\.[0-9]{1,2})?$/.test(value) ||
        /[\r\n]/.test(value)
    ) {
        throw new PaymentError(
            "INVALID_ORDER_AMOUNT",
            "Invalid order amount.",
            500
        );
    }

    const [whole, fraction = ""] = value.split(".");

    const paise =
        BigInt(whole) * 100n +
        BigInt(fraction.padEnd(2, "0"));

    if (
        paise < 1n ||
        paise > BigInt(MAX_AMOUNT_PAISE)
    ) {
        throw new PaymentError(
            "INVALID_ORDER_AMOUNT",
            "Order amount outside permitted range.",
            500
        );
    }

    return Number(paise);
}

function isValidCurrency(value) {
    return value === PAYMENT_CURRENCY;
}

// ================================================
// 4. STRICT REQUEST VALIDATION
// ================================================

function validateBodyFields(body, allowedFields) {
    if (!isPlainObject(body)) {
        throw new PaymentError(
            "INVALID_PAYMENT_BODY",
            "Invalid payment request."
        );
    }

    const keys = Reflect.ownKeys(body);

    if (
        keys.length !== allowedFields.length ||
        keys.some(key => !allowedFields.includes(key)) ||
        allowedFields.some(
            key => !Object.hasOwn(body, key)
        )
    ) {
        throw new PaymentError(
            "INVALID_PAYMENT_FIELDS",
            "Missing or unexpected payment fields."
        );
    }
}

function validateCreatePaymentRequest(body) {
    validateBodyFields(body, ["order_id"]);

    return {
        order_id: validateOrderId(body.order_id)
    };
}

function validateVerifyPaymentRequest(body) {
    validateBodyFields(body, [
        "order_id",
        "razorpay_order_id",
        "razorpay_payment_id",
        "razorpay_signature"
    ]);

    const orderId = validateOrderId(body.order_id);

    if (!isValidRazorpayOrderId(body.razorpay_order_id)) {
        throw new PaymentError(
            "INVALID_PROVIDER_ORDER_ID",
            "Invalid payment order identifier."
        );
    }

    if (!isValidRazorpayPaymentId(body.razorpay_payment_id)) {
        throw new PaymentError(
            "INVALID_PROVIDER_PAYMENT_ID",
            "Invalid payment identifier."
        );
    }

    if (!isValidPaymentSignature(body.razorpay_signature)) {
        throw new PaymentError(
            "INVALID_PAYMENT_SIGNATURE",
            "Invalid payment signature format."
        );
    }

    return {
        order_id: orderId,
        razorpay_order_id: body.razorpay_order_id,
        razorpay_payment_id: body.razorpay_payment_id,
        razorpay_signature:
            body.razorpay_signature.toLowerCase()
    };
}

// ================================================
// 5. PROVIDER ORDER RESPONSE VALIDATION
// ================================================

function validateProviderOrder(response, expected) {
    if (
        !isPlainObject(expected) ||
        !isValidAmountPaise(expected.amount) ||
        !isValidReceipt(expected.receipt)
    ) {
        throw new PaymentError(
            "INVALID_EXPECTED_ORDER",
            "Invalid internal payment configuration.",
            500
        );
    }

    if (
        !isPlainObject(response) ||
        !isValidRazorpayOrderId(response.id) ||
        response.entity !== "order" ||
        !isValidAmountPaise(response.amount) ||
        !isValidCurrency(response.currency) ||
        !isValidReceipt(response.receipt) ||
        !["created", "attempted", "paid"]
            .includes(response.status)
    ) {
        throw new PaymentError(
            "INVALID_PROVIDER_ORDER",
            "Invalid payment provider response.",
            502
        );
    }

    if (
        response.amount !== expected.amount ||
        response.receipt !== expected.receipt
    ) {
        throw new PaymentError(
            "PROVIDER_ORDER_MISMATCH",
            "Payment order requires reconciliation.",
            502
        );
    }

    return {
        id: response.id,
        amount: response.amount,
        currency: response.currency,
        receipt: response.receipt,
        status: response.status
    };
}

// ================================================
// 6. PROVIDER PAYMENT OBSERVATION
// ================================================

function validateProviderPayment(response) {
    if (
        !isPlainObject(response) ||
        response.entity !== "payment" ||
        !isValidRazorpayPaymentId(response.id) ||
        !isValidRazorpayOrderId(response.order_id) ||
        !isValidAmountPaise(response.amount) ||
        typeof response.currency !== "string" ||
        response.currency.length !== 3 ||
        !/^[A-Z]{3}$/.test(response.currency) ||
        !PROVIDER_PAYMENT_STATUSES.includes(response.status) ||
        typeof response.captured !== "boolean" ||
        !Number.isSafeInteger(response.amount_refunded) ||
        response.amount_refunded < 0 ||
        response.amount_refunded > response.amount
    ) {
        throw new PaymentError(
            "INVALID_PROVIDER_PAYMENT",
            "Invalid payment provider response.",
            502
        );
    }

    return {
        id: response.id,
        order_id: response.order_id,
        amount: response.amount,
        currency: response.currency,
        status: response.status,
        captured: response.captured,
        amount_refunded: response.amount_refunded
    };
}

// ================================================
// 7. CAPTURE ELIGIBILITY VALIDATION
// ================================================

function validateCapturedPayment(response, expected) {
    if (
        !isPlainObject(expected) ||
        !isValidRazorpayPaymentId(expected.paymentId) ||
        !isValidRazorpayOrderId(expected.orderId) ||
        !isValidAmountPaise(expected.amount)
    ) {
        throw new PaymentError(
            "INVALID_EXPECTED_PAYMENT",
            "Invalid internal payment configuration.",
            500
        );
    }

    const payment = validateProviderPayment(response);

    if (
        payment.id !== expected.paymentId ||
        payment.order_id !== expected.orderId
    ) {
        throw new PaymentError(
            "PAYMENT_IDENTITY_MISMATCH",
            "Payment identity requires reconciliation.",
            409
        );
    }

    if (
        payment.amount !== expected.amount ||
        !isValidCurrency(payment.currency)
    ) {
        throw new PaymentError(
            "PAYMENT_AMOUNT_MISMATCH",
            "Payment amount requires reconciliation.",
            409
        );
    }

    if (
        payment.status !== "captured" ||
        payment.captured !== true
    ) {
        throw new PaymentError(
            "PAYMENT_NOT_CAPTURED",
            "Payment capture is not confirmed.",
            409
        );
    }

    if (payment.amount_refunded !== 0) {
        throw new PaymentError(
            "PAYMENT_REFUND_DETECTED",
            "Payment requires refund reconciliation.",
            409
        );
    }

    return payment;
}

// ================================================
// 8. PUBLIC EXPORTS
// ================================================

module.exports = {
    PaymentError,
    MAX_AMOUNT_PAISE,
    PAYMENT_CURRENCY,
    PROVIDER_PAYMENT_STATUSES,

    validateOrderId,
    validateCustomerId,

    isValidRazorpayOrderId,
    isValidRazorpayPaymentId,
    isValidPaymentSignature,
    isValidReceipt,

    isValidAmountPaise,
    normalizeStoredAmountPaise,
    rupeesToPaise,
    isValidCurrency,

    validateCreatePaymentRequest,
    validateVerifyPaymentRequest,

    validateProviderOrder,
    validateProviderPayment,
    validateCapturedPayment
};
