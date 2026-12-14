
"use strict";

// ==================================================
// THE PLANT PARK
// PAYMENT RECONCILIATION ROUTES
// ==================================================

const express = require("express");

const {
    rateLimit
} = require("express-rate-limit");

const authMiddleware =
    require("../middleware/authMiddleware");

const {
    getPaymentService
} = require("../services/paymentService");

const {
    PaymentError,
    validateOrderId
} = require("../utils/paymentValidation");

const {
    validateAttemptId
} = require("../utils/paymentAttempts");

const {
    isPlainObject
} = require("../utils/inputValidation");


// ==================================================
// 1. INITIALIZE ROUTER
// ==================================================

const router = express.Router();


// ==================================================
// 2. CUSTOMER RATE LIMIT
// ==================================================

const reconciliationLimiter = rateLimit({

    windowMs: 60 * 1000,

    limit: 5,

    standardHeaders: "draft-8",

    legacyHeaders: false,

    keyGenerator: (req) =>
        `customer:${req.user.id}`,

    handler: (req, res) => {

        return res.status(429).json({

            code: "RECONCILIATION_RATE_LIMIT",

            message:
                "Too many recovery requests. Please try again later."

        });

    }

});


// ==================================================
// 3. VALIDATE REQUEST BODY
// ==================================================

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
            validateAttemptId(body.attempt_id)

    });

}


// ==================================================
// 4. SERIALIZE PUBLIC RESPONSE
// ==================================================

function sendReconciliationResult(res, result) {

    switch (result.outcome) {

        case "linked":

            return res.status(
                result.requiresReview ? 409 : 200
            ).json({

                outcome: "linked",

                attempt_id: result.attemptId,

                state: result.state,

                requires_review:
                    result.requiresReview,

                message: result.requiresReview

                    ? "Payment requires manual review."

                    : "Payment attempt recovered. Check the order status."

            });


        case "already_processed":

            return res.status(200).json({

                outcome: "already_processed",

                attempt_id: result.attemptId,

                state: result.state,

                message:
                    "Check the current order status."

            });


        case "not_found":

        case "search_incomplete":

            return res.status(202).json({

                outcome: result.outcome,

                attempt_id: result.attemptId,

                message:
                    "Payment recovery remains unresolved. Do not initiate another payment."

            });


        case "ambiguous":

        case "conflict":

            return res.status(409).json({

                outcome: result.outcome,

                attempt_id: result.attemptId,

                requires_review: true,

                message:
                    "Payment requires manual review."

            });


        default:

            return res.status(500).json({

                code: "RECONCILIATION_FAILED",

                message:
                    "Payment recovery is unavailable."

            });

    }

}


// ==================================================
// 5. RECONCILE PAYMENT ATTEMPT
//
// POST /api/payments/reconciliation
// ==================================================

router.post(

    "/",

    authMiddleware,

    reconciliationLimiter,

    async (req, res) => {

        res.set("Cache-Control", "no-store");

        try {

            // A. Validate customer input.

            const request =
                validateReconciliationRequest(
                    req.body
                );


            // B. Obtain central payment service.

            const paymentService =
                getPaymentService();


            // C. Reconcile the owned payment attempt.

            const result =
                await paymentService.reconcileAttempt(

                    req.user.id,

                    request.orderId,

                    request.attemptId

                );


            // D. Return sanitized result.

            return sendReconciliationResult(
                res,
                result
            );

        } catch (error) {

            // Never expose raw database or provider
            // error details to the customer.

            console.error(
                "Payment reconciliation failed:",
                error instanceof PaymentError
                    ? error.code
                    : "UNEXPECTED_ERROR"
            );

            return res.status(503).json({

                code: "RECONCILIATION_UNAVAILABLE",

                message:
                    "Payment recovery is unavailable. Check the order status before retrying."

            });

        }

    }

);


// ==================================================
// 6. EXPORT ROUTER
// ==================================================

module.exports = router;
