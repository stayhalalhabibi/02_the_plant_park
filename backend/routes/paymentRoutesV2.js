"use strict";

const {
    requireValidPaymentCustomer,
    requireValidPaymentCreationCustomer,
    createPaymentRateLimiters
} = require("../middleware/paymentRateLimiters");

// ======================================================
// THE PLANT PARK
// SECURE PAYMENT ROUTES V2
// ======================================================

// Candidate router.
//
// Not mounted in server.js yet.
//
// Payment creation is delegated to the central
// durable payment service.
//
// This router must never create provider orders
// or modify inventory directly.


// ======================================================
// 1. IMPORT DEPENDENCIES
// ======================================================

const express = require("express");

const authMiddleware =
    require("../middleware/authMiddleware");

const {
    PaymentError,
    validateCustomerId,
    validateOrderId,
    isValidRazorpayOrderId,
    validateVerifyPaymentRequest
} = require("../utils/paymentValidation");
const {
    PAYMENT_OUTCOMES,
    assertPaymentOutcomeConsistency
} = require("../utils/paymentOutcomes");

const {
    validateAttemptId
} = require("../utils/paymentAttempts");

const {

    isPlainObject

} = require("../utils/inputValidation");

const {

    isUncertainCommitError

} = require("../utils/orderLifecycle");

const {

    getPaymentService

} = require("../services/paymentService");


// ======================================================
// 2. PUBLIC PAYMENT ERRORS
// ======================================================

const PUBLIC_PAYMENT_ERRORS = new Map([

    [
        "INVALID_PAYMENT_REQUEST",
        [
            400,
            "Invalid payment request."
        ]
    ],

    [
        "INVALID_ORDER_ID",
        [
            400,
            "A valid order ID is required."
        ]
    ],

    [
        "INVALID_CUSTOMER_ID",
        [
            400,
            "Invalid customer identity."
        ]
    ],

    [
        "ORDER_NOT_FOUND",
        [
            404,
            "Order not found."
        ]
    ],

    [
        "PAYMENT_NOT_READY",
        [
            409,
            "Payment requires reconciliation."
        ]
    ]

]);


// ======================================================
// 3. VALIDATE PAYMENT CREATION REQUEST
// ======================================================

function validateCreatePaymentRequest(body) {

    if (
        !isPlainObject(body) ||
        Object.keys(body).length !== 1 ||
        !Object.hasOwn(body, "order_id")
    ) {

        throw new PaymentError(

            "INVALID_PAYMENT_REQUEST",

            "Only order_id is accepted.",

            400

        );

    }

    return Object.freeze({

        orderId: validateOrderId(
            body.order_id
        )

    });

}


// ======================================================
// 4. VALIDATE CENTRAL SERVICE RESPONSE
// ======================================================

function validateCreationResult(
    result,
    expectedOrderId
) {

    if (
        !isPlainObject(result) ||

        result.order_id !== expectedOrderId ||

        !isValidRazorpayOrderId(
            result.razorpay_order_id
        ) ||

        !Number.isSafeInteger(
            result.amount
        ) ||

        result.amount < 1 ||

        result.amount > 9999999999 ||

        result.currency !== "INR" ||

        typeof result.reused !== "boolean"
    ) {

        throw new PaymentError(

            "INVALID_PAYMENT_CREATION_RESULT",

            "Payment creation requires reconciliation.",

            503

        );

    }

    return result;

}


// ======================================================
// 5. FRONTEND-COMPATIBLE RESPONSE
// ======================================================

function serializeCreationResult(
    result,
    expectedOrderId
) {

    const payment = validateCreationResult(

        result,

        expectedOrderId

    );

    return Object.freeze({

        message: payment.reused

            ? "Existing Razorpay order retrieved"

            : "Razorpay order created successfully",

        reused: payment.reused,

        order: Object.freeze({

            id: payment.order_id,

            amount: payment.amount,

            currency: payment.currency,

            razorpay_order_id:
                payment.razorpay_order_id

        })

    });

}


// ======================================================
// 6. SAFE ERROR LOGGING
// ======================================================

function logPaymentError(logger, error) {

    const code =

        typeof error?.code === "string" &&

        /^[A-Z0-9_]{1,100}$/.test(
            error.code
        )

            ? error.code

            : "UNEXPECTED_PAYMENT_ERROR";

    try {

        logger.error(

            "[Payment Routes V2]",

            {
                operation: "create_payment",
                code
            }

        );

    } catch {

        // Logging failures must not change
        // the financial operation outcome.

    }

}


// ======================================================
// 7. UNCERTAIN PAYMENT RESPONSE
// ======================================================

