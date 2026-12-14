
"use strict";

const { runTransaction } = require("./orderLifecycle");
const { PaymentError } = require("./paymentValidation");

const {
    OPERATION_STATES,
    isPlainObject,
    validateOperationId
} = require("./adminAuditOperationState");

const {
    serializeRecordedOutcome,
    buildTerminalErrorEvidence
} = require("./adminAuditOutcomePersistence");

// ==================================================
// 1. RECOVERY CONFIGURATION
// ==================================================

const DEFAULT_BATCH_SIZE = 20;
const MAX_BATCH_SIZE = 100;

const DEFAULT_REQUEST_AGE_SECONDS = 300;
const MIN_REQUEST_AGE_SECONDS = 60;
const MAX_REQUEST_AGE_SECONDS = 86400;

const INTERRUPTION_CODES = Object.freeze({
    REQUEST_ABANDONED:
        "ADMIN_AUDIT_REQUEST_ABANDONED",

    EXECUTION_INTERRUPTED:
        "ADMIN_AUDIT_EXECUTION_INTERRUPTED"
});

// ==================================================
// 2. DATABASE DEPENDENCY VALIDATION
// ==================================================

function validatePool(pool) {
    if (
        !pool ||
        typeof pool.connect !== "function" ||
        typeof pool.query !== "function"
    ) {
        throw new TypeError(
            "A valid administrative audit database pool is required."
        );
    }

    return pool;
}

// ==================================================
// 3. RECOVERY OPTION VALIDATION
// ==================================================

function validateInterruptionOptions(options = {}) {
    if (!isPlainObject(options)) {
        throw new TypeError(
            "Invalid interruption recovery options."
        );
    }

    const batchSize =
        options.batchSize === undefined
            ? DEFAULT_BATCH_SIZE
            : options.batchSize;

    const requestAgeSeconds =
        options.requestAgeSeconds === undefined
            ? DEFAULT_REQUEST_AGE_SECONDS
            : options.requestAgeSeconds;

    if (
        !Number.isInteger(batchSize) ||
        batchSize < 1 ||
        batchSize > MAX_BATCH_SIZE
    ) {
        throw new RangeError(
            "Invalid interruption recovery batch size."
        );
    }

    if (
        !Number.isInteger(requestAgeSeconds) ||
        requestAgeSeconds < MIN_REQUEST_AGE_SECONDS ||
        requestAgeSeconds > MAX_REQUEST_AGE_SECONDS
    ) {
        throw new RangeError(
            "Invalid abandoned request age."
        );
    }

    return Object.freeze({
        batchSize,
        requestAgeSeconds
    });
}

// ==================================================
// 4. INTERRUPTION CLASSIFICATION
// ==================================================

function buildInterruptionEvidence(operationStatus) {
    switch (operationStatus) {

        case OPERATION_STATES.REQUESTED:
            return buildTerminalErrorEvidence({
                operationStatus:
                    OPERATION_STATES.FAILED,

                errorCode:
                    INTERRUPTION_CODES.REQUEST_ABANDONED,

                noMutationConfirmed: true,

                requiresReview: false
            });

        case OPERATION_STATES.EXECUTING:
            return buildTerminalErrorEvidence({
                operationStatus:
                    OPERATION_STATES.OUTCOME_UNKNOWN,

                errorCode:
                    INTERRUPTION_CODES.EXECUTION_INTERRUPTED,

                requiresReview: true
            });

        default:
            throw new PaymentError(
                "ADMIN_AUDIT_INVALID_INTERRUPTION_STATE",
                "Operation is not eligible for interruption recovery.",
                409
            );
    }
}

// ==================================================
// 5. EXPLICIT OUTCOME PROJECTION
// ==================================================

const OUTCOME_COLUMNS = `
    operation_id,

    original_actor_admin_id::text
        AS original_actor_admin_id,

    payment_attempt_id::text
        AS payment_attempt_id,

    order_id,
    operation_status,
    audit_status,
    outcome,
    payment_state,
    provider_order_id,
    financial_mutation,
    requires_review,
    execution_error_code,
    outcome_recorded_at,
    updated_at
`;

// ==================================================
// 6. SELECT AND LOCK INTERRUPTED OPERATIONS
// ==================================================
//
// Must execute inside a database transaction.
// Active and terminal operations are excluded.
// SKIP LOCKED supports concurrent recovery workers.
//
// ==================================================

async function selectInterruptedOperations(
    client,
    options
) {
    const result = await client.query(
        `
        SELECT
            operation_id,
            operation_status

        FROM public.admin_audit_operations

        WHERE audit_status = 'pending'

          AND (
              (
                  operation_status = 'requested'

                  AND execution_token IS NULL

                  AND execution_started_at IS NULL

                  AND created_at <=
                      statement_timestamp()
                      - ($1::integer * INTERVAL '1 second')
              )

              OR

              (
                  operation_status = 'executing'

                  AND execution_token IS NOT NULL

                  AND execution_lease_expires_at <=
                      statement_timestamp()
              )
          )

        ORDER BY
            CASE
                WHEN operation_status = 'executing'
                    THEN execution_lease_expires_at
                ELSE
                    created_at
                    + ($1::integer * INTERVAL '1 second')
            END,

            operation_id

        LIMIT $2::integer

        FOR UPDATE SKIP LOCKED
        `,
        [
            options.requestAgeSeconds,
            options.batchSize
        ]
    );

    return result.rows;
}

