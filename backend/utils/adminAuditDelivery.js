
"use strict";

const { isDeepStrictEqual } = require("node:util");

const { runTransaction } = require("./orderLifecycle");
const { PaymentError } = require("./paymentValidation");

const {
    OPERATION_STATES,
    AUDIT_STATES,
    AUDIT_ACTIONS,
    AUDIT_PHASES,
    validateOperationId,
    validateAdminId,
    validateAuditAttemptId,
    validateAuditOrderId,
    validateOutcomeEvidence,
    getTerminalAuditAction,
    normalizeAuditErrorCode
} = require("./adminAuditOperationState");

const {
    RECOVERY_OUTCOMES,
    RECOVERY_ERROR_CODES,
    validateRecoveryOptions,
    validateRecoveryClaim,
    assertTerminalOperationState,
    hasExhaustedRecoveryAttempts
} = require("./adminAuditRecoveryState");

const {
    lockRecoveryClaim,
    createClaimLostError
} = require("./adminAuditRecoveryQueue");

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
            "A valid administrative audit delivery pool is required."
        );
    }

    return pool;
}

// ==================================================
// 2. DELIVERY ERRORS
// ==================================================

function createEvidenceError(
    code = RECOVERY_ERROR_CODES.EVIDENCE_INCONSISTENT
) {
    return new PaymentError(
        code,
        "Administrative audit evidence is inconsistent.",
        409
    );
}

// ==================================================
// 3. IMMUTABLE OPERATION IDENTITY
// ==================================================

function buildOperationIdentity(row) {
    if (!row || typeof row !== "object") {
        throw createEvidenceError();
    }

    const identity = {
        operationId:
            validateOperationId(row.operation_id),

        adminId:
            validateAdminId(row.original_actor_admin_id),

        attemptId:
            validateAuditAttemptId(row.payment_attempt_id),

        orderId:
            validateAuditOrderId(row.order_id),

        operationType:
            row.operation_type
    };

    if (
        identity.operationType !==
        "payment_reconciliation"
    ) {
        throw createEvidenceError();
    }

    if (
        row.actor_admin_id !== null &&
        row.actor_admin_id !== undefined &&
        validateAdminId(row.actor_admin_id) !==
            identity.adminId
    ) {
        throw createEvidenceError();
    }

    return Object.freeze(identity);
}

// ==================================================
// 4. CANONICAL INTENT AUDIT EVIDENCE
// ==================================================

function buildIntentAuditDetails(row) {
    const identity = buildOperationIdentity(row);

    return Object.freeze({
        operationId: identity.operationId,
        adminId: identity.adminId,
        attemptId: identity.attemptId,
        orderId: identity.orderId,
        operationType: identity.operationType
    });
}

// ==================================================
// 5. CANONICAL TERMINAL AUDIT EVIDENCE
// ==================================================
//
// Financial evidence is derived from the ledger.
//
// Arbitrary outcome_details fields are deliberately
// excluded from the delivered audit record.
//
// ==================================================

