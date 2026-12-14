
"use strict";

const { PaymentError } = require("../utils/paymentValidation");

const {
    AUDIT_STATES,
    RECOVERY_OUTCOMES,
    RECOVERY_ERROR_CODES,
    validateRecoveryOptions,
    validateRecoveryClaim,
    classifyRecoveryError,
    createAuditRecoverySummary
} = require("../utils/adminAuditRecoveryState");

const {
    createAdminAuditInterruptedOperations
} = require("../utils/adminAuditInterruptedOperations");

const {
    createAdminAuditRecoveryQueue
} = require("../utils/adminAuditRecoveryQueue");

const {
    createAdminAuditDelivery
} = require("../utils/adminAuditDelivery");

// ==================================================
// 1. SERVICE OUTCOMES
// ==================================================

const SERVICE_OUTCOMES = Object.freeze({
    ...RECOVERY_OUTCOMES,

    DEFERRED: "deferred",

    INSPECTION_REQUIRED: "inspection_required"
});

// ==================================================
// 2. DATABASE DEPENDENCY VALIDATION
// ==================================================

function validatePool(pool) {
    if (
        !pool ||
        typeof pool.query !== "function" ||
        typeof pool.connect !== "function"
    ) {
        throw new TypeError(
            "A valid administrative audit recovery pool is required."
        );
    }

    return pool;
}

// ==================================================
// 3. SERVICE DEPENDENCY VALIDATION
// ==================================================

function validateDependency(
    dependency,
    name,
    methods
) {
    if (
        !dependency ||
        typeof dependency !== "object"
    ) {
        throw new TypeError(
            `Invalid ${name} dependency.`
        );
    }

    for (const method of methods) {
        if (
            typeof dependency[method] !== "function"
        ) {
            throw new TypeError(
                `${name}.${method} must be a function.`
            );
        }
    }

    return dependency;
}

// ==================================================
// 4. SAFE SERVICE RESULT
// ==================================================
//
// Internal claim tokens, raw database rows,
// administrator metadata and error messages
// must not be included in service results.
//
// ==================================================

function buildServiceResult(
    operationId,
    outcome,
    options = {}
) {
    if (
        !Object.values(SERVICE_OUTCOMES)
            .includes(outcome)
    ) {
        throw new TypeError(
            "Invalid audit recovery service outcome."
        );
    }

    return Object.freeze({
        operationId,

        outcome,

        auditStatus:
            options.auditStatus ?? null,

        errorCode:
            options.errorCode ?? null,

        requiresInspection:
            options.requiresInspection === true
    });
}

// ==================================================
// 5. DELIVERY RESULT VALIDATION
// ==================================================

function normalizeDeliveryResult(
    claim,
    result
) {
    const identity = validateRecoveryClaim(claim);

    if (
        !result ||
        result.operationId !== identity.operationId
    ) {
        throw new PaymentError(
            RECOVERY_ERROR_CODES.EVIDENCE_INCONSISTENT,
            "Invalid administrative audit delivery result.",
            500
        );
    }

    switch (result.outcome) {

        case RECOVERY_OUTCOMES.RECORDED:

        case RECOVERY_OUTCOMES.ALREADY_RECORDED:

            if (
                result.auditStatus !==
                    AUDIT_STATES.RECORDED ||

                typeof result.auditId !== "string" ||

                !/^[1-9][0-9]*$/.test(
                    result.auditId
                ) ||

                result.inserted !== (
                    result.outcome ===
                    RECOVERY_OUTCOMES.RECORDED
                )
            ) {
                throw new PaymentError(
                    RECOVERY_ERROR_CODES
                        .EVIDENCE_INCONSISTENT,

                    "Invalid recorded audit evidence.",

                    500
                );
            }

            return buildServiceResult(
                identity.operationId,
                result.outcome,
                {
                    auditStatus:
                        AUDIT_STATES.RECORDED
                }
            );

        case RECOVERY_OUTCOMES.REVIEW_REQUIRED:

            if (
                result.auditStatus !==
                    AUDIT_STATES.REVIEW_REQUIRED ||

                result.inserted !== false
            ) {
                throw new PaymentError(
                    RECOVERY_ERROR_CODES
                        .EVIDENCE_INCONSISTENT,

                    "Invalid audit review result.",

                    500
                );
            }

            return buildServiceResult(
                identity.operationId,

                RECOVERY_OUTCOMES.REVIEW_REQUIRED,

                {
                    auditStatus:
                        AUDIT_STATES.REVIEW_REQUIRED,

                    errorCode:
                        classifyRecoveryError({
                            code: result.errorCode
                        }).errorCode
                }
            );

        default:
            throw new PaymentError(
                RECOVERY_ERROR_CODES
                    .EVIDENCE_INCONSISTENT,

                "Unexpected administrative audit outcome.",

                500
            );
    }
}