function sendUncertainPaymentResponse(
    res,
    orderId,
    code
) {

    const body = {

        code,

        message:

            "Payment setup could not be confirmed. Check your existing order before attempting another payment.",

        recovery_required: true,

        safe_to_retry_automatically: false,

        recovery_action: "check_payment_status"

    };

    if (
        Number.isSafeInteger(orderId) &&
        orderId > 0
    ) {

        body.order_id = orderId;

    }

    return res.status(503).json(body);

}


// ======================================================
// 8. SAFE PAYMENT ERROR RESPONSE
// ======================================================

function sendPaymentCreationError(
    res,
    error,
    orderId,
    logger = console
) {

    res.set(
        "Cache-Control",
        "no-store"
    );

    // A failed COMMIT response does not prove
    // that the database transaction rolled back.

    if (isUncertainCommitError(error)) {

        logPaymentError(logger, error);

        return sendUncertainPaymentResponse(

            res,

            orderId,

            "DATABASE_COMMIT_UNCERTAIN"

        );

    }

    if (
        error instanceof PaymentError &&

        (
            error.code ===
                "PAYMENT_CREATION_UNCERTAIN" ||

            error.code ===
                "INVALID_PAYMENT_CREATION_RESULT"
        )
    ) {

        logPaymentError(logger, error);

        return sendUncertainPaymentResponse(

            res,

            orderId,

            "PAYMENT_CREATION_UNCERTAIN"

        );

    }

    // Expose only explicitly approved public errors.

    if (
        error instanceof PaymentError &&
        PUBLIC_PAYMENT_ERRORS.has(error.code)
    ) {

        const [status, message] =
            PUBLIC_PAYMENT_ERRORS.get(
                error.code
            );

        const body = {

            code: error.code,

            message

        };

        if (status === 409) {

            body.recovery_required = true;

            body.safe_to_retry_automatically =
                false;

            body.recovery_action =
                "check_payment_status";

        }

        return res.status(status).json(body);

    }

    // Other known client errors receive
    // generic public messages.

    if (
        error instanceof PaymentError &&
        [400, 403, 404, 409].includes(
            error.status
        )
    ) {

        const messages = {

            400: "Invalid payment request.",

            403: "Payment request is not permitted.",

            404: "Payment resource not found.",

            409: "Payment is not currently available. Check your existing order."

        };

        return res.status(error.status).json({

            code: "PAYMENT_REQUEST_REJECTED",

            message: messages[error.status],

            safe_to_retry_automatically: false,

            recovery_required:
                error.status === 409

        });

    }

    // Unknown failures are handled conservatively.
    // Never assume another provider order is safe.

    logPaymentError(logger, error);

    return sendUncertainPaymentResponse(

        res,

        orderId,

        "PAYMENT_SERVICE_UNAVAILABLE"

    );

}


// ======================================================
// 9. CREATE PAYMENT ROUTER
// ======================================================
// ======================================================
// VALIDATE PAYMENT VERIFICATION RESULT
// ======================================================

function validateVerificationResult(
    result,
    expectedOrderId
) {

    if (
        !isPlainObject(result) ||
        result.orderId !== expectedOrderId
    ) {

        throw new PaymentError(
            "INVALID_PAYMENT_VERIFICATION_RESULT",
            "Payment requires reconciliation.",
            500
        );
    }

    // Validate durable payment attempt identity.

    validateAttemptId(result.attemptId);

    // Validate unified financial outcome and flags.

    assertPaymentOutcomeConsistency(result);

    // Fulfilled outcomes must contain the
    // corresponding confirmed order.

    if (result.fulfilled) {

        if (
            !isPlainObject(result.order) ||
            Number(result.order.id) !== expectedOrderId ||
            result.order.payment_status !== "paid" ||
            result.order.inventory_deducted !== true ||
            result.order.status !== "confirmed"
        ) {

            throw new PaymentError(
                "INVALID_VERIFIED_ORDER",
                "Payment requires reconciliation.",
                500
            );
        }

    } else if (result.order !== null) {

        throw new PaymentError(
            "INCONSISTENT_VERIFICATION_ORDER",
            "Payment requires reconciliation.",
            500
        );
    }

    return result;
}
// ======================================================
// SERIALIZE PUBLIC PAYMENT VERIFICATION RESPONSE
// ======================================================

