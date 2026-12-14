
"use strict";

// ==================================================
// THE PLANT PARK
// ADMIN PAYMENT RECONCILIATION SERVICE
// ==================================================

const {
    PaymentError
} = require("../utils/paymentValidation");

const {
    validateAttemptId
} = require("../utils/paymentAttempts");

const {
    randomUUID
} = require("node:crypto");


// ==================================================
// 1. CREATE SERVICE
// ==================================================

function createAdminPaymentReconciliationService({

    pool,

    paymentService,

    writeAdminAuditLog

} = {}) {

    if (
        !pool ||
        typeof pool.query !== "function"
    ) {
        throw new TypeError(
            "Invalid database pool."
        );
    }

    if (
        !paymentService ||
        typeof paymentService.reconcileAttempt
            !== "function"
    ) {
        throw new TypeError(
            "Invalid payment service."
        );
    }

    if (
        typeof writeAdminAuditLog !== "function"
    ) {
        throw new TypeError(
            "Invalid audit service."
        );
    }


    // ==============================================
    // 2. LOAD TRUSTED PAYMENT CONTEXT
    // ==============================================

    async function loadAttemptContext(attemptId) {

        const id = validateAttemptId(attemptId);

        const result = await pool.query(`

            SELECT

                pa.id::text AS attempt_id,

                pa.order_id,

                pa.state,

                o.user_id AS customer_id

            FROM public.payment_attempts pa

            INNER JOIN public.orders o

                ON o.id = pa.order_id

            WHERE pa.id = $1

        `, [id]);

        if (result.rows.length !== 1) {

            throw new PaymentError(

                "PAYMENT_ATTEMPT_NOT_FOUND",

                "Payment attempt not found.",

                404

            );

        }

        return result.rows[0];

    }


    // ==============================================
    // 3. EXECUTE AUDITED RECONCILIATION
    // ==============================================

    async function reconcile({

        adminId,

        attemptId,

        ipAddress = null,

        userAgent = null

    } = {}) {

        if (

            typeof adminId !== "string" ||

            !/^[1-9]\d{0,18}$/.test(adminId) ||

            BigInt(adminId) >
                9223372036854775807n

        ) {

            throw new PaymentError(

                "INVALID_ADMIN_ID",

                "Invalid administrator identity.",

                403

            );

        }

        const context =
            await loadAttemptContext(attemptId);

        const operationId = randomUUID();

        const auditContext = {

            actorAdminId: adminId,

            ipAddress,

            userAgent

        };

        const operationDetails = {

            operationId,

            attemptId: context.attempt_id,

            orderId: context.order_id

        };


        // ------------------------------------------
        // A. RECORD INTENT BEFORE EXECUTION
        // ------------------------------------------

        await writeAdminAuditLog({

            ...auditContext,

            action:
                "PAYMENT_RECONCILIATION_REQUESTED",

            details: operationDetails

        });


        // ------------------------------------------
        // B. EXECUTE EXISTING RECOVERY SERVICE
        // ------------------------------------------

        let result;

        try {

            result =
                await paymentService.reconcileAttempt(

                    context.customer_id,

                    context.order_id,

                    context.attempt_id

                );

        } catch (error) {

            try {

                await writeAdminAuditLog({

                    ...auditContext,

                    action:
                        "PAYMENT_RECONCILIATION_ERROR",

                    details: {

                        ...operationDetails,

                        errorCode:
                            error instanceof PaymentError
                                ? error.code
                                : "UNEXPECTED_ERROR"

                    }

                });

            } catch {

                console.error(

                    "Reconciliation error audit failed:",

                    operationId

                );

            }

            throw error;

        }


        // ------------------------------------------
        // C. RECORD RECONCILIATION OUTCOME
        // ------------------------------------------

        let auditRecorded = true;

        try {

            await writeAdminAuditLog({

                ...auditContext,

                action:
                    "PAYMENT_RECONCILIATION_RESULT",

                details: {

                    ...operationDetails,

                    outcome: result.outcome,

                    state: result.state ?? null,

                    requiresReview:
                        result.requiresReview === true

                }

            });

        } catch {

            auditRecorded = false;

            console.error(

                "Reconciliation result audit failed:",

                operationId

            );

        }


        // ------------------------------------------
        // D. RETURN CONTROLLED RESULT
        // ------------------------------------------

        return Object.freeze({

            operationId,

            attemptId: context.attempt_id,

            orderId: context.order_id,

            outcome: result.outcome,

            state: result.state ?? null,

            requiresReview:
                result.requiresReview === true,

            auditRecorded

        });

    }


    return Object.freeze({

        reconcile

    });

}


// ==================================================
// 4. RUNTIME SERVICE INITIALIZATION
// ==================================================

let serviceInstance = null;

function getAdminPaymentReconciliationService() {

    if (serviceInstance === null) {

        const pool = require("../config/db");

        const {
            getPaymentService
        } = require("./paymentService");

        const writeAdminAuditLog =
            require("../utils/adminAuditLog");

        serviceInstance =
            createAdminPaymentReconciliationService({

                pool,

                paymentService:
                    getPaymentService(),

                writeAdminAuditLog

            });

    }

    return serviceInstance;

}


// ==================================================
// 5. PUBLIC EXPORTS
// ==================================================

module.exports = {

    createAdminPaymentReconciliationService,

    getAdminPaymentReconciliationService

};
