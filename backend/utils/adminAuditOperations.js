
"use strict";

const { randomUUID } = require("node:crypto");

const { PaymentError } = require("./paymentValidation");

const { runTransaction } = require("./orderLifecycle");

const {
    OPERATION_TYPES,
    OPERATION_STATES,
    AUDIT_STATES,
    AUDIT_PHASES,
    AUDIT_ACTIONS,

    isPlainObject,
    validateAdminId,
    validateAuditAttemptId,
    validateAuditOrderId,
    validateOperationId,
    validateOperationIdentity,
    normalizeAuditMetadata

} = require("./adminAuditOperationState");


// ==================================================
// 1. DATABASE DEPENDENCY VALIDATION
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
// 2. SAFE OPERATION SERIALIZATION
// ==================================================

function serializeOperation(row) {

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

        operationType: row.operation_type,

        operationStatus: row.operation_status,

        auditStatus: row.audit_status,

        outcome: row.outcome ?? null,

        financialMutation:
            row.financial_mutation ?? null,

        requiresReview:
            row.requires_review === true,

        createdAt: row.created_at,

        updatedAt: row.updated_at,

        completedAt:
            row.completed_at ?? null

    });

}


// ==================================================
// 3. EXPLICIT DATABASE PROJECTION
// ==================================================

const OPERATION_COLUMNS = `

    operation_id,

    original_actor_admin_id::text
        AS original_actor_admin_id,

    payment_attempt_id::text
        AS payment_attempt_id,

    order_id,

    operation_type,

    operation_status,

    audit_status,

    outcome,

    financial_mutation,

    requires_review,

    created_at,

    updated_at,

    completed_at

`;


// ==================================================
// 4. REGISTRATION INPUT VALIDATION
// ==================================================

function validateRegistrationInput(input) {

    if (!isPlainObject(input)) {

        throw new PaymentError(
            "INVALID_AUDIT_REGISTRATION",
            "Invalid administrative operation registration.",
            400
        );

    }

    const identity = validateOperationIdentity({

        operationId:
            input.operationId === undefined
                ? randomUUID()
                : input.operationId,

        adminId: input.adminId,

        attemptId: input.attemptId,

        orderId: input.orderId

    });

    const metadata = normalizeAuditMetadata({

        ipAddress: input.ipAddress,

        userAgent: input.userAgent

    });

    return Object.freeze({

        ...identity,

        ...metadata

    });

}


// ==================================================
// 5. LOAD DURABLE OPERATION
// ==================================================

async function loadOperation(
    client,
    operationId,
    { forUpdate = false } = {}
) {

    const safeOperationId =
        validateOperationId(operationId);

    const result = await client.query(

        `
        SELECT
            ${OPERATION_COLUMNS}

        FROM public.admin_audit_operations

        WHERE operation_id = $1::uuid

        ${forUpdate ? "FOR UPDATE" : ""}
        `,

        [safeOperationId]

    );

    return result.rows[0] ?? null;

}


// ==================================================
// 6. OPERATION IDENTITY CONSISTENCY
// ==================================================

function assertMatchingOperation(row, identity) {

    if (

        row.operation_id !== identity.operationId ||

        String(row.original_actor_admin_id)
            !== identity.adminId ||

        String(row.payment_attempt_id)
            !== identity.attemptId ||

        row.order_id !== identity.orderId ||

        row.operation_type !== identity.operationType

    ) {

        throw new PaymentError(

            "ADMIN_AUDIT_OPERATION_CONFLICT",

            "The operation identifier belongs to a different administrative request.",

            409

        );

    }

}


// ==================================================
// 7. VERIFY ADMINISTRATOR AND PAYMENT ATTEMPT
// ==================================================

