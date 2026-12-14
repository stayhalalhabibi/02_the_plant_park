
"use strict";

const { randomUUID } = require("node:crypto");

const { PaymentError } = require("./paymentValidation");

const { runTransaction } = require("./orderLifecycle");

const {
    OPERATION_STATES,
    isPlainObject,
    validateOperationIdentity,
    validateOperationId,
    validateExecutionToken,
    validateExecutionLeaseSeconds,
    validateAdminId,
    validateAuditAttemptId,
    validateAuditOrderId,
    isTerminalOperationState
} = require("./adminAuditOperationState");


// ==================================================
// 1. EXECUTION OUTCOMES
// ==================================================

const EXECUTION_OUTCOMES = Object.freeze({

    ACQUIRED: "acquired",

    ALREADY_EXECUTING: "already_executing",

    EXECUTION_EXPIRED: "execution_expired",

    ALREADY_TERMINAL: "already_terminal"

});


// ==================================================
// 2. DATABASE DEPENDENCY VALIDATION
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
// 3. EXECUTION FENCE VALIDATION
// ==================================================

function validateExecutionFence(input) {

    if (!isPlainObject(input)) {

        throw new PaymentError(
            "INVALID_ADMIN_AUDIT_FENCE",
            "Invalid administrative execution fence.",
            400
        );

    }

    return Object.freeze({

        operationId:
            validateOperationId(input.operationId),

        executionToken:
            validateExecutionToken(input.executionToken)

    });

}


// ==================================================
// 4. EXPECTED FINANCIAL IDENTITY
// ==================================================

function validateExpectedIdentity(input) {

    if (!isPlainObject(input)) {

        throw new PaymentError(
            "INVALID_ADMIN_AUDIT_IDENTITY",
            "Invalid administrative execution identity.",
            400
        );

    }

    return Object.freeze({

        adminId:
            validateAdminId(input.adminId),

        attemptId:
            validateAuditAttemptId(input.attemptId),

        orderId:
            validateAuditOrderId(input.orderId)

    });

}


// ==================================================
// 5. SAFE EXECUTION CLAIM SERIALIZATION
// ==================================================

function serializeExecutionClaim(row) {

    return Object.freeze({

        operationId: row.operation_id,

        adminId: String(
            row.original_actor_admin_id
        ),

        attemptId: String(
            row.payment_attempt_id
        ),

        orderId: row.order_id,

        executionToken: row.execution_token,

        operationStatus: row.operation_status,

        executionStartedAt:
            row.execution_started_at,

        executionLeaseExpiresAt:
            row.execution_lease_expires_at

    });

}


// ==================================================
// 6. CLAIM PROJECTION
// ==================================================

const CLAIM_COLUMNS = `

    operation_id,

    original_actor_admin_id::text
        AS original_actor_admin_id,

    payment_attempt_id::text
        AS payment_attempt_id,

    order_id,

    operation_status,

    execution_token,

    execution_started_at,

    execution_lease_expires_at

`;


// ==================================================
// 7. IDENTITY PROTECTION
// ==================================================

function assertExecutionIdentity(row, expected) {

    const identity =
        validateExpectedIdentity(expected);

    if (

        String(row.original_actor_admin_id)
            !== identity.adminId ||

        String(row.payment_attempt_id)
            !== identity.attemptId ||

        row.order_id !== identity.orderId

    ) {

        throw new PaymentError(
            "ADMIN_AUDIT_EXECUTION_IDENTITY_MISMATCH",
            "Administrative execution identity mismatch.",
            409
        );

    }

    return true;
}


// ==================================================
// 8. ACQUIRE EXECUTION OWNERSHIP
// ==================================================