function buildTerminalAuditDetails(row) {
    const identity = buildOperationIdentity(row);

    const operationStatus =
        assertTerminalOperationState(
            row.operation_status
        );

    if (
        row.outcome_recorded_at == null ||
        !Number.isFinite(
            new Date(row.outcome_recorded_at).getTime()
        )
    ) {
        throw createEvidenceError();
    }

    if (typeof row.requires_review !== "boolean") {
        throw createEvidenceError();
    }

    const details = {
        ...identity,

        operationStatus,

        outcome: null,

        paymentState: null,

        providerOrderId: null,

        financialMutation: null,

        requiresReview: row.requires_review,

        errorCode: null,

        outcomeRecordedAt:
            new Date(
                row.outcome_recorded_at
            ).toISOString()
    };

    // ----------------------------------------------
    // A. Successfully recorded financial outcome
    // ----------------------------------------------

    if (
        operationStatus ===
        OPERATION_STATES.OUTCOME_RECORDED
    ) {
        const evidence = validateOutcomeEvidence({
            outcome: row.outcome,

            paymentState: row.payment_state,

            providerOrderId: row.provider_order_id,

            financialMutation: row.financial_mutation,

            requiresReview: row.requires_review
        });

        if (row.execution_error_code !== null) {
            throw createEvidenceError();
        }

        return Object.freeze({
            ...details,

            outcome: evidence.outcome,

            paymentState: evidence.paymentState,

            providerOrderId: evidence.providerOrderId,

            financialMutation:
                evidence.financialMutation,

            requiresReview:
                evidence.requiresReview
        });
    }

    // ----------------------------------------------
    // B. Failed or uncertain execution
    // ----------------------------------------------

    if (
        row.outcome !== null ||
        row.payment_state !== null ||
        row.provider_order_id !== null
    ) {
        throw createEvidenceError();
    }

    const errorCode = normalizeAuditErrorCode(
        row.execution_error_code,
        RECOVERY_ERROR_CODES.EVIDENCE_INCONSISTENT
    );

    if (
        typeof row.execution_error_code !== "string" ||
        errorCode !== row.execution_error_code
    ) {
        throw createEvidenceError();
    }

    if (
        operationStatus ===
        OPERATION_STATES.FAILED
    ) {
        if (
            row.financial_mutation !== false ||
            errorCode ===
                RECOVERY_ERROR_CODES.COMMIT_UNCERTAIN
        ) {
            throw createEvidenceError();
        }

        return Object.freeze({
            ...details,

            financialMutation: false,

            errorCode
        });
    }

    if (
        operationStatus ===
        OPERATION_STATES.OUTCOME_UNKNOWN
    ) {
        if (
            row.financial_mutation !== null ||
            row.requires_review !== true
        ) {
            throw createEvidenceError();
        }

        return Object.freeze({
            ...details,

            financialMutation: null,

            requiresReview: true,

            errorCode
        });
    }

    throw createEvidenceError();
}

// ==================================================
// 6. BUILD EXPECTED AUDIT RECORD
// ==================================================

function buildExpectedAuditRecord(row, phase) {
    const identity = buildOperationIdentity(row);

    let action;
    let details;

    if (phase === AUDIT_PHASES.INTENT) {
        action = AUDIT_ACTIONS.REQUESTED;

        details = buildIntentAuditDetails(row);
    } else if (phase === AUDIT_PHASES.TERMINAL) {
        action = getTerminalAuditAction(
            row.operation_status
        );

        details = buildTerminalAuditDetails(row);
    } else {
        throw new TypeError(
            "Invalid administrative audit phase."
        );
    }

    return Object.freeze({
        operationId: identity.operationId,

        originalAdminId: identity.adminId,

        actorAdminId:
            row.actor_admin_id == null
                ? null
                : validateAdminId(row.actor_admin_id),

        targetAdminId: null,

        phase,

        action,

        details,

        ipAddress: row.ip_address ?? null,

        userAgent: row.user_agent ?? null
    });
}

// ==================================================
// 7. VERIFY EXISTING AUDIT RECORD
// ==================================================
//
// Deleted administrator references may become NULL.
//
// Original administrator identity must remain
// preserved inside the immutable JSON evidence.
//
// ==================================================

function assertAuditRecordMatches(
    actual,
    expected
) {
    if (!actual || typeof actual !== "object") {
        throw createEvidenceError();
    }

    const actorMatches =
        expected.actorAdminId === null
            ? actual.actor_admin_id === null
            : actual.actor_admin_id ===
                expected.actorAdminId;

    if (
        actual.operation_id !== expected.operationId ||

        actual.operation_phase !== expected.phase ||

        actual.action !== expected.action ||

        !actorMatches ||

        actual.target_admin_id !== null ||

        actual.metadata_matches !== true ||

        !isDeepStrictEqual(
            actual.details,
            expected.details
        )
    ) {
        throw createEvidenceError(
            expected.phase === AUDIT_PHASES.TERMINAL

                ? RECOVERY_ERROR_CODES.TERMINAL_CONFLICT

                : RECOVERY_ERROR_CODES.EVIDENCE_INCONSISTENT
        );
    }

    return true;
}

