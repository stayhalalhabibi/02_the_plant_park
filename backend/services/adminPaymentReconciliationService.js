
"use strict";

// ==================================================
// THE PLANT PARK
// DURABLE ADMIN PAYMENT RECONCILIATION SERVICE
// ==================================================

const { randomUUID } = require("node:crypto");

const {
    PaymentError,
    validateCustomerId
} = require("../utils/paymentValidation");

const {
    validateAttemptId
} = require("../utils/paymentAttempts");

const {
    OPERATION_STATES,
    AUDIT_STATES,
    validateAdminId,
    validateOperationId,
    validateOperationIdentity,
    validateExecutionLeaseSeconds,
    DEFAULT_EXECUTION_LEASE_SECONDS,
    normalizeAuditMetadata,
    normalizeAuditErrorCode,
    isTerminalOperationState
} = require("../utils/adminAuditOperationState");

const {
    createAdminAuditOperations
} = require("../utils/adminAuditOperations");

const {
    acquireExecution
} = require("../utils/adminAuditExecutionFence");

const {
    getRecordedOutcome,
    recordTerminalError
} = require("../utils/adminAuditOutcomePersistence");

const {
    createAdminReconciliationContext
} = require("../utils/adminReconciliationContext");


// ==================================================
// 1. SERVICE OUTCOMES
// ==================================================

const SERVICE_OUTCOMES = Object.freeze({

    IN_PROGRESS: "in_progress",

    OUTCOME_UNKNOWN: "outcome_unknown",

    FAILED: "failed",

    INSPECTION_REQUIRED: "inspection_required"

});


// ==================================================
// 2. VALIDATE SERVICE DEPENDENCIES
// ==================================================

function validateDependencies(pool, paymentService) {

    if (
        !pool ||

        typeof pool.query !== "function" ||

        typeof pool.connect !== "function"
    ) {

        throw new TypeError(
            "Invalid administrative reconciliation database pool."
        );
    }

    if (
        !paymentService ||

        typeof paymentService.reconcileAdminAttempt
            !== "function"
    ) {

        throw new TypeError(
            "Invalid administrative payment service."
        );
    }
}


// ==================================================
// 3. SANITIZE ERROR CODE
// ==================================================

function getSafeErrorCode(error) {

    return normalizeAuditErrorCode(

        error?.code,

        "ADMIN_RECONCILIATION_FAILED"
    );
}


// ==================================================
// 4. BUILD PENDING RESPONSE
// ==================================================

function buildPendingResponse(
    identity,
    {
        operationStatus = null,
        auditStatus = null,
        outcome = SERVICE_OUTCOMES.IN_PROGRESS,
        replayed = false,
        errorCode = null
    } = {}
) {

    return Object.freeze({

        operationId: identity.operationId,

        attemptId: identity.attemptId,

        orderId: identity.orderId,

        operationStatus,

        outcome,

        state: null,

        financialMutation: null,

        requiresReview:
            outcome === SERVICE_OUTCOMES.OUTCOME_UNKNOWN ||
            outcome === SERVICE_OUTCOMES.INSPECTION_REQUIRED,

        auditStatus,

        auditRecorded: false,

        replayed,

        errorCode
    });
}


// ==================================================
// 5. SERIALIZE DURABLE OPERATION RESULT
// ==================================================

function serializeDurableResult(
    identity,
    recorded,
    replayed = false
) {

    if (
        !recorded ||

        recorded.operationId !== identity.operationId ||

        recorded.adminId !== identity.adminId ||

        recorded.attemptId !== identity.attemptId ||

        recorded.orderId !== identity.orderId
    ) {

        throw new PaymentError(

            "ADMIN_RECONCILIATION_EVIDENCE_MISMATCH",

            "Administrative reconciliation requires inspection.",

            409
        );
    }


    // ----------------------------------------------
    // A. OPERATION STILL IN PROGRESS
    // ----------------------------------------------

    if (
        !isTerminalOperationState(
            recorded.operationStatus
        )
    ) {

        return buildPendingResponse(

            identity,

            {
                operationStatus:
                    recorded.operationStatus,

                auditStatus:
                    recorded.auditStatus,

                replayed
            }
        );
    }


    // ----------------------------------------------
    // B. DETERMINE DURABLE OUTCOME
    // ----------------------------------------------

    let outcome;

    switch (recorded.operationStatus) {

        case OPERATION_STATES.OUTCOME_RECORDED:

            outcome = recorded.outcome;

            break;

        case OPERATION_STATES.OUTCOME_UNKNOWN:

            outcome = SERVICE_OUTCOMES.OUTCOME_UNKNOWN;

            break;

        case OPERATION_STATES.FAILED:

            outcome = SERVICE_OUTCOMES.FAILED;

            break;

        default:

            throw new PaymentError(

                "ADMIN_RECONCILIATION_INVALID_STATE",

                "Invalid administrative reconciliation state.",

                500
            );
    }


    // ----------------------------------------------
    // C. SAFE PUBLIC RESULT
    // ----------------------------------------------

    return Object.freeze({

        operationId: identity.operationId,

        attemptId: identity.attemptId,

        orderId: identity.orderId,

        operationStatus:
            recorded.operationStatus,

        outcome,

        state:
            recorded.paymentState ?? null,

        financialMutation:
            recorded.financialMutation ?? null,

        requiresReview:
            recorded.requiresReview === true ||

            recorded.operationStatus ===
                OPERATION_STATES.OUTCOME_UNKNOWN ||

            recorded.auditStatus ===
                AUDIT_STATES.REVIEW_REQUIRED,

        auditStatus:
            recorded.auditStatus,

        auditRecorded:
            recorded.auditStatus ===
                AUDIT_STATES.RECORDED,

        replayed,

        errorCode:
            recorded.executionErrorCode ?? null
    });
}