async function assertRegistrationContext(
    client,
    identity
) {

    // Authentication and permission checks remain
    // the responsibility of the calling service.
    //
    // This query validates database identity and
    // prevents registration against a missing actor.

    const administrator = await client.query(

        `
        SELECT id::text AS id

        FROM public.admins

        WHERE id = $1::bigint

        FOR KEY SHARE
        `,

        [identity.adminId]

    );

    if (administrator.rowCount !== 1) {

        throw new PaymentError(

            "ADMIN_AUDIT_ACTOR_NOT_FOUND",

            "Administrator was not found.",

            404

        );

    }


    // Verify the exact payment attempt and order
    // association using trusted database records.

    const attempt = await client.query(

        `
        SELECT

            id::text AS id,

            order_id

        FROM public.payment_attempts

        WHERE id = $1::bigint

          AND order_id = $2::integer

        FOR KEY SHARE
        `,

        [
            identity.attemptId,
            identity.orderId
        ]

    );

    if (attempt.rowCount !== 1) {

        throw new PaymentError(

            "ADMIN_AUDIT_ATTEMPT_NOT_FOUND",

            "Payment attempt was not found for the specified order.",

            404

        );

    }

}


// ==================================================
// 8. INSERT DURABLE ADMINISTRATIVE INTENT
// ==================================================

async function insertOperation(
    client,
    identity
) {

    const result = await client.query(

        `
        INSERT INTO public.admin_audit_operations (

            operation_id,

            actor_admin_id,

            original_actor_admin_id,

            payment_attempt_id,

            order_id,

            operation_type,

            operation_status,

            audit_status,

            ip_address,

            user_agent

        )

        VALUES (

            $1::uuid,

            $2::bigint,

            $2::bigint,

            $3::bigint,

            $4::integer,

            $5,

            $6,

            $7,

            $8::inet,

            $9

        )

        ON CONFLICT (operation_id)

        DO NOTHING

        RETURNING
            ${OPERATION_COLUMNS}
        `,

        [

            identity.operationId,

            identity.adminId,

            identity.attemptId,

            identity.orderId,

            OPERATION_TYPES.PAYMENT_RECONCILIATION,

            OPERATION_STATES.REQUESTED,

            AUDIT_STATES.PENDING,

            identity.ipAddress,

            identity.userAgent

        ]

    );

    return result.rows[0] ?? null;

}


// ==================================================
// 9. CREATE INITIAL AUDIT RECORD
// ==================================================

