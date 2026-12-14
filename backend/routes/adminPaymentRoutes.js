
"use strict";

// ==================================================
// THE PLANT PARK
// DURABLE ADMIN PAYMENT MANAGEMENT ROUTES
// ==================================================

const express = require("express");

const { rateLimit } = require("express-rate-limit");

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
    validateAuditAttemptId,
    validateOperationId,
    isPlainObject,
    normalizeAuditErrorCode
} = require("../utils/adminAuditOperationState");

const {
    getAdminPaymentService
} = require("../services/adminPaymentService");

const {
    getAdminPaymentReconciliationService
} = require("../services/adminPaymentReconciliationService");

const router = express.Router();


// ==================================================
// 1. AUTHENTICATION AND CACHE PROTECTION
// ==================================================

router.use((req, res, next) => {

    res.set("Cache-Control", "no-store");

    next();
});

router.use(adminAuthMiddleware);


// ==================================================
// 2. ADMINISTRATIVE PERMISSIONS
// ==================================================

const requirePaymentView =
    requireAdminPermission(
        ADMIN_PERMISSIONS.VIEW_PAYMENTS
    );

const requirePaymentReconciliation =
    requireAdminPermission(
        ADMIN_PERMISSIONS.RECONCILE_PAYMENTS
    );


// ==================================================
// 3. RATE LIMITING
// ==================================================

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

const adminOperationInspectionLimiter = rateLimit({

    windowMs: 60_000,

    limit: 60,

    standardHeaders: "draft-7",

    legacyHeaders: false,

    keyGenerator: req =>
        `admin:${req.admin.id}`,

    message: {

        success: false,

        message:
            "Too many operation inspection requests."
    }
});


// ==================================================
// 4. SAFE ERROR HANDLING
// ==================================================

function sendError(
    res,
    error,
    operationId = null
) {

    const knownError =
        error instanceof PaymentError;

    const status =

        knownError &&

        [400, 403, 404, 409, 429, 503]
            .includes(error.status)

            ? error.status

            : 503;

    const messages = {

        400: "Invalid payment management request.",

        403: "Payment management access denied.",

        404: "Requested payment resource not found.",

        409: "Payment operation conflicts with existing state.",

        429: "Too many payment management requests.",

        503: "Payment management service unavailable."
    };

    if (status === 503) {

        console.error(

            "Admin payment request failed:",

            normalizeAuditErrorCode(

                error?.code,

                "ADMIN_PAYMENT_REQUEST_FAILED"
            )
        );
    }

    return res.status(status).json({

        success: false,

        message: messages[status],

        ...(operationId !== null
            ? { operationId }
            : {})
    });
}


// ==================================================
// 5. COMMON READ REQUEST HANDLER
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

            return sendError(res, error);
        }
    };
}


// ==================================================
// 6. PAYMENT OVERVIEW
// ==================================================

router.get(

    "/overview",

    requirePaymentView,

    handleRequest(
        service => service.getOverview()
    )
);


// ==================================================
// 7. PAYMENT ATTEMPTS
// ==================================================

router.get(

    "/attempts",

    requirePaymentView,

    handleRequest(
        (service, req) =>
            service.listAttempts(req.query)
    )
);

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
// 8. PAYMENT TRANSACTIONS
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
// 9. WEBHOOK EVENTS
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
// 10. VALIDATE RECONCILIATION REQUEST
// ==================================================

function validateReconciliationRequest(req) {

    // Only the operation UUID is accepted
    // from the request body.
    //
    // Administrator identity originates
    // from authenticated middleware.

    if (

        !isPlainObject(req.body) ||

        Object.keys(req.body).length !== 1 ||

        !Object.hasOwn(req.body, "operationId") ||

        Object.keys(req.query ?? {}).length !== 0

    ) {

        throw new PaymentError(

            "INVALID_ADMIN_RECONCILIATION_REQUEST",

            "A valid operation ID is required.",

            400
        );
    }

    return Object.freeze({

        attemptId:
            validateAuditAttemptId(
                req.params.attemptId
            ),

        operationId:
            validateOperationId(
                req.body.operationId
            )
    });
}


// ==================================================
// 11. VALIDATE INSPECTION REQUEST
// ==================================================

function validateInspectionRequest(req) {

    if (

        Object.keys(req.query ?? {}).length !== 0

    ) {

        throw new PaymentError(

            "INVALID_ADMIN_OPERATION_INSPECTION",

            "Unexpected inspection parameters.",

            400
        );
    }

    return Object.freeze({

        attemptId:
            validateAuditAttemptId(
                req.params.attemptId
            ),

        operationId:
            validateOperationId(
                req.params.operationId
            )
    });
}


// ==================================================
// 12. RECONCILIATION HTTP STATUS MAPPING
// ==================================================