// ==================================================
// 8. LOAD EXISTING AUDIT RECORD
// ==================================================
//
// PostgreSQL compares INET values directly to avoid
// IPv4/IPv6 textual representation differences.
//
// ==================================================

async function loadAuditRecord(
    client,
    expected
) {
    const result = await client.query(
        `
        SELECT
            id::text AS id,

            operation_id,

            operation_phase,

            actor_admin_id::text
                AS actor_admin_id,

            target_admin_id::text
                AS target_admin_id,

            action,

            details,

            (
                ip_address IS NOT DISTINCT FROM
                    $3::inet

                AND user_agent IS NOT DISTINCT FROM
                    $4::text
            ) AS metadata_matches

        FROM public.admin_audit_logs

        WHERE operation_id = $1::uuid

          AND operation_phase = $2

        LIMIT 2

        FOR UPDATE
        `,
        [
            expected.operationId,
            expected.phase,
            expected.ipAddress,
            expected.userAgent
        ]
    );

    if (result.rows.length > 1) {
        throw createEvidenceError(
            RECOVERY_ERROR_CODES.TERMINAL_CONFLICT
        );
    }

    return result.rows[0] ?? null;
}

// ==================================================
// 9. VERIFY DURABLE INTENT
// ==================================================

async function verifyIntentAudit(client, row) {
    const expected = buildExpectedAuditRecord(
        row,
        AUDIT_PHASES.INTENT
    );

    const existing = await loadAuditRecord(
        client,
        expected
    );

    if (!existing) {
        throw createEvidenceError(
            RECOVERY_ERROR_CODES.INTENT_MISSING
        );
    }

    assertAuditRecordMatches(
        existing,
        expected
    );

    return existing.id;
}

// ==================================================
// 10. INSERT TERMINAL AUDIT RECORD
// ==================================================
//
// The partial unique index guarantees a maximum of
// one terminal audit record per operation.
//
// An existing record is never overwritten.
//
// ==================================================

async function insertTerminalAudit(
    client,
    expected
) {
    if (
        expected.phase !== AUDIT_PHASES.TERMINAL
    ) {
        throw createEvidenceError();
    }

    const result = await client.query(
        `
        INSERT INTO public.admin_audit_logs (
            actor_admin_id,
            action,
            target_admin_id,
            details,
            ip_address,
            user_agent,
            operation_id,
            operation_phase
        )

        VALUES (
            $1::bigint,
            $2,
            NULL,
            $3::jsonb,
            $4::inet,
            $5,
            $6::uuid,
            'terminal'
        )

        ON CONFLICT (
            operation_id,
            operation_phase
        )

        WHERE operation_id IS NOT NULL

        DO NOTHING

        RETURNING id::text AS id
        `,
        [
            expected.actorAdminId,

            expected.action,

            JSON.stringify(expected.details),

            expected.ipAddress,

            expected.userAgent,

            expected.operationId
        ]
    );

    if (result.rowCount > 1) {
        throw createEvidenceError(
            RECOVERY_ERROR_CODES.TERMINAL_CONFLICT
        );
    }

    return Object.freeze({
        inserted: result.rowCount === 1,

        auditId:
            result.rows[0]?.id ?? null
    });
}

// ==================================================
// 11. MARK AUDIT AS RECORDED
// ==================================================
//
// Must execute inside the same transaction as audit
// insertion and exact evidence verification.
//
// ==================================================