function serializeVerificationResult(
    result,
    expectedOrderId
) {

    const payment = validateVerificationResult(
        result,
        expectedOrderId
    );

    const messages = {

        [PAYMENT_OUTCOMES.FULFILLED]:
            "Payment verified and order confirmed.",

        [PAYMENT_OUTCOMES.ALREADY_FULFILLED]:
            "Payment and order were already confirmed.",

        [PAYMENT_OUTCOMES.PAYMENT_PENDING]:
            "Payment confirmation is pending. Please do not pay again.",

        [PAYMENT_OUTCOMES.REVIEW_REQUIRED]:
            "Payment requires review. Please do not pay again."

    };

    return Object.freeze({

        message: messages[payment.outcome],

        outcome: payment.outcome,

        order_id: payment.orderId,

        attempt_id: payment.attemptId,

        fulfilled: payment.fulfilled,

        replayed: payment.replayed,

        requires_review: payment.reviewRequired,

        recovery_required: !payment.fulfilled,

        safe_to_retry_automatically: false,

        recovery_action: payment.fulfilled
            ? null
            : "check_payment_status",

        order: payment.fulfilled

            ? Object.freeze({

                id: payment.orderId,

                status: payment.order.status,

                payment_status:
                    payment.order.payment_status,

                inventory_deducted:
                    payment.order.inventory_deducted

            })

            : null

    });
}
// ======================================================
// MAP PAYMENT VERIFICATION HTTP STATUS
// ======================================================

function getVerificationHttpStatus(outcome) {

    switch (outcome) {

        case PAYMENT_OUTCOMES.FULFILLED:

        case PAYMENT_OUTCOMES.ALREADY_FULFILLED:

            return 200;

        case PAYMENT_OUTCOMES.PAYMENT_PENDING:

            return 202;

        case PAYMENT_OUTCOMES.REVIEW_REQUIRED:

            return 409;

        default:

            throw new PaymentError(

                "INVALID_PAYMENT_VERIFICATION_OUTCOME",

                "Payment requires reconciliation.",

                503

            );

    }

}
// ======================================================
// SAFE PAYMENT VERIFICATION ERROR RESPONSE
// ======================================================