// ==================================================
// 6. DURABLE STATUS CLASSIFICATION
// ==================================================
//
// Status inspection alone cannot prove that an
// existing terminal audit contains exact evidence.
//
// Therefore, recorded status plus audit presence
// is not treated as independently verified delivery.
//
// ==================================================

function classifyDurableStatus(
    operationId,
    status
) {
    if (
        !status ||
        status.operationId !== operationId
    ) {
        return buildServiceResult(
            operationId,

            SERVICE_OUTCOMES.DEFERRED,

            {
                errorCode:
                    RECOVERY_ERROR_CODES
                        .EVIDENCE_INCONSISTENT,

                requiresInspection: true
            }
        );
    }

    if (
        status.auditStatus ===
            AUDIT_STATES.REVIEW_REQUIRED
    ) {
        return buildServiceResult(
            operationId,

            SERVICE_OUTCOMES.REVIEW_REQUIRED,

            {
                auditStatus: status.auditStatus,

                errorCode:
                    classifyRecoveryError({
                        code: status.errorCode
                    }).errorCode
            }
        );
    }

    if (
        status.auditStatus ===
            AUDIT_STATES.RECORDED ||

        status.terminalAuditExists === true
    ) {
        return buildServiceResult(
            operationId,

            SERVICE_OUTCOMES.INSPECTION_REQUIRED,

            {
                auditStatus: status.auditStatus,

                requiresInspection: true
            }
        );
    }

    return buildServiceResult(
        operationId,

        SERVICE_OUTCOMES.DEFERRED,

        {
            auditStatus: status.auditStatus,

            requiresInspection: true
        }
    );
}

// ==================================================
// 7. RECOVERY CYCLE SUMMARY
// ==================================================

function createRecoveryCycleSummary() {
    return {
        ...createAuditRecoverySummary(),

        deferred: 0,

        inspectionRequired: 0,

        skipped: 0,

        interruptedSelected: 0,

        interruptedProcessed: 0
    };
}

function accumulateRecoveryResult(
    summary,
    result
) {
    summary.processed++;

    switch (result.outcome) {

        case SERVICE_OUTCOMES.RECORDED:
            summary.recorded++;
            break;

        case SERVICE_OUTCOMES.ALREADY_RECORDED:
            summary.alreadyRecorded++;
            break;

        case SERVICE_OUTCOMES.RETRY_REQUIRED:
            summary.retryRequired++;
            break;

        case SERVICE_OUTCOMES.REVIEW_REQUIRED:
            summary.reviewRequired++;
            break;

        case SERVICE_OUTCOMES.CLAIM_LOST:
            summary.claimLost++;
            break;

        case SERVICE_OUTCOMES.DEFERRED:
            summary.deferred++;
            break;

        case SERVICE_OUTCOMES.INSPECTION_REQUIRED:
            summary.inspectionRequired++;
            break;

        default:
            throw new TypeError(
                "Unexpected recovery cycle result."
            );
    }

    return summary;
}

// ==================================================
// 8. SAFE ERROR LOGGING
// ==================================================

function logRecoveryError(
    logger,
    stage,
    error
) {
    const classification =
        classifyRecoveryError(error);

    try {
        if (
            logger &&
            typeof logger.error === "function"
        ) {
            logger.error(
                "[admin-audit-recovery]",
                {
                    stage,

                    code:
                        classification.errorCode
                }
            );
        }
    } catch {
        // Logging failures must not interrupt recovery.
    }
}

// ==================================================
// 9. RECOVERY SERVICE FACTORY
// ==================================================