// ==================================================
// 7. RECORD INTERRUPTED OPERATION
// ==================================================
//
// Caller must already hold the operation row lock.
//
// This function never repeats financial operations,
// creates provider orders or modifies payment attempts.
//
// ==================================================

async function recordInterruptedOperation(
    client,
    row,
    options
) {
    const operationId =
        validateOperationId(row.operation_id);

    const previousStatus =
        row.operation_status;

    const evidence =
        buildInterruptionEvidence(previousStatus);

    const details = {
        operationStatus:
            evidence.operationStatus,

        previousOperationStatus:
            previousStatus,

        errorCode:
            evidence.errorCode,

        financialMutation:
            evidence.financialMutation,

        requiresReview:
            evidence.requiresReview,

        recoveredFromInterruption: true
    };

    const result = await client.query(
        `
        WITH recovery_time AS (
            SELECT clock_timestamp() AS recovered_at
        )

        UPDATE public.admin_audit_operations

        SET
            operation_status = $3,

            outcome = NULL,

            outcome_details = $4::jsonb,

            payment_state = NULL,

            provider_order_id = NULL,

            financial_mutation = $5::boolean,

            requires_review = $6::boolean,

            execution_error_code = $7,

            execution_token = NULL,

            execution_lease_expires_at = NULL,

            outcome_recorded_at =
                recovery_time.recovered_at,

            updated_at =
                recovery_time.recovered_at

        FROM recovery_time

        WHERE operation_id = $1::uuid

          AND operation_status = $2

          AND audit_status = 'pending'

          AND (
              (
                  operation_status = 'requested'

                  AND execution_token IS NULL

                  AND execution_started_at IS NULL

                  AND created_at <=
                      clock_timestamp()
                      - ($8::integer * INTERVAL '1 second')
              )

              OR

              (
                  operation_status = 'executing'

                  AND execution_token IS NOT NULL

                  AND execution_lease_expires_at <=
                      clock_timestamp()
              )
          )

        RETURNING
            ${OUTCOME_COLUMNS}
        `,
        [
            operationId,
            previousStatus,
            evidence.operationStatus,
            JSON.stringify(details),
            evidence.financialMutation,
            evidence.requiresReview,
            evidence.errorCode,
            options.requestAgeSeconds
        ]
    );

    if (result.rowCount === 0) {
        return null;
    }

    if (result.rowCount !== 1) {
        throw new PaymentError(
            "ADMIN_AUDIT_INTERRUPTION_WRITE_FAILED",
            "Unable to record interrupted operation evidence.",
            500
        );
    }

    return serializeRecordedOutcome(
        result.rows[0]
    );
}

// ==================================================
// 8. RECOVERY SUMMARY
// ==================================================

function createRecoverySummary() {
    return {
        selected: 0,
        processed: 0,
        abandonedRequests: 0,
        interruptedExecutions: 0,
        reviewRequired: 0,
        skipped: 0
    };
}

// ==================================================
// 9. INTERRUPTED OPERATION RECOVERY FACTORY
// ==================================================

function createAdminAuditInterruptedOperations({
    pool,
    options = {}
} = {}) {
    validatePool(pool);

    const config =
        validateInterruptionOptions(options);

    // ==============================================
    // A. RECOVER ONE BOUNDED BATCH
    // ==============================================

    async function recoverInterruptedOperations() {
        return runTransaction(
            pool,
            async client => {
                const summary =
                    createRecoverySummary();

                const operations =
                    await selectInterruptedOperations(
                        client,
                        config
                    );

                summary.selected =
                    operations.length;

                for (const operation of operations) {
                    const recovered =
                        await recordInterruptedOperation(
                            client,
                            operation,
                            config
                        );

                    if (!recovered) {
                        summary.skipped++;
                        continue;
                    }

                    summary.processed++;

                    if (
                        recovered.operationStatus ===
                        OPERATION_STATES.FAILED
                    ) {
                        summary.abandonedRequests++;
                    }

                    if (
                        recovered.operationStatus ===
                        OPERATION_STATES.OUTCOME_UNKNOWN
                    ) {
                        summary.interruptedExecutions++;
                    }

                    if (recovered.requiresReview) {
                        summary.reviewRequired++;
                    }
                }

                return Object.freeze(summary);
            }
        );
    }

    // ==============================================
    // B. READ RECOVERY CONFIGURATION
    // ==============================================

    function getConfiguration() {
        return config;
    }

    return Object.freeze({
        recoverInterruptedOperations,
        getConfiguration
    });
}

// ==================================================
// 10. LAZY RUNTIME INSTANCE
// ==================================================

let runtimeRecovery = null;

function getAdminAuditInterruptedOperations() {
    if (!runtimeRecovery) {
        const pool = require("../config/db");

        runtimeRecovery =
            createAdminAuditInterruptedOperations({
                pool
            });
    }

    return runtimeRecovery;
}

// ==================================================
// 11. PUBLIC EXPORTS
// ==================================================

module.exports = Object.freeze({
    DEFAULT_BATCH_SIZE,
    MAX_BATCH_SIZE,

    DEFAULT_REQUEST_AGE_SECONDS,
    MIN_REQUEST_AGE_SECONDS,
    MAX_REQUEST_AGE_SECONDS,

    INTERRUPTION_CODES,

    validateInterruptionOptions,
    buildInterruptionEvidence,
    createRecoverySummary,
    createAdminAuditInterruptedOperations,
    getAdminAuditInterruptedOperations
});
