
"use strict";

// ==================================================
// THE PLANT PARK
// ADMIN PAYMENT MANAGEMENT ROUTES
// ==================================================

const express = require("express");

const adminAuthMiddleware =
    require("../middleware/adminAuthMiddleware");

const requireAdminPermission =
    require("../middleware/adminPermissionMiddleware");

const {
    ADMIN_PERMISSIONS
} = require("../utils/adminPermissions");

const {
    PaymentError
} = require("../utils/paymentValidation");

const {
    getAdminPaymentService
} = require("../services/adminPaymentService");

const {
    rateLimit
} = require("express-rate-limit");

const {
    getAdminPaymentReconciliationService
} = require(
    "../services/adminPaymentReconciliationService"
);

const router = express.Router();


// ==================================================
// 1. AUTHENTICATION
// ==================================================

router.use((req, res, next) => {

    res.set("Cache-Control", "no-store");

    next();

});

router.use(adminAuthMiddleware);


// ==================================================
// 2. PAYMENT VIEW PERMISSION
// ==================================================

const requirePaymentView = requireAdminPermission(

    ADMIN_PERMISSIONS.VIEW_PAYMENTS

);
const requirePaymentReconciliation =
    requireAdminPermission(

        ADMIN_PERMISSIONS.RECONCILE_PAYMENTS

    );

const adminReconciliationLimiter = rateLimit({

    windowMs: 60_000,

    limit: 5,

    standardHeaders: "draft-7",

    legacyHeaders: false,

    keyGenerator: req =>
        `admin:${req.admin.id}`,

    message: {

        success: false,

        message:
            "Too many reconciliation requests."

    }

});

// ==================================================
// 3. COMMON REQUEST HANDLER
// ==================================================

function handleRequest(operation) {

    return async (req, res) => {

        try {

            const service =
                getAdminPaymentService();

            const result =
                await operation(service, req);

            return res.status(200).json({

                success: true,

                data: result

            });

        } catch (error) {

            if (

                error instanceof PaymentError &&

                [400, 404].includes(error.status)

            ) {

                return res.status(error.status).json({

                    success: false,

                    message: error.message

                });

            }

            console.error(

                "Admin payment request failed:",

                error.code || error.name

            );

            return res.status(503).json({

                success: false,

                message:
                    "Payment management service unavailable."

            });

        }

    };

}


// ==================================================
// 4. PAYMENT OVERVIEW
// ==================================================

router.get(

    "/overview",

    requirePaymentView,

    handleRequest(

        service => service.getOverview()

    )

);


// ==================================================
// 5. PAYMENT ATTEMPTS
// ==================================================

router.get(

    "/attempts",

    requirePaymentView,

    handleRequest(

        (service, req) =>
            service.listAttempts(req.query)

    )

);


// ==================================================
// 6. INDIVIDUAL PAYMENT ATTEMPT
// ==================================================

router.get(

    "/attempts/:attemptId",

    requirePaymentView,

    handleRequest(

        (service, req) =>
            service.getAttempt(
                req.params.attemptId
            )

    )

);


// ==================================================
// 7. PAYMENT TRANSACTIONS
// ==================================================

router.get(

    "/transactions",

    requirePaymentView,

    handleRequest(

        (service, req) =>
            service.listTransactions(req.query)

    )

);


// ==================================================
// 8. WEBHOOK EVENTS
// ==================================================

router.get(

    "/webhooks",

    requirePaymentView,

    handleRequest(

        (service, req) =>
            service.listWebhookEvents(req.query)

    )

);


// ==================================================
// 9. EXPORT ROUTER
// ==================================================

// ==================================================
// ADMIN PAYMENT RECONCILIATION
// ==================================================

router.post(

    "/attempts/:attemptId/reconcile",

    requirePaymentView,

    requirePaymentReconciliation,

    adminReconciliationLimiter,

    async (req, res) => {

        try {

            if (
                req.body !== undefined &&
                (
                    req.body === null ||
                    typeof req.body !== "object" ||
                    Array.isArray(req.body) ||
                    Object.keys(req.body).length !== 0
                )
            ) {

                return res.status(400).json({

                    success: false,

                    message:
                        "Request body must be empty."

                });

            }

            const service =
                getAdminPaymentReconciliationService();

            const result =
                await service.reconcile({

                    adminId: req.admin.id,

                    attemptId:
                        req.params.attemptId,

                    ipAddress: req.ip ?? null,

                    userAgent:
                        req.get("user-agent")
                            ?.slice(0, 512) ?? null

                });

            let status;

            switch (result.outcome) {

                case "linked":

                    status =
                        result.requiresReview
                            ? 409
                            : 200;

                    break;

                case "already_processed":

                    status = 200;

                    break;

                case "not_found":

                case "search_incomplete":

                    status = 202;

                    break;

                case "ambiguous":

                case "conflict":

                    status = 409;

                    break;

                default:

                    status = 503;

            }

            return res.status(status).json({

                success: status === 200,

                data: result,

                ...(!result.auditRecorded
                    ? {
                        warning:
                            "Result audit requires review."
                    }
                    : {})

            });

        } catch (error) {

            const knownError =
                error instanceof PaymentError;

            const status =

                knownError &&
                [400, 403, 404, 409, 429, 503]
                    .includes(error.status)

                    ? error.status

                    : 503;

            console.error(

                "Admin reconciliation failed:",

                knownError
                    ? error.code
                    : "UNEXPECTED_ERROR"

            );

            return res.status(status).json({

                success: false,

                message:
                    "Unable to complete reconciliation."

            });

        }

    }

);

module.exports = router;
