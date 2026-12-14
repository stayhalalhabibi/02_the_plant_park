
"use strict";

const { randomUUID } = require("node:crypto");

const { runTransaction } = require("./orderLifecycle");
const { PaymentError } = require("./paymentValidation");

const {
    validateOperationId,
    normalizeAuditErrorCode
} = require("./adminAuditOperationState");

const {
    AUDIT_STATES,
    RECOVERY_OUTCOMES,
    RECOVERY_ERROR_CODES,
    validateRecoveryOptions,
    validateRecoveryAttemptCount,
    validateRecoveryClaim,
    assertTerminalOperationState,
    hasExhaustedRecoveryAttempts,
    calculateRecoveryRetryDelay
} = require("./adminAuditRecoveryState");

// ==================================================
// 1. DATABASE DEPENDENCY VALIDATION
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
// 2. EXPLICIT CLAIM PROJECTION
// ==================================================

const CLAIM_COLUMNS = `
    operation_id,
    operation_status,
    audit_status,
    recovery_attempts::text AS recovery_attempts,
    claim_token,
    claimed_at,
    lease_expires_at
`;

const TERMINAL_STATES_SQL = `
    'outcome_recorded',
    'outcome_unknown',
    'failed'
`;

// ==================================================
// 3. SAFE CLAIM SERIALIZATION
// ==================================================
//
// Internal worker representation only.
// Claim tokens must not be exposed through HTTP APIs
// or application logs.
//
// ==================================================

function serializeRecoveryClaim(row, options = {}) {
    if (!row || typeof row !== "object") {
        throw new PaymentError(
            "ADMIN_AUDIT_INVALID_RECOVERY_ROW",
            "Invalid administrative audit recovery row.",
            500
        );
    }

    const config = validateRecoveryOptions(options);

    const claim = validateRecoveryClaim({
        operationId: row.operation_id,
        claimToken: row.claim_token
    });

    assertTerminalOperationState(
        row.operation_status
    );

    if (row.audit_status !== AUDIT_STATES.PROCESSING) {
        throw new PaymentError(
            "ADMIN_AUDIT_INVALID_CLAIM_STATE",
            "Administrative audit claim is not processing.",
            409
        );
    }

    const attempts = validateRecoveryAttemptCount(
        row.recovery_attempts
    );

    if (BigInt(attempts) < 1n) {
        throw new PaymentError(
            "ADMIN_AUDIT_INVALID_RECOVERY_COUNT",
            "Claimed audit operation has no recovery attempts.",
            500
        );
    }

    const claimedAt = new Date(row.claimed_at);
    const leaseExpiresAt = new Date(
        row.lease_expires_at
    );

    if (
        row.claimed_at == null ||
        row.lease_expires_at == null ||
        !Number.isFinite(claimedAt.getTime()) ||
        !Number.isFinite(leaseExpiresAt.getTime()) ||
        leaseExpiresAt <= claimedAt
    ) {
        throw new PaymentError(
            "ADMIN_AUDIT_INVALID_RECOVERY_LEASE",
            "Invalid administrative audit recovery lease.",
            500
        );
    }

    return Object.freeze({
        operationId: claim.operationId,
        claimToken: claim.claimToken,
        operationStatus: row.operation_status,
        auditStatus: row.audit_status,
        recoveryAttempts: attempts,
        claimedAt: claimedAt.toISOString(),
        leaseExpiresAt: leaseExpiresAt.toISOString(),

        attemptsExhausted:
            hasExhaustedRecoveryAttempts(
                attempts,
                config
            )
    });
}

// ==================================================
// 4. CLAIM LOST ERROR
// ==================================================

function createClaimLostError() {
    return new PaymentError(
        RECOVERY_ERROR_CODES.CLAIM_LOST,
        "Administrative audit recovery claim is no longer active.",
        409
    );
}

// ==================================================
// 5. SELECT ELIGIBLE OPERATIONS
// ==================================================
//
// Only terminal execution states may enter the queue.
//
// Eligible audit states:
// - pending
// - retry_required with elapsed retry time
// - processing with expired lease
//
// ==================================================