async function insertIntentAudit(
    client,
    identity
) {

    // Persist only explicitly permitted information.
    // Never include credentials or raw provider data.

    const details = {

        operationId: identity.operationId,

        adminId: identity.adminId,

        attemptId: identity.attemptId,

        orderId: identity.orderId,

        operationType: identity.operationType

    };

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

            $7

        )

        RETURNING id::text AS id
        `,

        [

            identity.adminId,

            AUDIT_ACTIONS.REQUESTED,

            JSON.stringify(details),

            identity.ipAddress,

            identity.userAgent,

            identity.operationId,

            AUDIT_PHASES.INTENT

        ]

    );

    if (result.rowCount !== 1) {

        throw new PaymentError(

            "ADMIN_AUDIT_INTENT_WRITE_FAILED",

            "Unable to persist administrative audit intent.",

            500

        );

    }

    return String(result.rows[0].id);

}


// ==================================================
// 10. VERIFY EXISTING INTENT AUDIT
// ==================================================

async function loadExistingIntentAudit(
    client,
    identity
) {

    const result = await client.query(

        `
        SELECT

            id::text AS id,

            actor_admin_id::text AS actor_admin_id,

            action,

            details

        FROM public.admin_audit_logs

        WHERE operation_id = $1::uuid

          AND operation_phase = $2
        `,

        [

            identity.operationId,

            AUDIT_PHASES.INTENT

        ]

    );

    if (result.rowCount !== 1) {

        throw new PaymentError(

            "ADMIN_AUDIT_INTENT_INCONSISTENT",

            "Durable administrative intent is incomplete.",

            500

        );

    }

    const row = result.rows[0];

    const details = row.details;

    if (

        row.action !== AUDIT_ACTIONS.REQUESTED ||

        (
            row.actor_admin_id !== null &&
            row.actor_admin_id !== identity.adminId
        ) ||

        !isPlainObject(details) ||

        details.operationId !== identity.operationId ||

        details.adminId !== identity.adminId ||

        details.attemptId !== identity.attemptId ||

        details.orderId !== identity.orderId ||

        details.operationType !== identity.operationType

    ) {

        throw new PaymentError(

            "ADMIN_AUDIT_INTENT_INCONSISTENT",

            "Durable administrative intent does not match the operation.",

            500

        );

    }

    return String(row.id);

}


// ==================================================
// 11. ADMINISTRATIVE OPERATION LEDGER FACTORY
// ==================================================

function createAdminAuditOperations({ pool } = {}) {

    validatePool(pool);


    // ==============================================
    // A. REGISTER ADMINISTRATIVE OPERATION
    // ==============================================

    async function registerOperation(input) {

        const identity =
            validateRegistrationInput(input);

        return runTransaction(

            pool,

            async client => {

                // First check whether the same operation
                // has already been registered.

                let existing = await loadOperation(

                    client,

                    identity.operationId

                );

                if (existing) {

                    assertMatchingOperation(
                        existing,
                        identity
                    );

                    const auditId =
                        await loadExistingIntentAudit(
                            client,
                            identity
                        );

                    return Object.freeze({

                        operation:
                            serializeOperation(existing),

                        auditId,

                        created: false,

                        replayed: true

                    });

                }


                // Validate trusted database references.

                await assertRegistrationContext(

                    client,

                    identity

                );


                // Register the operation.

                const inserted =
                    await insertOperation(

                        client,

                        identity

                    );


                // A concurrent request may have
                // registered the same UUID first.

                if (!inserted) {

                    existing = await loadOperation(

                        client,

                        identity.operationId

                    );

                    if (!existing) {

                        throw new PaymentError(

                            "ADMIN_AUDIT_REGISTRATION_INCONSISTENT",

                            "Unable to resolve administrative operation registration.",

                            500

                        );

                    }

                    assertMatchingOperation(
                        existing,
                        identity
                    );

                    const auditId =
                        await loadExistingIntentAudit(

                            client,

                            identity

                        );

                    return Object.freeze({

                        operation:
                            serializeOperation(existing),

                        auditId,

                        created: false,

                        replayed: true

                    });

                }


                // The intent audit is inserted inside
                // the same transaction as the ledger.

                const auditId =
                    await insertIntentAudit(

                        client,

                        identity

                    );


                return Object.freeze({

                    operation:
                        serializeOperation(inserted),

                    auditId,

                    created: true,

                    replayed: false

                });

            }

        );

    }


    // ==============================================
    // B. READ ADMINISTRATIVE OPERATION
    // ==============================================

    async function getOperation(operationId) {

        const safeOperationId =
            validateOperationId(operationId);

        const row = await loadOperation(

            pool,

            safeOperationId

        );

        return serializeOperation(row);

    }


    // ==============================================
    // C. READ OPERATION WITH IDENTITY PROTECTION
    // ==============================================

    async function getMatchingOperation(input) {

        const identity =
            validateOperationIdentity(input);

        const row = await loadOperation(

            pool,

            identity.operationId

        );

        if (!row) {
            return null;
        }

        assertMatchingOperation(
            row,
            identity
        );

        return serializeOperation(row);

    }


    return Object.freeze({

        registerOperation,

        getOperation,

        getMatchingOperation

    });

}


// ==================================================
// 12. LAZY RUNTIME INSTANCE
// ==================================================

let runtimeOperations = null;

function getAdminAuditOperations() {

    if (!runtimeOperations) {

        const pool = require("../config/db");

        runtimeOperations =
            createAdminAuditOperations({ pool });

    }

    return runtimeOperations;

}


// ==================================================
// 13. PUBLIC EXPORTS
// ==================================================

module.exports = Object.freeze({

    validateRegistrationInput,

    serializeOperation,

    createAdminAuditOperations,

    getAdminAuditOperations

});