function sendPaymentVerificationError(
    res,
    error,
    orderId,
    logger = console,
    serviceInvoked = false
) {

    res.set("Cache-Control", "no-store");

    const commitUncertain =
        isUncertainCommitError(error);

    let status = 503;

    let code = commitUncertain

        ? "DATABASE_COMMIT_UNCERTAIN"

        : "PAYMENT_VERIFICATION_UNCERTAIN";

    let message =
        "Payment verification could not be confirmed. Check your existing order. Do not pay again.";

    // Only classify client errors before invoking
    // the financial service.

    if (
        !commitUncertain &&
        !serviceInvoked &&
        error instanceof PaymentError &&
        [400, 401, 403, 404, 409].includes(error.status)
    ) {

        status = error.status;

        code = "PAYMENT_VERIFICATION_REJECTED";

        message =
            "Payment verification request was rejected. Check your existing payment status.";

    }

    // Log only sanitized error metadata.

    try {

        const errorCode =

            typeof error?.code === "string" &&

            /^[A-Z0-9_]{1,100}$/.test(error.code)

                ? error.code

                : "UNEXPECTED_VERIFICATION_ERROR";

        logger.error(

            "[Payment Routes V2]",

            {

                operation: "verify_payment",

                code: errorCode

            }

        );

    } catch {

        // Logging must not affect financial recovery.

    }

    const body = {

        code,

        message,

        fulfilled: false,

        recovery_required: true,

        safe_to_retry_automatically: false,

        recovery_action: "check_payment_status"

    };

    if (
        Number.isSafeInteger(orderId) &&
        orderId > 0
    ) {

        body.order_id = orderId;

    }

    return res.status(status).json(body);

}
function createPaymentRoutesV2({

    serviceProvider = getPaymentService,

    authenticate = authMiddleware,

    logger = console,

    rateLimitOptions = {}

} = {}) {

    if (
        typeof serviceProvider !== "function" ||
        typeof authenticate !== "function"
    ) {

        throw new TypeError(

            "Invalid payment router dependencies."

        );

    }

    const router = express.Router();
    // ==================================================
// PAYMENT RATE LIMITERS
// ==================================================

const {

    creationLimiter,

    verificationLimiter

} = createPaymentRateLimiters(rateLimitOptions);
    
    // ==============================================
    // A. DISABLE RESPONSE CACHING
    // ==============================================

    router.use((req, res, next) => {

        res.set(

            "Cache-Control",

            "no-store"

        );

        return next();

    });


    // ==============================================
    // B. CUSTOMER AUTHENTICATION
    // ==============================================

    router.use(authenticate);


    // ==============================================
    // C. CREATE OR REUSE PAYMENT
    //
    // POST /api/payments/create-order
    // ==============================================

    router.post(

    "/create-order",

    requireValidPaymentCreationCustomer,

    creationLimiter,

    async (req, res) => {

            let orderId;

            try {

                // STEP 1:
                // Reject unsupported query parameters.

                if (
                    Object.keys(
                        req.query || {}
                    ).length !== 0
                ) {

                    throw new PaymentError(

                        "INVALID_PAYMENT_REQUEST",

                        "Query parameters are not accepted.",

                        400

                    );

                }

                // STEP 2:
                // Use authenticated customer identity.

                const customerId =
                    validateCustomerId(
                        req.user?.id
                    );

                // STEP 3:
                // Validate the HTTP request.

                const request =
                    validateCreatePaymentRequest(
                        req.body
                    );

                orderId = request.orderId;

                // STEP 4:
                // Obtain the central service lazily.

                const paymentService =
                    serviceProvider();

                if (
                    !paymentService ||
                    typeof paymentService.createPayment !==
                        "function"
                ) {

                    throw new PaymentError(

                        "INVALID_PAYMENT_SERVICE",

                        "Payment service is unavailable.",

                        503

                    );

                }

                // STEP 5:
                // Delegate all financial operations.

                const result =
                    await paymentService.createPayment(

                        customerId,

                        orderId

                    );

                // STEP 6:
                // Validate and serialize the response.

                const response =
                    serializeCreationResult(

                        result,

                        orderId

                    );

                // STEP 7:
                // Preserve existing HTTP semantics.

                return res.status(

                    response.reused ? 200 : 201

                ).json(response);

            } catch (error) {

                return sendPaymentCreationError(

                    res,

                    error,

                    orderId,

                    logger

                );

            }

        }

    );


        // ==============================================
    // D. VERIFY AND FULFILL PAYMENT
    //
    // POST /api/payments/verify-payment
    // ==============================================

    router.post(

    "/verify-payment",

    requireValidPaymentCustomer,

    verificationLimiter,

    async (req, res) => {

            let orderId;

            let serviceInvoked = false;

            try {

                // STEP 1:
                // Reject unsupported query parameters.

                if (
                    Object.keys(
                        req.query || {}
                    ).length !== 0
                ) {

                    throw new PaymentError(

                        "INVALID_PAYMENT_REQUEST",

                        "Query parameters are not accepted.",

                        400

                    );

                }

                // STEP 2:
                // Validate authenticated customer.

                const customerId =
                    validateCustomerId(
                        req.user?.id
                    );

                // STEP 3:
                // Validate payment verification request.

                const request =
                    validateVerifyPaymentRequest(
                        req.body
                    );

                orderId = request.order_id;

                // STEP 4:
                // Obtain central payment service.

                const paymentService =
                    serviceProvider();

                if (
                    !paymentService ||
                    typeof paymentService.verifyAndFulfillPayment !==
                        "function"
                ) {

                    throw new PaymentError(

                        "INVALID_PAYMENT_SERVICE",

                        "Payment service is unavailable.",

                        503

                    );

                }

                // STEP 5:
                // Delegate verification and fulfillment.

                serviceInvoked = true;

                const result =
                    await paymentService.verifyAndFulfillPayment(

                        customerId,

                        request

                    );

                // STEP 6:
                // Validate and serialize financial outcome.

                const response =
                    serializeVerificationResult(

                        result,

                        orderId

                    );

                // STEP 7:
                // Resolve appropriate HTTP status.

                const status =
                    getVerificationHttpStatus(
                        response.outcome
                    );

                return res.status(status).json(
                    response
                );

            } catch (error) {

                return sendPaymentVerificationError(

                    res,

                    error,

                    orderId,

                    logger,

                    serviceInvoked

                );

            }

        }

    );

    return router;

}


// ======================================================
// 10. DEFAULT CANDIDATE ROUTER
// ======================================================

const router = createPaymentRoutesV2();


// ======================================================
// 11. PUBLIC EXPORTS
// ======================================================

module.exports = router;

module.exports.createPaymentRoutesV2 =
    createPaymentRoutesV2;

module.exports.validateCreatePaymentRequest =
    validateCreatePaymentRequest;

module.exports.validateCreationResult =
    validateCreationResult;

module.exports.serializeCreationResult =
    serializeCreationResult;

module.exports.sendPaymentCreationError =
    sendPaymentCreationError;

module.exports.validateVerificationResult =
    validateVerificationResult;

module.exports.serializeVerificationResult =
    serializeVerificationResult;

module.exports.getVerificationHttpStatus =
    getVerificationHttpStatus;

module.exports.sendPaymentVerificationError =
    sendPaymentVerificationError;