async function selectEligibleOperations(
    client,
    config
) {
    const result = await client.query(
        `
        SELECT
            operation_id,
            recovery_attempts::text
                AS recovery_attempts

        FROM public.admin_audit_operations

        WHERE operation_status IN (
            ${TERMINAL_STATES_SQL}
        )

          AND (
              audit_status = 'pending'

              OR (
                  audit_status = 'retry_required'

                  AND next_retry_at <=
                      statement_timestamp()
              )

              OR (
                  audit_status = 'processing'

                  AND lease_expires_at <=
                      statement_timestamp()
              )
          )

        ORDER BY
            CASE
                WHEN audit_status = 'retry_required'
                    THEN next_retry_at

                WHEN audit_status = 'processing'
                    THEN lease_expires_at

                ELSE outcome_recorded_at
            END,

            operation_id

        LIMIT $1::integer

        FOR UPDATE SKIP LOCKED
        `,
        [config.batchSize]
    );

    return result.rows;
}

// ==================================================
// 6. ACQUIRE OR RECLAIM ONE OPERATION
// ==================================================
//
// An exhausted operation receives an inspection-only
// claim without increasing its attempt counter.
//
// The delivery module must inspect existing terminal
// audit evidence before finalizing such an operation.
//
// ==================================================

async function claimOperation(
    client,
    row,
    config
) {
    const operationId = validateOperationId(
        row.operation_id
    );

    const previousAttempts =
        validateRecoveryAttemptCount(
            row.recovery_attempts
        );

    const inspectionOnly =
        hasExhaustedRecoveryAttempts(
            previousAttempts,
            config
        );

    const claimToken = randomUUID();

    const result = await client.query(
        `
        WITH claim_time AS (
            SELECT clock_timestamp() AS claimed_now
        )

        UPDATE public.admin_audit_operations

        SET
            audit_status = 'processing',

            recovery_attempts =
                CASE
                    WHEN recovery_attempts >= $4::bigint
                        THEN recovery_attempts

                    ELSE recovery_attempts + 1
                END,

            claim_token = $2::uuid,

            claimed_at = claim_time.claimed_now,

            lease_expires_at =
                claim_time.claimed_now
                + ($3::integer * INTERVAL '1 second'),

            next_retry_at = NULL,

            updated_at = claim_time.claimed_now

        FROM claim_time

        WHERE operation_id = $1::uuid

          AND operation_status IN (
              ${TERMINAL_STATES_SQL}
          )

          AND (
              audit_status = 'pending'

              OR (
                  audit_status = 'retry_required'

                  AND next_retry_at <=
                      clock_timestamp()
              )

              OR (
                  audit_status = 'processing'

                  AND lease_expires_at <=
                      clock_timestamp()
              )
          )

        RETURNING
            ${CLAIM_COLUMNS}
        `,
        [
            operationId,
            claimToken,
            config.leaseSeconds,
            config.maxAttempts
        ]
    );

    if (result.rowCount === 0) {
        return null;
    }

    if (result.rowCount !== 1) {
        throw new PaymentError(
            "ADMIN_AUDIT_RECOVERY_CLAIM_FAILED",
            "Unable to acquire administrative audit claim.",
            500
        );
    }

    return Object.freeze({
        ...serializeRecoveryClaim(
            result.rows[0],
            config
        ),

        inspectionOnly
    });
}

// ==================================================
// 7. LOCK AND VERIFY ACTIVE CLAIM
// ==================================================
//
// Must execute inside an existing transaction.
//
// The operation row must remain locked until audit
// insertion and finalization have completed.
//
// ==================================================