async function markAuditRecorded(
    client,
    input
) {
    const claim = validateRecoveryClaim(input);

    const result = await client.query(
        `
        WITH delivery_time AS (
            SELECT clock_timestamp() AS delivered_at
        )

        UPDATE public.admin_audit_operations

        SET
            audit_status = 'recorded',

            claim_token = NULL,

            claimed_at = NULL,

            lease_expires_at = NULL,

            next_retry_at = NULL,

            last_error_code = NULL,

            completed_at =
                delivery_time.delivered_at,

            updated_at =
                delivery_time.delivered_at

        FROM delivery_time

        WHERE operation_id = $1::uuid

          AND claim_token = $2::uuid

          AND audit_status = 'processing'

          AND operation_status IN (
              'outcome_recorded',
              'outcome_unknown',
              'failed'
          )

          AND lease_expires_at >
              clock_timestamp()

          AND EXISTS (
              SELECT 1

              FROM public.admin_audit_logs

              WHERE operation_id = $1::uuid

                AND operation_phase = 'terminal'
          )

        RETURNING
            operation_id,

            audit_status,

            completed_at
        `,
        [
            claim.operationId,
            claim.claimToken
        ]
    );

    if (result.rowCount !== 1) {
        throw createClaimLostError();
    }

    return result.rows[0];
}

// ==================================================
// 12. QUARANTINE CONFLICTING AUDIT EVIDENCE
// ==================================================
//
// Preserves the original financial outcome and all
// existing audit records.
//
// Only the audit delivery state is changed.
//
// ==================================================

async function markAuditReviewRequired(
    client,
    input,
    errorCode
) {
    const claim = validateRecoveryClaim(input);

    const code = normalizeAuditErrorCode(
        errorCode,
        RECOVERY_ERROR_CODES.EVIDENCE_INCONSISTENT
    );

    const result = await client.query(
        `
        UPDATE public.admin_audit_operations

        SET
            audit_status = 'review_required',

            claim_token = NULL,

            claimed_at = NULL,

            lease_expires_at = NULL,

            next_retry_at = NULL,

            last_error_code = $3,

            updated_at = clock_timestamp()

        WHERE operation_id = $1::uuid

          AND claim_token = $2::uuid

          AND audit_status = 'processing'

          AND lease_expires_at >
              clock_timestamp()

        RETURNING
            operation_id,

            audit_status,

            last_error_code
        `,
        [
            claim.operationId,
            claim.claimToken,
            code
        ]
    );

    if (result.rowCount !== 1) {
        throw createClaimLostError();
    }

    return Object.freeze({
        operationId: claim.operationId,

        outcome: RECOVERY_OUTCOMES.REVIEW_REQUIRED,

        auditStatus: AUDIT_STATES.REVIEW_REQUIRED,

        errorCode: code,

        auditId: null,

        inserted: false
    });
}

// ==================================================
// 13. INSPECTION-ONLY DECISION
// ==================================================
//
// The persisted recovery counter is authoritative.
//
// Until a durable claim-mode field is introduced,
// the final configured attempt is conservatively
// reserved for evidence inspection.
//
// Caller-supplied flags cannot bypass this rule.
//
// ==================================================

function requiresInspectionOnly(
    row,
    options = {}
) {
    const config = validateRecoveryOptions(options);

    return hasExhaustedRecoveryAttempts(
        row.recovery_attempts,
        config
    );
}

// ==================================================
// 14. PERMANENT EVIDENCE ERROR CLASSIFICATION
// ==================================================

function isPermanentEvidenceError(error) {
    return [
        RECOVERY_ERROR_CODES.EVIDENCE_INCONSISTENT,

        RECOVERY_ERROR_CODES.INTENT_MISSING,

        RECOVERY_ERROR_CODES.TERMINAL_CONFLICT
    ].includes(error?.code);
}

// ==================================================
// 15. ATOMIC TERMINAL AUDIT DELIVERY
// ==================================================

