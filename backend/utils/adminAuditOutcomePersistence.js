
"use strict";

const { PaymentError } = require("./paymentValidation");

const { runTransaction } = require("./orderLifecycle");

const {
    OPERATION_STATES,
    AUDIT_STATES,
    isPlainObject,
    validateOutcomeEvidence,
    normalizeAuditErrorCode
} = require("./adminAuditOperationState");

const {
    validateExecutionFence,
    validateExpectedIdentity,
    lockExecutionFence
} = require("./adminAuditExecutionFence");


// ==================================================
// 1. DATABASE DEPENDENCY VALIDATION
// ==================================================

function validateClient(client) {

    if (
        !client ||
        typeof client.query !== "function"
    ) {
        throw new TypeError(
            "A valid transaction client is required."
        );
    }

    return client;

}


function validatePool(pool) {

    if (
        !pool ||
        typeof pool.connect !== "function" ||
        typeof pool.query !== "function"
    ) {
        throw new TypeError(
            "A valid database pool is required."
        );
    }

    return pool;

}


// ==================================================
// 2. EXPLICIT OUTCOME PROJECTION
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
// 3. SAFE OUTCOME SERIALIZATION
// ==================================================

function serializeRecordedOutcome(row) {

    if (!row) {
        return null;
    }

    return Object.freeze({

        operationId: row.operation_id,

        adminId: String(
            row.original_actor_admin_id
        ),

        attemptId: String(
            row.payment_attempt_id
        ),

        orderId: row.order_id,

        operationStatus: row.operation_status,

        auditStatus: row.audit_status,

        outcome: row.outcome ?? null,

        paymentState: row.payment_state ?? null,

        providerOrderId:
            row.provider_order_id ?? null,

        financialMutation:
            row.financial_mutation ?? null,

        requiresReview:
            row.requires_review === true,

        executionErrorCode:
            row.execution_error_code ?? null,

        outcomeRecordedAt:
            row.outcome_recorded_at ?? null,

        updatedAt: row.updated_at

    });

}


// ==================================================
// 4. BUILD VERIFIED OUTCOME DETAILS
// ==================================================

function buildOutcomeDetails(input) {

    const evidence =
        validateOutcomeEvidence(input);

    return Object.freeze({

        outcome: evidence.outcome,

        paymentState: evidence.paymentState,

        providerOrderId: evidence.providerOrderId,

        financialMutation:
            evidence.financialMutation,

        requiresReview:
            evidence.requiresReview

    });

}


// ==================================================
// 5. ASSERT PERSISTENCE RESULT
// ==================================================

function assertPersistenceResult(result) {

    if (
        !result ||
        result.rowCount !== 1 ||
        !result.rows?.[0]
    ) {

        throw new PaymentError(

            "ADMIN_AUDIT_OUTCOME_PERSISTENCE_FAILED",

            "Unable to persist administrative operation evidence.",

            409

        );

    }

    return serializeRecordedOutcome(
        result.rows[0]
    );

}


// ==================================================
// 6. RECORD VERIFIED OUTCOME IN TRANSACTION
// ==================================================
//
// IMPORTANT:
//
// The caller must use the same transaction client
// that performs the financial mutation.
//
// The execution fence must already have been locked
// before acquiring order and payment attempt locks.
//
// This function revalidates the execution fence
// before recording the terminal evidence.
//
// It does not commit or roll back the transaction.
//
// ==================================================