function createAdminAuditRecoveryService({
    pool,

    options = {},

    interruptedOperations,

    queue,

    delivery,

    logger = console
} = {}) {
    validatePool(pool);

    const config =
        validateRecoveryOptions(options);

    const interruptionService =
        validateDependency(
            interruptedOperations ??
                createAdminAuditInterruptedOperations({
                    pool,

                    options: {
                        batchSize:
                            config.interruptionBatchSize,

                        requestAgeSeconds:
                            config.requestAgeSeconds
                    }
                }),

            "interruptedOperations",

            ["recoverInterruptedOperations"]
        );

    const recoveryQueue =
        validateDependency(
            queue ??
                createAdminAuditRecoveryQueue({
                    pool,
                    options: config
                }),

            "queue",

            [
                "claimOperations",
                "finalizeFailure",
                "inspectOperation"
            ]
        );

    const deliveryService =
        validateDependency(
            delivery ??
                createAdminAuditDelivery({
                    pool,
                    options: config
                }),

            "delivery",

            ["deliver"]
        );

    let inFlight = null;

    // ==============================================
    // A. INSPECT UNCERTAIN DURABLE STATE
    // ==============================================

    async function inspectOperation(operationId) {
        const status =
            await recoveryQueue.inspectOperation(
                operationId
            );

        return classifyDurableStatus(
            operationId,
            status
        );
    }

    // ==============================================
    // B. HANDLE UNCERTAIN COMMIT
    // ==============================================
    //
    // Never blindly finalize a failed transaction
    // when its actual commit outcome is unknown.
    //
    // Leave an unresolved active claim to expire.
    //
    // ==============================================

    async function handleUncertainCommit(
        claim
    ) {
        try {
            return await inspectOperation(
                claim.operationId
            );
        } catch (error) {
            logRecoveryError(
                logger,
                "uncertain_commit_inspection",
                error
            );

            return buildServiceResult(
                claim.operationId,

                SERVICE_OUTCOMES.DEFERRED,

                {
                    errorCode:
                        RECOVERY_ERROR_CODES
                            .COMMIT_UNCERTAIN,

                    requiresInspection: true
                }
            );
        }
    }

    // ==============================================
    // C. HANDLE DELIVERY FAILURE
    // ==============================================

    async function handleDeliveryFailure(
        claim,
        error
    ) {
        const classification =
            classifyRecoveryError(error);

        if (
            classification.outcome ===
            RECOVERY_OUTCOMES.CLAIM_LOST
        ) {
            return buildServiceResult(
                claim.operationId,

                SERVICE_OUTCOMES.CLAIM_LOST,

                {
                    errorCode:
                        classification.errorCode
                }
            );
        }

        if (classification.requiresInspection) {
            return handleUncertainCommit(claim);
        }

        logRecoveryError(
            logger,
            "terminal_audit_delivery",
            error
        );

        try {
            const result =
                await recoveryQueue.finalizeFailure(
                    claim,

                    {
                        outcome:
                            classification.outcome,

                        errorCode:
                            classification.errorCode
                    }
                );

            if (
                !result ||
                result.operationId !==
                    claim.operationId
            ) {
                throw new PaymentError(
                    RECOVERY_ERROR_CODES
                        .EVIDENCE_INCONSISTENT,

                    "Invalid audit finalization result.",

                    500
                );
            }

            if (
                result.outcome ===
                SERVICE_OUTCOMES.INSPECTION_REQUIRED
            ) {
                return buildServiceResult(
                    claim.operationId,

                    SERVICE_OUTCOMES
                        .INSPECTION_REQUIRED,

                    {
                        auditStatus:
                            result.auditStatus,

                        requiresInspection: true
                    }
                );
            }

            if (
                result.finalized !== true ||

                ![
                    AUDIT_STATES.RETRY_REQUIRED,

                    AUDIT_STATES.REVIEW_REQUIRED
                ].includes(result.auditStatus) ||

                result.outcome !== result.auditStatus
            ) {
                throw new PaymentError(
                    RECOVERY_ERROR_CODES
                        .EVIDENCE_INCONSISTENT,

                    "Invalid audit failure finalization.",

                    500
                );
            }

            return buildServiceResult(
                claim.operationId,

                result.outcome,

                {
                    auditStatus:
                        result.auditStatus,

                    errorCode:
                        classifyRecoveryError({
                            code: result.errorCode
                        }).errorCode
                }
            );

        } catch (finalizationError) {
            const failure =
                classifyRecoveryError(
                    finalizationError
                );

            if (
                failure.outcome ===
                RECOVERY_OUTCOMES.CLAIM_LOST
            ) {
                return buildServiceResult(
                    claim.operationId,

                    SERVICE_OUTCOMES.CLAIM_LOST,

                    {
                        errorCode:
                            failure.errorCode
                    }
                );
            }

            if (failure.requiresInspection) {
                return handleUncertainCommit(claim);
            }

            logRecoveryError(
                logger,
                "failure_finalization",
                finalizationError
            );

            // Preserve the claim for lease-based recovery.
            // Do not recursively finalize the failure.

            return buildServiceResult(
                claim.operationId,

                SERVICE_OUTCOMES.DEFERRED,

                {
                    errorCode:
                        failure.errorCode,

                    requiresInspection: true
                }
            );
        }
    }

    // ==============================================
    // D. PROCESS ONE CLAIM
    // ==============================================

    async function processClaim(input) {
        const claim =
            validateRecoveryClaim(input);

        let result;

        try {
            result =
                await deliveryService.deliver(claim);

        } catch (error) {
            return handleDeliveryFailure(
                claim,
                error
            );
        }

        // A returned delivery result may represent
        // an already committed transaction.
        // Never finalize it as failed merely because
        // its returned representation is invalid.

        try {
            return normalizeDeliveryResult(
                claim,
                result
            );

        } catch (error) {
            logRecoveryError(
                logger,
                "delivery_result_validation",
                error
            );

            return handleUncertainCommit(claim);
        }
    }

    // ==============================================
    // E. RECOVER INTERRUPTED OPERATIONS
    // ==============================================

    async function recoverInterruptions(summary) {
        const result =
            await interruptionService
                .recoverInterruptedOperations();

        for (const field of [
            "selected",
            "processed",
            "abandonedRequests",
            "interruptedExecutions",
            "reviewRequired",
            "skipped"
        ]) {
            if (
                !Number.isSafeInteger(result?.[field]) ||
                result[field] < 0
            ) {
                throw new TypeError(
                    "Invalid interruption recovery summary."
                );
            }
        }

        summary.interruptedSelected =
            result.selected;

        summary.interruptedProcessed =
            result.processed;

        summary.abandonedRequests =
            result.abandonedRequests;

        summary.interruptedExecutions =
            result.interruptedExecutions;

        // Financial review and audit delivery review
        // are different concepts. Do not combine them.

        summary.skipped += result.skipped;
    }

    // ==============================================
    // F. EXECUTE ONE BOUNDED RECOVERY CYCLE
    // ==============================================

    async function executeCycle({
        isStopping = () => false
    } = {}) {
        if (typeof isStopping !== "function") {
            throw new TypeError(
                "Invalid recovery stopping callback."
            );
        }

        const summary =
            createRecoveryCycleSummary();

        if (isStopping()) {
            return Object.freeze(summary);
        }

        // ------------------------------------------
        // Stage 1: Interrupted execution recovery
        // ------------------------------------------

        try {
            await recoverInterruptions(summary);

        } catch (error) {
            summary.errors++;

            logRecoveryError(
                logger,
                "interruption_recovery",
                error
            );

            return Object.freeze(summary);
        }

        if (isStopping()) {
            return Object.freeze(summary);
        }

        // ------------------------------------------
        // Stage 2: Acquire durable audit claims
        // ------------------------------------------

        let claims;

        try {
            claims =
                await recoveryQueue.claimOperations();

            if (
                !Array.isArray(claims) ||

                claims.length > config.batchSize
            ) {
                throw new TypeError(
                    "Invalid recovery claim batch."
                );
            }

            summary.selected = claims.length;

        } catch (error) {
            summary.errors++;

            logRecoveryError(
                logger,
                "claim_acquisition",
                error
            );

            return Object.freeze(summary);
        }

        // ------------------------------------------
        // Stage 3: Sequential audit delivery
        // ------------------------------------------

        for (let index = 0;
            index < claims.length;
            index++
        ) {
            if (isStopping()) {
                summary.skipped +=
                    claims.length - index;

                break;
            }

            try {
                const result =
                    await processClaim(
                        claims[index]
                    );

                accumulateRecoveryResult(
                    summary,
                    result
                );

            } catch (error) {
                summary.errors++;

                logRecoveryError(
                    logger,
                    "claim_processing",
                    error
                );
            }
        }

        return Object.freeze(summary);
    }

    // ==============================================
    // G. PREVENT LOCAL CYCLE OVERLAP
    // ==============================================

    function runOnce(options = {}) {
        if (inFlight) {
            return inFlight;
        }

        const task = Promise.resolve()
            .then(() =>
                executeCycle(options)
            );

        inFlight = task.finally(() => {
            inFlight = null;
        });

        return inFlight;
    }

    // ==============================================
    // H. DRAIN CURRENT RECOVERY CYCLE
    // ==============================================

    async function drain() {
        const current = inFlight;

        if (current) {
            await current;
        }
    }

    // ==============================================
    // I. SERVICE STATUS
    // ==============================================

    function getStatus() {
        return Object.freeze({
            running: inFlight !== null
        });
    }

    function getConfiguration() {
        return config;
    }

    return Object.freeze({
        runOnce,

        processClaim,

        inspectOperation,

        drain,

        getStatus,

        getConfiguration
    });
}

// ==================================================
// 10. LAZY RUNTIME INSTANCE
// ==================================================

let runtimeService = null;

function getAdminAuditRecoveryService() {
    if (!runtimeService) {
        const pool = require("../config/db");

        runtimeService =
            createAdminAuditRecoveryService({
                pool
            });
    }

    return runtimeService;
}

// ==================================================
// 11. PUBLIC EXPORTS
// ==================================================

module.exports = Object.freeze({
    SERVICE_OUTCOMES,

    buildServiceResult,

    normalizeDeliveryResult,

    classifyDurableStatus,

    createRecoveryCycleSummary,

    accumulateRecoveryResult,

    createAdminAuditRecoveryService,

    getAdminAuditRecoveryService
});