async function lockRecoveryClaim(
    client,
    input
) {
    const claim = validateRecoveryClaim(input);

    const result = await client.query(
        `
        SELECT
            operation_id,
            actor_admin_id::text AS actor_admin_id,
            original_actor_admin_id::text
                AS original_actor_admin_id,

            payment_attempt_id::text
                AS payment_attempt_id,

            order_id,
            operation_type,
            operation_status,
            audit_status,
            outcome,
            outcome_details,
            payment_state,
            provider_order_id,
            financial_mutation,
            requires_review,
            execution_error_code,
            outcome_recorded_at,
            recovery_attempts::text
                AS recovery_attempts,

            claim_token,
            claimed_at,
            lease_expires_at,
            ip_address::text AS ip_address,
            user_agent,
            created_at,
            updated_at

        FROM public.admin_audit_operations

        WHERE operation_id = $1::uuid

          AND claim_token = $2::uuid

          AND audit_status = 'processing'

          AND operation_status IN (
              ${TERMINAL_STATES_SQL}
          )

        FOR UPDATE
        `,
        [
            claim.operationId,
            claim.claimToken
        ]
    );

    if (result.rowCount !== 1) {
        throw createClaimLostError();
    }

    // Recheck the lease after acquiring the row lock.
    // Database time is authoritative.

    const active = await client.query(
        `
        SELECT 1

        FROM public.admin_audit_operations

        WHERE operation_id = $1::uuid

          AND claim_token = $2::uuid

          AND audit_status = 'processing'

          AND lease_expires_at > clock_timestamp()
        `,
        [
            claim.operationId,
            claim.claimToken
        ]
    );

    if (active.rowCount !== 1) {
        throw createClaimLostError();
    }

    return result.rows[0];
}

// ==================================================
// 8. RENEW ACTIVE CLAIM
// ==================================================

async function renewRecoveryClaim(
    pool,
    input,
    options = {}
) {
    validatePool(pool);

    const config = validateRecoveryOptions(options);
    const claim = validateRecoveryClaim(input);

    return runTransaction(
        pool,
        async client => {
            await lockRecoveryClaim(client, claim);

            const result = await client.query(
                `
                UPDATE public.admin_audit_operations

                SET
                    lease_expires_at = GREATEST(
                        lease_expires_at,

                        clock_timestamp()
                        + (
                            $3::integer
                            * INTERVAL '1 second'
                        )
                    ),

                    updated_at = clock_timestamp()

                WHERE operation_id = $1::uuid

                  AND claim_token = $2::uuid

                  AND audit_status = 'processing'

                  AND lease_expires_at >
                      clock_timestamp()

                RETURNING
                    ${CLAIM_COLUMNS}
                `,
                [
                    claim.operationId,
                    claim.claimToken,
                    config.leaseSeconds
                ]
            );

            if (result.rowCount !== 1) {
                throw createClaimLostError();
            }

            return serializeRecoveryClaim(
                result.rows[0],
                config
            );
        }
    );
}

// ==================================================
// 9. FAILURE FINALIZATION DECISION
// ==================================================
//
// Pure decision function.
//
// Retry exhaustion cannot automatically prove
// that terminal audit delivery failed.
//
// Existing audit evidence must be inspected first.
//
// ==================================================

function buildFailureDecision(
    input,
    options = {},
    random = Math.random
) {
    if (!input || typeof input !== "object") {
        throw new TypeError(
            "Invalid administrative audit failure evidence."
        );
    }

    const config = validateRecoveryOptions(options);

    const attempts = validateRecoveryAttemptCount(
        input.recoveryAttempts
    );

    if (BigInt(attempts) < 1n) {
        throw new RangeError(
            "Failure finalization requires an existing claim."
        );
    }

    if (
        input.outcome !==
            RECOVERY_OUTCOMES.RETRY_REQUIRED &&

        input.outcome !==
            RECOVERY_OUTCOMES.REVIEW_REQUIRED
    ) {
        throw new TypeError(
            "Invalid audit recovery failure outcome."
        );
    }

    const errorCode = normalizeAuditErrorCode(
        input.errorCode,
        RECOVERY_ERROR_CODES.DELIVERY_FAILED
    );

    const exhausted =
        hasExhaustedRecoveryAttempts(
            attempts,
            config
        );

    const reviewRequired =
        exhausted ||
        input.outcome ===
            RECOVERY_OUTCOMES.REVIEW_REQUIRED;

    if (reviewRequired) {
        return Object.freeze({
            auditStatus: AUDIT_STATES.REVIEW_REQUIRED,

            errorCode:
                exhausted &&
                input.outcome ===
                    RECOVERY_OUTCOMES.RETRY_REQUIRED

                    ? RECOVERY_ERROR_CODES.ATTEMPTS_EXHAUSTED
                    : errorCode,

            retryDelaySeconds: null,
            requiresInspection: true
        });
    }

    return Object.freeze({
        auditStatus: AUDIT_STATES.RETRY_REQUIRED,
        errorCode,

        retryDelaySeconds:
            calculateRecoveryRetryDelay(
                attempts,
                config,
                random
            ),

        requiresInspection:
            errorCode ===
                RECOVERY_ERROR_CODES.COMMIT_UNCERTAIN
    });
}