async function recordOutcomeInTransaction(

    client,

    fence,

    expectedIdentity,

    input

) {

    validateClient(client);

    const safeFence =
        validateExecutionFence(fence);

    const identity =
        validateExpectedIdentity(expectedIdentity);

    const evidence =
        validateOutcomeEvidence(input);

    const details =
        buildOutcomeDetails(evidence);


    // Recheck ownership inside the same transaction.

    await lockExecutionFence(

        client,

        safeFence,

        identity

    );


    // Persist immutable operation-specific evidence.

    const result = await client.query(

        `
        WITH outcome_time AS (

            SELECT clock_timestamp() AS recorded_at

        )

        UPDATE public.admin_audit_operations

        SET

            operation_status = 'outcome_recorded',

            outcome = $3,

            outcome_details = $4::jsonb,

            payment_state = $5,

            provider_order_id = $6,

            financial_mutation = $7::boolean,

            requires_review = $8::boolean,

            execution_error_code = NULL,

            execution_token = NULL,

            execution_lease_expires_at = NULL,

            outcome_recorded_at =
                outcome_time.recorded_at,

            updated_at =
                outcome_time.recorded_at

        FROM outcome_time

        WHERE operation_id = $1::uuid

          AND execution_token = $2::uuid

          AND operation_status = 'executing'

          AND audit_status = 'pending'

          AND execution_lease_expires_at
                > clock_timestamp()

          AND original_actor_admin_id = $9::bigint

          AND payment_attempt_id = $10::bigint

          AND order_id = $11::integer

        RETURNING
            ${OUTCOME_COLUMNS}
        `,

        [

            safeFence.operationId,

            safeFence.executionToken,

            evidence.outcome,

            JSON.stringify(details),

            evidence.paymentState,

            evidence.providerOrderId,

            evidence.financialMutation,

            evidence.requiresReview,

            identity.adminId,

            identity.attemptId,

            identity.orderId

        ]

    );

    return assertPersistenceResult(result);

}


// ==================================================
// 7. RECORD NON-MUTATING OUTCOME
// ==================================================
//
// Use only when trusted reconciliation logic has
// established that this operation performed no
// financial mutation.
//
// A committed financial mutation must never be
// recorded through this separate transaction.
//
// ==================================================

async function recordNonMutatingOutcome(

    pool,

    fence,

    expectedIdentity,

    input

) {

    validatePool(pool);

    const safeFence =
        validateExecutionFence(fence);

    const identity =
        validateExpectedIdentity(expectedIdentity);

    const evidence =
        validateOutcomeEvidence(input);


    if (evidence.financialMutation !== false) {

        throw new PaymentError(

            "ADMIN_AUDIT_ATOMIC_TRANSACTION_REQUIRED",

            "Financial mutation evidence requires the original transaction.",

            409

        );

    }


    return runTransaction(

        pool,

        async client => {

            return recordOutcomeInTransaction(

                client,

                safeFence,

                identity,

                evidence

            );

        }

    );

}


// ==================================================
// 8. BUILD TERMINAL ERROR EVIDENCE
// ==================================================

function buildTerminalErrorEvidence(input) {

    if (!isPlainObject(input)) {

        throw new PaymentError(

            "INVALID_ADMIN_AUDIT_ERROR_EVIDENCE",

            "Invalid administrative error evidence.",

            400

        );

    }

    const status = input.operationStatus;

    if (

        status !== OPERATION_STATES.FAILED &&

        status !== OPERATION_STATES.OUTCOME_UNKNOWN

    ) {

        throw new PaymentError(

            "INVALID_ADMIN_AUDIT_ERROR_STATE",

            "Invalid terminal administrative error state.",

            400

        );

    }


    const unknown = (

        status === OPERATION_STATES.OUTCOME_UNKNOWN

    );


    // A failed outcome requires affirmative evidence
    // that no financial mutation committed.
    //
    // This assertion must come from trusted internal
    // transaction handling, never an HTTP request.

    if (

        !unknown &&

        input.noMutationConfirmed !== true

    ) {

        throw new PaymentError(

            "ADMIN_AUDIT_FAILURE_NOT_CONFIRMED",

            "Financial mutation absence has not been confirmed.",

            409

        );

    }


    // An uncertain database commit must not be
    // classified as a confirmed failure.

    if (

        !unknown &&

        input.errorCode === "DATABASE_COMMIT_UNCERTAIN"

    ) {

        throw new PaymentError(

            "ADMIN_AUDIT_UNCERTAIN_COMMIT",

            "An uncertain commit requires outcome recovery.",

            409

        );

    }


    return Object.freeze({

        operationStatus: status,

        errorCode: normalizeAuditErrorCode(

            input.errorCode,

            unknown

                ? "ADMIN_AUDIT_OUTCOME_UNKNOWN"

                : "ADMIN_AUDIT_OPERATION_FAILED"

        ),

        financialMutation:

            unknown ? null : false,

        requiresReview:

            unknown || input.requiresReview === true

    });

}


// ==================================================
// 9. RECORD TERMINAL ERROR IN TRANSACTION
// ==================================================
//
// Only use this function after the financial
// execution path has stopped.
//
// Do not mark an uncertain operation as failed.
//
// If the original financial transaction committed
// its outcome, the execution fence will no longer
// be active and this update will be rejected.
//
// ==================================================