function getReconciliationHttpStatus(result) {

    switch (result.outcome) {

        case "linked":

        case "already_processed":

        case "not_found":

        case "search_incomplete":

            return result.requiresReview
                ? 409
                : 200;


        case "in_progress":

            return 202;


        case "ambiguous":

        case "conflict":

        case "outcome_unknown":

            return 409;


        case "failed":

            return result.errorCode ===
                "ADMIN_RECONCILIATION_FORBIDDEN"

                ? 403

                : 409;


        case "inspection_required":

            return 503;


        default:

            throw new PaymentError(

                "INVALID_ADMIN_RECONCILIATION_OUTCOME",

                "Invalid reconciliation outcome.",

                503
            );
    }
}


// ==================================================
// 13. SAFE RESPONSE SERIALIZATION
// ==================================================

function serializeOperationResult(
    result,
    expected
) {

    if (

        !isPlainObject(result) ||

        result.operationId !== expected.operationId ||

        result.attemptId !== expected.attemptId

    ) {

        throw new PaymentError(

            "ADMIN_OPERATION_RESPONSE_MISMATCH",

            "Administrative operation requires inspection.",

            503
        );
    }

    getReconciliationHttpStatus(result);

    // Explicit public response allowlist.
    //
    // Execution tokens, recovery claim tokens
    // and raw provider payloads are excluded.

    return Object.freeze({

        operationId:
            result.operationId,

        attemptId:
            result.attemptId,

        orderId:
            result.orderId,

        operationStatus:
            result.operationStatus ?? null,

        outcome:
            result.outcome,

        state:
            result.state ?? null,

        financialMutation:
            typeof result.financialMutation === "boolean"

                ? result.financialMutation

                : null,

        requiresReview:
            result.requiresReview === true,

        auditStatus:
            result.auditStatus ?? null,

        auditRecorded:
            result.auditStatus === "recorded" &&

            result.auditRecorded === true,

        replayed:
            result.replayed === true,

        errorCode:
            result.errorCode == null

                ? null

                : normalizeAuditErrorCode(
                    result.errorCode
                )
    });
}


// ==================================================
// 14. AUDIT DELIVERY WARNING
// ==================================================

function getAuditWarning(result) {

    if (result.auditRecorded) {

        return null;
    }

    if (result.auditStatus === "review_required") {

        return "Administrative audit requires manual review.";
    }

    if (result.auditStatus === "retry_required") {

        return "Administrative audit delivery is awaiting retry.";
    }

    if (

        result.auditStatus === "pending" ||

        result.auditStatus === "processing"

    ) {

        return "Administrative audit delivery is pending.";
    }

    return "Administrative audit status requires inspection.";
}


// ==================================================
// 15. ADMINISTRATIVE PAYMENT RECONCILIATION
// ==================================================

router.post(

    "/attempts/:attemptId/reconcile",

    requirePaymentView,

    requirePaymentReconciliation,

    adminReconciliationLimiter,

    async (req, res) => {

        let operationId = null;

        try {

            const input =
                validateReconciliationRequest(req);

            operationId =
                input.operationId;

            const service =
                getAdminPaymentReconciliationService();

            const result =
                await service.reconcile({

                    adminId:
                        req.admin.id,

                    attemptId:
                        input.attemptId,

                    operationId:
                        input.operationId,

                    ipAddress:
                        req.ip ?? null,

                    userAgent:
                        req.get("user-agent") ?? null
                });

            const data =
                serializeOperationResult(

                    result,

                    input
                );

            const status =
                getReconciliationHttpStatus(data);

            const warning =
                getAuditWarning(data);

            const inspectionPath =

                `/api/admin/payments/attempts/` +

                `${data.attemptId}/reconcile/` +

                data.operationId;

            if (status === 202) {

                res.set(

                    "Location",

                    inspectionPath
                );

                res.set(

                    "Retry-After",

                    "5"
                );
            }

            return res.status(status).json({

                success:
                    status === 200 ||
                    status === 202,

                data,

                inspectionPath,

                ...(warning !== null
                    ? { warning }
                    : {})
            });

        } catch (error) {

            return sendError(

                res,

                error,

                operationId
            );
        }
    }
);


// ==================================================
// 16. ADMINISTRATIVE OPERATION INSPECTION
// ==================================================

router.get(

    "/attempts/:attemptId/reconcile/:operationId",

    requirePaymentView,

    requirePaymentReconciliation,

    adminOperationInspectionLimiter,

    async (req, res) => {

        let operationId = null;

        try {

            const input =
                validateInspectionRequest(req);

            operationId =
                input.operationId;

            const service =
                getAdminPaymentReconciliationService();

            const result =
                await service.inspectOperation({

                    adminId:
                        req.admin.id,

                    attemptId:
                        input.attemptId,

                    operationId:
                        input.operationId
                });

            const data =
                serializeOperationResult(

                    result,

                    input
                );

            const warning =
                getAuditWarning(data);

            // HTTP 200 means successful inspection.
            // It does not mean payment reconciliation
            // or financial mutation succeeded.

            return res.status(200).json({

                success: true,

                data,

                ...(warning !== null
                    ? { warning }
                    : {})
            });

        } catch (error) {

            return sendError(

                res,

                error,

                operationId
            );
        }
    }
);


// ==================================================
// 17. PUBLIC ROUTER EXPORT
// ==================================================

module.exports = router;