// ==================================================
// 10. INSPECT EXISTING TERMINAL AUDIT
// ==================================================
//
// Presence alone does not prove correctness.
//
// Exact audit evidence validation will be implemented
// in adminAuditDelivery.js.
//
// ==================================================

async function inspectTerminalAuditPresence(
    client,
    operationId
) {
    const id = validateOperationId(operationId);

    const result = await client.query(
        `
        SELECT id::text AS id

        FROM public.admin_audit_logs

        WHERE operation_id = $1::uuid

          AND operation_phase = 'terminal'

        LIMIT 2
        `,
        [id]
    );

    if (result.rows.length > 1) {
        throw new PaymentError(
            RECOVERY_ERROR_CODES.TERMINAL_CONFLICT,
            "Multiple terminal audit records detected.",
            500
        );
    }

    return Object.freeze({
        exists: result.rows.length === 1,

        auditId:
            result.rows.length === 1
                ? result.rows[0].id
                : null
    });
}

// ==================================================
// 11. FINALIZE RETRY OR MANUAL REVIEW
// ==================================================
//
// Never modifies the financial outcome.
//
// If an existing terminal audit record is detected,
// defer finalization to the delivery evidence checker.
//
// ==================================================

async function finalizeRecoveryFailure(
    pool,
    input,
    failure,
    options = {}
) {
    validatePool(pool);

    const config = validateRecoveryOptions(options);
    const claim = validateRecoveryClaim(input);

    return runTransaction(
        pool,
        async client => {
            const row = await lockRecoveryClaim(
                client,
                claim
            );

            const decision = buildFailureDecision(
                {
                    recoveryAttempts:
                        row.recovery_attempts,

                    outcome: failure?.outcome,
                    errorCode: failure?.errorCode
                },
                config
            );

            const existing =
                await inspectTerminalAuditPresence(
                    client,
                    claim.operationId
                );

            if (existing.exists) {
                return Object.freeze({
                    operationId: claim.operationId,
                    outcome: "inspection_required",
                    auditStatus: row.audit_status,
                    auditId: existing.auditId,
                    finalized: false
                });
            }

            const result = await client.query(
                `
                UPDATE public.admin_audit_operations

                SET
                    audit_status = $3,

                    last_error_code = $4,

                    claim_token = NULL,

                    claimed_at = NULL,

                    lease_expires_at = NULL,

                    next_retry_at =
                        CASE
                            WHEN $3 = 'retry_required'

                            THEN clock_timestamp()
                                + (
                                    $5::integer
                                    * INTERVAL '1 second'
                                )

                            ELSE NULL
                        END,

                    updated_at = clock_timestamp()

                WHERE operation_id = $1::uuid

                  AND claim_token = $2::uuid

                  AND audit_status = 'processing'

                  AND lease_expires_at >
                      clock_timestamp()

                  AND NOT EXISTS (
                      SELECT 1

                      FROM public.admin_audit_logs

                      WHERE operation_id = $1::uuid

                        AND operation_phase = 'terminal'
                  )

                RETURNING
                    operation_id,
                    audit_status,
                    recovery_attempts::text
                        AS recovery_attempts,

                    next_retry_at,
                    last_error_code
                `,
                [
                    claim.operationId,
                    claim.claimToken,
                    decision.auditStatus,
                    decision.errorCode,
                    decision.retryDelaySeconds
                ]
            );

            if (result.rowCount !== 1) {
                throw createClaimLostError();
            }

            const updated = result.rows[0];

            return Object.freeze({
                operationId: updated.operation_id,
                outcome: updated.audit_status,
                auditStatus: updated.audit_status,

                recoveryAttempts:
                    updated.recovery_attempts,

                nextRetryAt:
                    updated.next_retry_at,

                errorCode:
                    updated.last_error_code,

                finalized: true
            });
        }
    );
}