async function acquireExecution(
    pool,
    input,
    options = {}
) {

    validatePool(pool);

    const identity =
        validateOperationIdentity(input);

    const leaseSeconds =
        validateExecutionLeaseSeconds(
            options.leaseSeconds
        );

    const executionToken = randomUUID();

    return runTransaction(pool, async client => {

        // Lock the durable operation before examining
        // or changing its execution state.

        const result = await client.query(

            `
            SELECT

                ${CLAIM_COLUMNS},

                (
                    execution_lease_expires_at
                    > clock_timestamp()
                ) AS lease_active

            FROM public.admin_audit_operations

            WHERE operation_id = $1::uuid

            FOR UPDATE
            `,

            [identity.operationId]

        );

        if (result.rowCount !== 1) {

            throw new PaymentError(
                "ADMIN_AUDIT_OPERATION_NOT_FOUND",
                "Administrative operation was not found.",
                404
            );

        }

        const row = result.rows[0];

        assertExecutionIdentity(row, identity);


        // Terminal operations are never executed again.

        if (
            isTerminalOperationState(
                row.operation_status
            )
        ) {

            return Object.freeze({

                acquired: false,

                outcome:
                    EXECUTION_OUTCOMES.ALREADY_TERMINAL,

                operationId: identity.operationId,

                operationStatus: row.operation_status

            });

        }


        // An expired execution is not reclaimed.
        // Audit recovery must resolve its evidence.

        if (
            row.operation_status ===
                OPERATION_STATES.EXECUTING
        ) {

            return Object.freeze({

                acquired: false,

                outcome: row.lease_active === true

                    ? EXECUTION_OUTCOMES.ALREADY_EXECUTING

                    : EXECUTION_OUTCOMES.EXECUTION_EXPIRED,

                operationId: identity.operationId,

                operationStatus: row.operation_status

            });

        }


        if (
            row.operation_status !==
                OPERATION_STATES.REQUESTED
        ) {

            throw new PaymentError(
                "INVALID_ADMIN_AUDIT_EXECUTION_STATE",
                "Administrative operation cannot be executed.",
                409
            );

        }


        // Claim the operation using database time.

        const claimed = await client.query(

            `
            WITH execution_time AS (

                SELECT clock_timestamp() AS started_at

            )

            UPDATE public.admin_audit_operations

            SET

                operation_status = 'executing',

                execution_token = $2::uuid,

                execution_started_at =
                    execution_time.started_at,

                execution_lease_expires_at =
                    execution_time.started_at
                    + ($3::integer * INTERVAL '1 second'),

                updated_at =
                    execution_time.started_at

            FROM execution_time

            WHERE operation_id = $1::uuid

              AND operation_status = 'requested'

              AND execution_token IS NULL

              AND audit_status = 'pending'

            RETURNING
                ${CLAIM_COLUMNS}
            `,

            [

                identity.operationId,

                executionToken,

                leaseSeconds

            ]

        );

        if (claimed.rowCount !== 1) {

            throw new PaymentError(
                "ADMIN_AUDIT_EXECUTION_CLAIM_FAILED",
                "Unable to acquire administrative execution.",
                409
            );

        }

        return Object.freeze({

            acquired: true,

            outcome: EXECUTION_OUTCOMES.ACQUIRED,

            claim: serializeExecutionClaim(
                claimed.rows[0]
            )

        });

    });

}


// ==================================================
// 9. LOCK ACTIVE EXECUTION FENCE
// ==================================================
//
// IMPORTANT:
// The caller must supply the same transaction client
// that will perform the financial mutation.
//
// Lock order:
// Administrative operation -> Order -> Payment attempt.
//
// ==================================================

async function lockExecutionFence(
    client,
    fence,
    expectedIdentity
) {

    validateClient(client);

    const safeFence =
        validateExecutionFence(fence);

    const identity =
        validateExpectedIdentity(expectedIdentity);

    const result = await client.query(

        `
        SELECT

            ${CLAIM_COLUMNS}

        FROM public.admin_audit_operations

        WHERE operation_id = $1::uuid

          AND execution_token = $2::uuid

          AND operation_status = 'executing'

          AND audit_status = 'pending'

          AND execution_lease_expires_at
                > clock_timestamp()

        FOR UPDATE
        `,

        [

            safeFence.operationId,

            safeFence.executionToken

        ]

    );

    if (result.rowCount !== 1) {

        throw new PaymentError(
            "ADMIN_AUDIT_EXECUTION_FENCE_LOST",
            "Administrative execution ownership was lost.",
            409
        );

    }

    const row = result.rows[0];

    assertExecutionIdentity(row, identity);

    return serializeExecutionClaim(row);

}


// ==================================================
// 10. ASSERT ACTIVE EXECUTION
// ==================================================

async function assertExecutionFenceActive(
    client,
    fence,
    expectedIdentity
) {

    await lockExecutionFence(

        client,

        fence,

        expectedIdentity

    );

    return true;

}


// ==================================================
// 11. RENEW ACTIVE EXECUTION LEASE
// ==================================================
//
// An expired lease cannot be renewed.
// Terminal operations cannot be reopened.
//
// ==================================================

async function renewExecution(
    pool,
    fence,
    expectedIdentity,
    options = {}
) {

    validatePool(pool);

    const safeFence =
        validateExecutionFence(fence);

    const identity =
        validateExpectedIdentity(expectedIdentity);

    const leaseSeconds =
        validateExecutionLeaseSeconds(
            options.leaseSeconds
        );

    return runTransaction(pool, async client => {

        await lockExecutionFence(

            client,

            safeFence,

            identity

        );

        const result = await client.query(

            `
            UPDATE public.admin_audit_operations

            SET

                execution_lease_expires_at = GREATEST(

                    execution_lease_expires_at,

                    clock_timestamp()
                    + ($3::integer * INTERVAL '1 second')

                ),

                updated_at = clock_timestamp()

            WHERE operation_id = $1::uuid

              AND execution_token = $2::uuid

              AND operation_status = 'executing'

              AND audit_status = 'pending'

              AND execution_lease_expires_at
                    > clock_timestamp()

            RETURNING
                ${CLAIM_COLUMNS}
            `,

            [

                safeFence.operationId,

                safeFence.executionToken,

                leaseSeconds

            ]

        );

        if (result.rowCount !== 1) {

            throw new PaymentError(
                "ADMIN_AUDIT_EXECUTION_FENCE_LOST",
                "Administrative execution lease was lost.",
                409
            );

        }

        return serializeExecutionClaim(
            result.rows[0]
        );

    });

}


// ==================================================
// 12. PUBLIC EXPORTS
// ==================================================

module.exports = Object.freeze({

    EXECUTION_OUTCOMES,

    validateExecutionFence,

    validateExpectedIdentity,

    serializeExecutionClaim,

    assertExecutionIdentity,

    acquireExecution,

    lockExecutionFence,

    assertExecutionFenceActive,

    renewExecution

});
