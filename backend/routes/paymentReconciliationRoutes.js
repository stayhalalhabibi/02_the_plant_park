
"use strict";

// ======================================================
// THE PLANT PARK
// CUSTOMER PAYMENT RECONCILIATION ROUTES
// ======================================================

const express = require("express");

const {
    rateLimit
} = require("express-rate-limit");

const authMiddleware =
    require("../middleware/authMiddleware");

const {
    PaymentError,
    validateCustomerId,
    validateOrderId
} = require("../utils/paymentValidation");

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
    getCustomerPaymentRecoveryService
} = require("../services/customerPaymentRecoveryService");


// ======================================================
// 1. VALIDATE PUBLIC REQUEST
// ======================================================

function validateReconciliationRequest(body) {

    if (
        !isPlainObject(body) ||

        Object.keys(body).length !== 2 ||

        !Object.hasOwn(body, "order_id") ||

        !Object.hasOwn(body, "attempt_id")
    ) {

        throw new PaymentError(

            "INVALID_RECONCILIATION_REQUEST",

            "Valid order and payment attempt IDs are required.",

            400

        );

    }

    return Object.freeze({

        orderId:
            validateOrderId(body.order_id),

        attemptId:
            String(validateAttemptId(body.attempt_id))

    });

}


function validateStatusOrderId(value) {

    if (
        typeof value !== "string" ||
        !/^[1-9][0-9]{0,9}$/.test(value)
    ) {

        throw new PaymentError(

            "INVALID_ORDER_ID",

            "A valid order ID is required.",

            400

        );

    }

    return validateOrderId(Number(value));

}


function assertNoQueryParameters(req) {

    if (Object.keys(req.query || {}).length !== 0) {

        throw new PaymentError(

            "INVALID_RECOVERY_REQUEST",

            "Query parameters are not accepted.",

            400

        );

    }

}


// ======================================================
// 2. CUSTOMER RATE LIMITING
// ======================================================

function createCustomerLimiter(limit) {

    return rateLimit({

        windowMs: 60 * 1000,

        limit,

        standardHeaders: "draft-8",

        legacyHeaders: false,

        keyGenerator: req =>

            `customer:${req.user.id}`,

        handler: (req, res) => {

            return res.status(429).json({

                code: "RECOVERY_RATE_LIMIT",

                message:

                    "Too many payment recovery requests. Please try again later.",

                safe_to_retry_automatically: false

            });

        }

    });

}


// ======================================================
// 3. SAFE ERROR RESPONSE
// ======================================================

function sendRecoveryError(
    res,
    error,
    logger = console
) {

    if (
        !isUncertainCommitError(error) &&

        error instanceof PaymentError &&

        [400, 401, 403, 404, 409, 429]
            .includes(error.status)
    ) {

        const messages = {

            400: "Invalid payment recovery request.",

            401: "Authentication is required.",

            403: "Payment recovery is not permitted.",

            404: "Payment resource not found.",

            409: "Payment requires review.",

            429: "Too many recovery requests."

        };

        return res.status(error.status).json({

            code: "RECOVERY_REQUEST_REJECTED",

            message: messages[error.status],

            safe_to_retry_automatically: false

        });

    }

    const code = isUncertainCommitError(error)

        ? "DATABASE_COMMIT_UNCERTAIN"

        : "RECOVERY_UNAVAILABLE";

    try {

        logger.error(

            "[Customer Payment Recovery]",

            { code }

        );

    } catch {

        // Logging must not change the response.

    }

    return res.status(503).json({

        code,

        message:

            "Payment recovery could not be confirmed. Check the existing order before attempting another payment.",

        recovery_required: true,

        safe_to_retry_automatically: false

    });

}


// ======================================================
// 4. RECONCILIATION HTTP STATUS
// ======================================================

function getReconciliationHttpStatus(result) {

    if (!result || !result.status) {

        throw new PaymentError(

            "INVALID_RECOVERY_RESULT",

            "Payment recovery is unavailable.",

            503

        );

    }

    if (
        result.requires_review === true ||

        result.status.requires_review === true ||

        ["ambiguous", "conflict"]
            .includes(result.outcome)
    ) {

        return 409;

    }

    if (
        ["not_found", "search_incomplete"]
            .includes(result.outcome)
    ) {

        return 202;

    }

    if (
        ["linked", "already_processed", "status_only"]
            .includes(result.outcome)
    ) {

        return result.status.fulfilled

            ? 200

            : 202;

    }

    throw new PaymentError(

        "INVALID_RECOVERY_OUTCOME",

        "Payment recovery is unavailable.",

        503

    );

}