// ==================================================
// 12. DURABLE STATUS INSPECTION
// ==================================================
//
// Safe read-only inspection after uncertain commits.
// Does not return internal claim tokens.
//
// ==================================================

async function inspectRecoveryStatus(
    pool,
    operationId
) {
    validatePool(pool);

    const id = validateOperationId(operationId);

    const result = await pool.query(
        `
        SELECT
            operation.operation_id,

            operation.operation_status,

            operation.audit_status,

            operation.recovery_attempts::text
                AS recovery_attempts,

            operation.next_retry_at,

            operation.lease_expires_at,

            operation.last_error_code,

            operation.completed_at,

            EXISTS (
                SELECT 1

                FROM public.admin_audit_logs AS audit

                WHERE audit.operation_id =
                    operation.operation_id

                  AND audit.operation_phase = 'terminal'
            ) AS terminal_audit_exists

        FROM public.admin_audit_operations AS operation

        WHERE operation.operation_id = $1::uuid
        `,
        [id]
    );

    if (result.rowCount === 0) {
        return null;
    }

    const row = result.rows[0];

    return Object.freeze({
        operationId: row.operation_id,
        operationStatus: row.operation_status,
        auditStatus: row.audit_status,

        recoveryAttempts:
            row.recovery_attempts,

        nextRetryAt: row.next_retry_at,
        leaseExpiresAt: row.lease_expires_at,
        errorCode: row.last_error_code,
        completedAt: row.completed_at,

        terminalAuditExists:
            row.terminal_audit_exists
    });
}

// ==================================================
// 13. DURABLE RECOVERY QUEUE FACTORY
// ==================================================

function createAdminAuditRecoveryQueue({
    pool,
    options = {}
} = {}) {
    validatePool(pool);

    const config = validateRecoveryOptions(options);

    // ----------------------------------------------
    // A. Claim one bounded batch
    // ----------------------------------------------

    async function claimOperations() {
        return runTransaction(
            pool,
            async client => {
                const operations =
                    await selectEligibleOperations(
                        client,
                        config
                    );

                const claims = [];

                for (const operation of operations) {
                    const claim = await claimOperation(
                        client,
                        operation,
                        config
                    );

                    if (claim) {
                        claims.push(claim);
                    }
                }

                return Object.freeze(claims);
            }
        );
    }

    // ----------------------------------------------
    // B. Renew an existing claim
    // ----------------------------------------------

    function renewClaim(claim) {
        return renewRecoveryClaim(
            pool,
            claim,
            config
        );
    }

    // ----------------------------------------------
    // C. Finalize unsuccessful delivery
    // ----------------------------------------------

    function finalizeFailure(claim, failure) {
        return finalizeRecoveryFailure(
            pool,
            claim,
            failure,
            config
        );
    }

    // ----------------------------------------------
    // D. Inspect durable status
    // ----------------------------------------------

    function inspectOperation(operationId) {
        return inspectRecoveryStatus(
            pool,
            operationId
        );
    }

    // ----------------------------------------------
    // E. Read configuration
    // ----------------------------------------------

    function getConfiguration() {
        return config;
    }

    return Object.freeze({
        claimOperations,
        renewClaim,
        finalizeFailure,
        inspectOperation,
        getConfiguration
    });
}

// ==================================================
// 14. LAZY RUNTIME INSTANCE
// ==================================================

let runtimeQueue = null;

function getAdminAuditRecoveryQueue() {
    if (!runtimeQueue) {
        const pool = require("../config/db");

        runtimeQueue =
            createAdminAuditRecoveryQueue({
                pool
            });
    }

    return runtimeQueue;
}

// ==================================================
// 15. PUBLIC EXPORTS
// ==================================================

module.exports = Object.freeze({
    serializeRecoveryClaim,
    createClaimLostError,

    lockRecoveryClaim,
    renewRecoveryClaim,

    buildFailureDecision,
    inspectTerminalAuditPresence,

    finalizeRecoveryFailure,
    inspectRecoveryStatus,

    createAdminAuditRecoveryQueue,
    getAdminAuditRecoveryQueue
});