async function recordTerminalErrorInTransaction(

    client,

    fence,

    expectedIdentity,

    input

) {

    validateClient(client);

    const safeFence =
        validateExecutionFence(fence);

    const identity =
        validateExpectedIdentity(expectedIdentity);

    const evidence =
        buildTerminalErrorEvidence(input);


    await lockExecutionFence(

        client,

        safeFence,

        identity

    );


    const details = {

        operationStatus:
            evidence.operationStatus,

        errorCode:
            evidence.errorCode,

        financialMutation:
            evidence.financialMutation,

        requiresReview:
            evidence.requiresReview

    };


    const result = await client.query(

        `
        WITH outcome_time AS (

            SELECT clock_timestamp() AS recorded_at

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
                outcome_time.recorded_at,

            updated_at =
                outcome_time.recorded_at

        FROM outcome_time

        WHERE operation_id = $1::uuid

          AND execution_token = $2::uuid

          AND operation_status = 'executing'

          AND audit_status = 'pending'

          AND execution_lease_expires_at
                > clock_timestamp()

          AND original_actor_admin_id = $8::bigint

          AND payment_attempt_id = $9::bigint

          AND order_id = $10::integer

        RETURNING
            ${OUTCOME_COLUMNS}
        `,

        [

            safeFence.operationId,

            safeFence.executionToken,

            evidence.operationStatus,

            JSON.stringify(details),

            evidence.financialMutation,

            evidence.requiresReview,

            evidence.errorCode,

            identity.adminId,

            identity.attemptId,

            identity.orderId

        ]

    );

    return assertPersistenceResult(result);

}


// ==================================================
// 10. RECORD TERMINAL ERROR
// ==================================================

async function recordTerminalError(

    pool,

    fence,

    expectedIdentity,

    input

) {

    validatePool(pool);

    const safeFence =
        validateExecutionFence(fence);

    const identity =
        validateExpectedIdentity(expectedIdentity);

    // Validate before acquiring a database connection.

    buildTerminalErrorEvidence(input);


    return runTransaction(

        pool,

        async client => {

            return recordTerminalErrorInTransaction(

                client,

                safeFence,

                identity,

                input

            );

        }

    );

}


// ==================================================
// 11. READ DURABLE OUTCOME
// ==================================================

async function getRecordedOutcome(

    pool,

    operationIdentity

) {

    validatePool(pool);

    if (!isPlainObject(operationIdentity)) {

        throw new PaymentError(

            "INVALID_ADMIN_AUDIT_OPERATION",

            "Invalid administrative operation identity.",

            400

        );

    }

    const {
        validateOperationId
    } = require("./adminAuditOperationState");

    const operationId = validateOperationId(

        operationIdentity.operationId

    );

    const identity =
        validateExpectedIdentity(operationIdentity);


    const result = await pool.query(

        `
        SELECT

            ${OUTCOME_COLUMNS}

        FROM public.admin_audit_operations

        WHERE operation_id = $1::uuid

          AND original_actor_admin_id = $2::bigint

          AND payment_attempt_id = $3::bigint

          AND order_id = $4::integer
        `,

        [

            operationId,

            identity.adminId,

            identity.attemptId,

            identity.orderId

        ]

    );

    if (result.rowCount !== 1) {

        return null;

    }

    return serializeRecordedOutcome(
        result.rows[0]
    );

}


// ==================================================
// 12. AUDIT DELIVERY READINESS
// ==================================================

function isOutcomeReadyForAudit(result) {

    if (!isPlainObject(result)) {

        return false;

    }

    const terminal = [

        OPERATION_STATES.OUTCOME_RECORDED,

        OPERATION_STATES.OUTCOME_UNKNOWN,

        OPERATION_STATES.FAILED

    ].includes(result.operationStatus);


    return (

        terminal &&

        result.outcomeRecordedAt != null &&

        result.auditStatus === AUDIT_STATES.PENDING

    );

}


// ==================================================
// 13. PUBLIC EXPORTS
// ==================================================

module.exports = Object.freeze({

    serializeRecordedOutcome,

    buildOutcomeDetails,

    buildTerminalErrorEvidence,

    recordOutcomeInTransaction,

    recordNonMutatingOutcome,

    recordTerminalErrorInTransaction,

    recordTerminalError,

    getRecordedOutcome,

    isOutcomeReadyForAudit

});