async function deliverTerminalAudit(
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
            // --------------------------------------
            // A. Lock and validate current ownership
            // --------------------------------------

            const row = await lockRecoveryClaim(
                client,
                claim
            );

            let expected;
            let existing;

            // --------------------------------------
            // B. Verify existing immutable evidence
            // --------------------------------------

            try {
                expected = buildExpectedAuditRecord(
                    row,
                    AUDIT_PHASES.TERMINAL
                );

                await verifyIntentAudit(
                    client,
                    row
                );

                existing = await loadAuditRecord(
                    client,
                    expected
                );

                if (existing) {
                    assertAuditRecordMatches(
                        existing,
                        expected
                    );
                }
            } catch (error) {
                if (
                    isPermanentEvidenceError(error)
                ) {
                    return markAuditReviewRequired(
                        client,
                        claim,
                        error.code
                    );
                }

                throw error;
            }

            // --------------------------------------
            // C. Existing terminal audit
            // --------------------------------------

            if (existing) {
                const completed =
                    await markAuditRecorded(
                        client,
                        claim
                    );

                return Object.freeze({
                    operationId: claim.operationId,

                    outcome:
                        RECOVERY_OUTCOMES.ALREADY_RECORDED,

                    auditStatus:
                        AUDIT_STATES.RECORDED,

                    auditId: existing.id,

                    inserted: false,

                    completedAt:
                        completed.completed_at
                });
            }

            // --------------------------------------
            // D. Exhausted recovery budget
            // --------------------------------------

            if (
                requiresInspectionOnly(
                    row,
                    config
                )
            ) {
                return markAuditReviewRequired(
                    client,
                    claim,

                    RECOVERY_ERROR_CODES
                        .ATTEMPTS_EXHAUSTED
                );
            }

            // --------------------------------------
            // E. Insert missing terminal audit
            // --------------------------------------

            const insertion =
                await insertTerminalAudit(
                    client,
                    expected
                );

            // --------------------------------------
            // F. Verify exact stored evidence
            // --------------------------------------

            const stored = await loadAuditRecord(
                client,
                expected
            );

            if (!stored) {
                throw createEvidenceError();
            }

            // Do not catch this error inside the
            // transaction. Any new insertion must
            // roll back if verification fails.

            assertAuditRecordMatches(
                stored,
                expected
            );

            if (
                insertion.inserted &&
                insertion.auditId !== stored.id
            ) {
                throw createEvidenceError(
                    RECOVERY_ERROR_CODES
                        .TERMINAL_CONFLICT
                );
            }

            // --------------------------------------
            // G. Atomic delivery finalization
            // --------------------------------------

            const completed =
                await markAuditRecorded(
                    client,
                    claim
                );

            return Object.freeze({
                operationId: claim.operationId,

                outcome:
                    insertion.inserted

                        ? RECOVERY_OUTCOMES.RECORDED

                        : RECOVERY_OUTCOMES
                            .ALREADY_RECORDED,

                auditStatus:
                    AUDIT_STATES.RECORDED,

                auditId: stored.id,

                inserted: insertion.inserted,

                completedAt:
                    completed.completed_at
            });
        }
    );
}

// ==================================================
// 16. DELIVERY SERVICE FACTORY
// ==================================================

function createAdminAuditDelivery({
    pool,
    options = {}
} = {}) {
    validatePool(pool);

    const config = validateRecoveryOptions(options);

    function deliver(claim) {
        return deliverTerminalAudit(
            pool,
            claim,
            config
        );
    }

    function getConfiguration() {
        return config;
    }

    return Object.freeze({
        deliver,
        getConfiguration
    });
}

// ==================================================
// 17. LAZY RUNTIME INSTANCE
// ==================================================

let runtimeDelivery = null;

function getAdminAuditDelivery() {
    if (!runtimeDelivery) {
        const pool = require("../config/db");

        runtimeDelivery =
            createAdminAuditDelivery({
                pool
            });
    }

    return runtimeDelivery;
}

// ==================================================
// 18. PUBLIC EXPORTS
// ==================================================

module.exports = Object.freeze({
    buildOperationIdentity,

    buildIntentAuditDetails,

    buildTerminalAuditDetails,

    buildExpectedAuditRecord,

    assertAuditRecordMatches,

    requiresInspectionOnly,

    isPermanentEvidenceError,

    deliverTerminalAudit,

    createAdminAuditDelivery,

    getAdminAuditDelivery
});