// ==================================================
// 6. CREATE ADMIN RECONCILIATION SERVICE
// ==================================================

function createAdminPaymentReconciliationService({

    pool,

    paymentService,

    executionLeaseSeconds =
        DEFAULT_EXECUTION_LEASE_SECONDS,

    logger = console

} = {}) {

    validateDependencies(
        pool,
        paymentService
    );

    executionLeaseSeconds =
        validateExecutionLeaseSeconds(
            executionLeaseSeconds
        );

    const operations =
        createAdminAuditOperations({ pool });


    // ==============================================
    // A. SAFE INTERNAL LOGGING
    // ==============================================

    function logFailure(stage, operationId, error) {

        try {

            logger?.error?.(

                "Administrative reconciliation failure",

                {
                    stage,

                    operationId,

                    errorCode:
                        getSafeErrorCode(error)
                }
            );

        } catch {

            // Logging must not alter financial
            // or administrative operation outcomes.
        }
    }


    // ==============================================
    // B. VERIFY ACTIVE ADMINISTRATOR
    // ==============================================
      async function assertAuthorizedAdmin(adminId) {

    const id = validateAdminId(adminId);

    const result = await pool.query(

        `
        SELECT a.id::text AS admin_id

        FROM public.admins a

        WHERE a.id = $1::bigint

          AND a.status = 'active'

          AND (

              a.role = 'owner'

              OR (

                  EXISTS (

                      SELECT 1

                      FROM public.admin_permission_assignments apa

                      INNER JOIN public.admin_permissions ap
                          ON ap.id = apa.permission_id

                      WHERE apa.admin_id = a.id

                        AND ap.permission_key = 'view_payments'
                  )

                  AND EXISTS (

                      SELECT 1

                      FROM public.admin_permission_assignments apa

                      INNER JOIN public.admin_permissions ap
                          ON ap.id = apa.permission_id

                      WHERE apa.admin_id = a.id

                        AND ap.permission_key = 'reconcile_payments'
                  )
              )
          )
        `,

        [id]
    );

    if (result.rows.length !== 1) {

        throw new PaymentError(

            "ADMIN_RECONCILIATION_FORBIDDEN",

            "Administrative reconciliation is not permitted.",

            403
        );
    }

    return id;
}
    // ==============================================
    // C. LOAD TRUSTED PAYMENT CONTEXT
    // ==============================================

    async function loadAttemptContext(attemptId) {

        const id = validateAttemptId(attemptId);

        const result = await pool.query(

            `
            SELECT

                pa.id::text AS attempt_id,

                pa.order_id,

                pa.state,

                o.user_id AS customer_id

            FROM public.payment_attempts pa

            INNER JOIN public.orders o

                ON o.id = pa.order_id

            WHERE pa.id = $1::bigint
            `,

            [id]
        );

        if (result.rows.length !== 1) {

            throw new PaymentError(

                "PAYMENT_ATTEMPT_NOT_FOUND",

                "Payment attempt not found.",

                404
            );
        }

        const context = result.rows[0];

        return Object.freeze({

            attemptId:
                validateAttemptId(context.attempt_id),

            orderId:
                context.order_id,

            customerId:
                validateCustomerId(context.customer_id)
        });
    }


    // ==============================================
    // D. INSPECT DURABLE OUTCOME
    // ==============================================

    async function inspectDurableOutcome(
        identity,
        replayed = false
    ) {

        const recorded =
            await getRecordedOutcome(

                pool,

                identity
            );

        if (recorded === null) {

            return buildPendingResponse(

                identity,

                {
                    outcome:
                        SERVICE_OUTCOMES.INSPECTION_REQUIRED,

                    replayed,

                    errorCode:
                        "ADMIN_RECONCILIATION_OUTCOME_UNAVAILABLE"
                }
            );
        }

        return serializeDurableResult(

            identity,

            recorded,

            replayed
        );
    }


    // ==============================================
    // E. SAFE OUTCOME INSPECTION
    // ==============================================

    async function inspectSafely(
        identity,
        replayed = false
    ) {

        try {

            return await inspectDurableOutcome(

                identity,

                replayed
            );

        } catch (error) {

            logFailure(

                "outcome_inspection",

                identity.operationId,

                error
            );

            return buildPendingResponse(

                identity,

                {
                    outcome:
                        SERVICE_OUTCOMES.INSPECTION_REQUIRED,

                    replayed,

                    errorCode:
                        getSafeErrorCode(error)
                }
            );
        }
    }


    // ==============================================
    // F. HANDLE EXECUTION FAILURE
    // ==============================================

    async function handleExecutionFailure(
        identity,
        adminContext,
        error
    ) {

        logFailure(

            "reconciliation_execution",

            identity.operationId,

            error
        );


        // First inspect durable evidence.
        //
        // A thrown error does not prove that the
        // financial transaction failed to commit.

        let recorded;

        try {

            recorded = await getRecordedOutcome(

                pool,

                identity
            );

        } catch (inspectionError) {

            logFailure(

                "failure_inspection",

                identity.operationId,

                inspectionError
            );

            return buildPendingResponse(

                identity,

                {
                    outcome:
                        SERVICE_OUTCOMES.INSPECTION_REQUIRED,

                    errorCode:
                        getSafeErrorCode(inspectionError)
                }
            );
        }


        // A committed outcome is authoritative.

        if (
            recorded &&

            isTerminalOperationState(
                recorded.operationStatus
            )
        ) {

            return serializeDurableResult(

                identity,

                recorded
            );
        }


        // Missing or unexpected state must not
        // result in a second financial execution.

        if (
            !recorded ||

            recorded.operationStatus !==
                OPERATION_STATES.EXECUTING
        ) {

            return buildPendingResponse(

                identity,

                {
                    outcome:
                        SERVICE_OUTCOMES.INSPECTION_REQUIRED,

                    errorCode:
                        getSafeErrorCode(error)
                }
            );
        }


        // Conservatively record an unknown outcome.
        //
        // Never claim financialMutation=false
        // merely because an exception occurred.
        //
        // The persistence utility must validate
        // the execution token and active lease.

        try {

            const terminal =
                await recordTerminalError(

                    pool,

                    adminContext.fence,

                    identity,

                    {
                        operationStatus:
                            OPERATION_STATES.OUTCOME_UNKNOWN,

                        errorCode:
                            getSafeErrorCode(error),

                        requiresReview: true
                    }
                );

            return serializeDurableResult(

                identity,

                terminal
            );

        } catch (persistenceError) {

            logFailure(

                "terminal_error_persistence",

                identity.operationId,

                persistenceError
            );

            // The claim may have expired or a
            // previous transaction may have committed.
            //
            // Inspect again; never repeat execution.

            return inspectSafely(identity);
        }
    }


    // ==============================================
    // G. EXECUTE DURABLE RECONCILIATION
    // ==============================================

    async function reconcile({

        adminId,

        attemptId,

        operationId = randomUUID(),

        ipAddress = null,

        userAgent = null

    } = {}) {

        // ------------------------------------------
        // STEP 1. VALIDATE REQUEST IDENTITY
        // ------------------------------------------

        adminId = validateAdminId(adminId);

        attemptId = validateAttemptId(attemptId);

        operationId =
            validateOperationId(operationId);

        const metadata =
            normalizeAuditMetadata({

                ipAddress,

                userAgent
            });


        // ------------------------------------------
        // STEP 2. AUTHORIZE ADMINISTRATOR
        // ------------------------------------------

        await assertAuthorizedAdmin(adminId);


        // ------------------------------------------
        // STEP 3. LOAD TRUSTED PAYMENT TARGET
        // ------------------------------------------

        const target =
            await loadAttemptContext(attemptId);

        const identity =
            validateOperationIdentity({

                operationId,

                adminId,

                attemptId:
                    target.attemptId,

                orderId:
                    target.orderId
            });


        // ------------------------------------------
        // STEP 4. REGISTER DURABLE INTENT
        // ------------------------------------------

        let registration;

        try {

            registration =
                await operations.registerOperation({

                    ...identity,

                    ...metadata
                });

        } catch (error) {

            // An uncertain registration commit
            // must not trigger financial execution.

            if (
                error?.code ===
                "DATABASE_COMMIT_UNCERTAIN"
            ) {

                logFailure(

                    "registration_commit",

                    operationId,

                    error
                );

                return inspectSafely(identity);
            }

            throw error;
        }


        // ------------------------------------------
        // STEP 5. DUPLICATE OPERATION PROTECTION
        // ------------------------------------------

        if (
            registration.created !== true ||

            registration.replayed === true
        ) {

            return inspectSafely(

                identity,

                true
            );
        }


        // ------------------------------------------
        // STEP 6. ACQUIRE EXECUTION CLAIM
        // ------------------------------------------

        let execution;

        try {

            execution = await acquireExecution(

                pool,

                identity,

                {
                    leaseSeconds:
                        executionLeaseSeconds
                }
            );

        } catch (error) {

            logFailure(

                "execution_claim",

                operationId,

                error
            );

            return inspectSafely(identity);
        }


        if (
            execution.acquired !== true ||

            !execution.claim
        ) {

            return inspectSafely(identity);
        }


        // ------------------------------------------
        // STEP 7. CREATE TRUSTED INTERNAL CONTEXT
        // ------------------------------------------

        let adminContext;

        try {

            adminContext =
                createAdminReconciliationContext(
                    execution.claim
                );

        } catch (error) {

            logFailure(

                "context_creation",

                operationId,

                error
            );

            // Leave the operation for interruption
            // recovery rather than execute without
            // a valid trusted context.

            return inspectSafely(identity);
        }


        // ------------------------------------------
        // STEP 8. RECHECK ADMIN AUTHORIZATION
        // ------------------------------------------

        try {

            await assertAuthorizedAdmin(adminId);

        } catch (error) {

            // No reconciliation has been invoked.
            // Record a confirmed non-execution.

            try {

                const failed =
                    await recordTerminalError(

                        pool,

                        adminContext.fence,

                        identity,

                        {
                            operationStatus:
                                OPERATION_STATES.FAILED,

                            errorCode:
                                getSafeErrorCode(error),

                            noMutationConfirmed: true,

                            requiresReview: false
                        }
                    );

                return serializeDurableResult(

                    identity,

                    failed
                );

            } catch (persistenceError) {

                logFailure(

                    "authorization_failure_persistence",

                    operationId,

                    persistenceError
                );

                return inspectSafely(identity);
            }
        }


        // ------------------------------------------
        // STEP 9. EXECUTE FENCED RECONCILIATION
        // ------------------------------------------

        try {

            await paymentService.reconcileAdminAttempt(

                target.customerId,

                identity.orderId,

                identity.attemptId,

                adminContext
            );

        } catch (error) {

            return handleExecutionFailure(

                identity,

                adminContext,

                error
            );
        }


        // ------------------------------------------
        // STEP 10. RETURN AUTHORITATIVE OUTCOME
        // ------------------------------------------

        // Do not independently reconstruct the
        // financial result from provider responses.
        //
        // The durable ledger is authoritative.
        //
        // Terminal audit delivery is handled by
        // the administrative audit recovery worker.

        return inspectSafely(identity);
    }


    // ==============================================
    // H. INSPECT EXISTING ADMIN OPERATION
    // ==============================================

    async function inspectOperation({

        adminId,

        attemptId,

        operationId

    } = {}) {

        adminId = validateAdminId(adminId);

        attemptId = validateAttemptId(attemptId);

        operationId =
            validateOperationId(operationId);

        await assertAuthorizedAdmin(adminId);

        const target =
            await loadAttemptContext(attemptId);

        const identity =
            validateOperationIdentity({

                operationId,

                adminId,

                attemptId:
                    target.attemptId,

                orderId:
                    target.orderId
            });

        const existing =
            await operations.getMatchingOperation(
                identity
            );

        if (!existing) {

            throw new PaymentError(

                "ADMIN_RECONCILIATION_OPERATION_NOT_FOUND",

                "Administrative operation not found.",

                404
            );
        }

        return inspectDurableOutcome(

            identity,

            true
        );
    }


    // ==============================================
    // I. PUBLIC SERVICE INTERFACE
    // ==============================================

    return Object.freeze({

        reconcile,

        inspectOperation
    });
}


// ==================================================
// 7. RUNTIME SERVICE INITIALIZATION
// ==================================================

let serviceInstance = null;

function getAdminPaymentReconciliationService() {

    if (serviceInstance === null) {

        const pool =
            require("../config/db");

        const {
            getPaymentService
        } = require("./paymentService");

        serviceInstance =
            createAdminPaymentReconciliationService({

                pool,

                paymentService:
                    getPaymentService()
            });
    }

    return serviceInstance;
}


// ==================================================
// 8. PUBLIC EXPORTS
// ==================================================

module.exports = {

    SERVICE_OUTCOMES,

    validateDependencies,

    getSafeErrorCode,

    buildPendingResponse,

    serializeDurableResult,

    createAdminPaymentReconciliationService,

    getAdminPaymentReconciliationService
};