// ======================================================
// 5. CREATE CUSTOMER RECOVERY ROUTER
// ======================================================

function createPaymentReconciliationRoutes({

    serviceProvider =
        getCustomerPaymentRecoveryService,

    authenticate = authMiddleware,

    logger = console

} = {}) {

    if (
        typeof serviceProvider !== "function" ||

        typeof authenticate !== "function"
    ) {

        throw new TypeError(

            "Invalid recovery router dependencies."

        );

    }

    const router = express.Router();

    const statusLimiter =
        createCustomerLimiter(60);

    const reconciliationLimiter =
        createCustomerLimiter(5);


    // ==================================================
    // A. COMMON RESPONSE PROTECTION
    // ==================================================

    router.use((req, res, next) => {

        res.set("Cache-Control", "no-store");

        return next();

    });

    router.use(authenticate);


    // ==================================================
    // B. VALIDATE AUTHENTICATED CUSTOMER
    // ==================================================

    router.use((req, res, next) => {

        try {

            validateCustomerId(req.user?.id);

            return next();

        } catch (error) {

            return res.status(401).json({

                code: "INVALID_CUSTOMER_IDENTITY",

                message: "Authentication is required."

            });

        }

    });


    // ==================================================
    // C. DISCOVER PAYMENT STATUS
    //
    // GET /api/payments/reconciliation/:orderId
    // ==================================================

    router.get(

        "/:orderId",

        statusLimiter,

        async (req, res) => {

            try {

                assertNoQueryParameters(req);

                const customerId =
                    validateCustomerId(req.user.id);

                const orderId =
                    validateStatusOrderId(
                        req.params.orderId
                    );

                const service = serviceProvider();

                const result = await service.getStatus(

                    customerId,

                    orderId

                );

                return res.status(200).json(result);

            } catch (error) {

                return sendRecoveryError(

                    res,

                    error,

                    logger

                );

            }

        }

    );


    // ==================================================
    // D. RECONCILE EXISTING PAYMENT ATTEMPT
    //
    // POST /api/payments/reconciliation
    // ==================================================

    router.post(

        "/",

        reconciliationLimiter,

        async (req, res) => {

            try {

                assertNoQueryParameters(req);

                const customerId =
                    validateCustomerId(req.user.id);

                const request =
                    validateReconciliationRequest(
                        req.body
                    );

                const service = serviceProvider();

                const result = await service.reconcile(

                    customerId,

                    request.orderId,

                    request.attemptId

                );

                const status =
                    getReconciliationHttpStatus(result);

                return res.status(status).json({

                    outcome: result.outcome,

                    order_id: result.status.order_id,

                    attempt_id: result.status.attempt_id,

                    state: status === 409

                        ? "review_required"

                        : result.status.state,

                    fulfilled:

                        status !== 409 &&

                        result.status.fulfilled === true,

                    requires_review: status === 409,

                    recovery_required:

                        status === 409 ||

                        result.status.fulfilled !== true,

                    safe_to_retry_automatically: false,

                    message: status === 409

                        ? "Payment requires manual review."

                        : result.status.message

                });

            } catch (error) {

                return sendRecoveryError(

                    res,

                    error,

                    logger

                );

            }

        }

    );

    return router;

}


// ======================================================
// 6. DEFAULT CANDIDATE ROUTER
// ======================================================

const router =
    createPaymentReconciliationRoutes();


// ======================================================
// 7. PUBLIC EXPORTS
// ======================================================

module.exports = router;

module.exports.createPaymentReconciliationRoutes =
    createPaymentReconciliationRoutes;

module.exports.validateReconciliationRequest =
    validateReconciliationRequest;

module.exports.validateStatusOrderId =
    validateStatusOrderId;

module.exports.getReconciliationHttpStatus =
    getReconciliationHttpStatus;
