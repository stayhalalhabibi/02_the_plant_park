
// ==================================================
// THE PLANT PARK
// Durable Payment Recovery Queue
// ==================================================
//
// Responsibilities:
// - Register recoverable payment attempts.
// - Claim due recovery jobs.
// - Recover expired worker leases.
// - Validate and renew active claims.
// - Persist recovery outcomes.
// - Quarantine exhausted recovery jobs.
//
// Does not create charges or fulfill orders.
// ==================================================

"use strict";

const { randomUUID } = require("node:crypto");

const {
    COMPLETION_OUTCOMES,
    inspectRecoveryCompletion
} = require("./paymentRecoveryCompletion");


const {
    PaymentError
} = require("./paymentValidation");

const {
    runTransaction
} = require("./orderLifecycle");

const {
    RECOVERY_STATES,
    RECOVERY_OUTCOMES,
    validateRecoveryClaim,
    validateRecoveryOptions,
    assertRecoveryTransition,
    assertExhaustedRecoveryTransition,
    buildRecoveryResult,
    buildRecoveryDecision
} = require("./paymentRecoveryState");


// ==================================================
// 1. VALIDATE DATABASE DEPENDENCY
// ==================================================

function validateRecoveryPool(pool) {

    if (
        !pool ||
        typeof pool.connect !== "function" ||
        typeof pool.query !== "function"
    ) {

        throw new PaymentError(
            "INVALID_RECOVERY_DATABASE",
            "Payment recovery database is unavailable.",
            500
        );

    }

    return pool;

}


// ==================================================
// 2. SERIALIZE RECOVERY CLAIM
// ==================================================

function serializeRecoveryClaim(row) {

    const reference = validateRecoveryClaim({

        attemptId: String(
            row.payment_attempt_id
        ),

        claimToken: row.claim_token

    });

    return Object.freeze({

        attemptId: reference.attemptId,

        claimToken: reference.claimToken,

        recoveryStatus: row.recovery_status,

        processingAttempts: String(
            row.processing_attempts
        ),

        consecutiveFailures:
            row.consecutive_failures,

        claimedAt: row.claimed_at,

        leaseExpiresAt:
            row.lease_expires_at

    });

}


// ==================================================
// 3. CREATE DURABLE RECOVERY QUEUE
// ==================================================

function createPaymentRecoveryQueue({

    pool,

    options = {}

} = {}) {

    validateRecoveryPool(pool);

    const config =
        validateRecoveryOptions(options);


    // ==============================================
    // 4. REGISTER RECOVERABLE PAYMENT ATTEMPTS
    // ==============================================
    //
    // Registration is idempotent.
    //
    // Existing jobs are never overwritten.
    // Manual review and completed jobs remain intact.
    // ==============================================

    async function registerRecoveryJobs() {

        const result = await pool.query(

            `
            INSERT INTO public.payment_recovery_jobs (

                payment_attempt_id,

                recovery_status,

                next_retry_at

            )

            SELECT

                attempt.id,

                'pending',

                clock_timestamp()

            FROM public.payment_attempts AS attempt

            WHERE attempt.state IN (

                'awaiting_payment',

                'captured'

            )

            AND attempt.razorpay_order_id IS NOT NULL

            AND (

                attempt.state = 'captured'

                OR attempt.updated_at <=

                    clock_timestamp() -

                    ($1::integer * INTERVAL '1 second')

            )

            AND NOT EXISTS (

                SELECT 1

                FROM public.payment_recovery_jobs AS job

                WHERE job.payment_attempt_id =
                    attempt.id

            )

            ORDER BY

                CASE

                    WHEN attempt.state = 'captured'
                    THEN 0

                    ELSE 1

                END,

                attempt.updated_at,

                attempt.id

            LIMIT $2

            ON CONFLICT (payment_attempt_id)

            DO NOTHING

            RETURNING payment_attempt_id

            `,

            [
                config.minimumAttemptAgeSeconds,
                config.batchSize
            ]

        );

        return Object.freeze({

            registered: result.rowCount,

            attemptIds: Object.freeze(

                result.rows.map(

                    row => String(
                        row.payment_attempt_id
                    )

                )

            )

        });

    }


    // ==============================================
    // 5. QUARANTINE EXHAUSTED RECOVERY JOBS
    // ==============================================
    //
    // An expired claim counts as an operational
    // failure, including a worker crash.
    //
    // Jobs that have exhausted their failure budget
    // must not be claimed indefinitely.
    // ==============================================

    async function quarantineExhaustedJobs() {

        return runTransaction(

            pool,

            async client => {

                // ==================================
                // A. LOCK EXHAUSTED RECOVERY JOBS
                // ==================================

                const selected = await client.query(

                    `
                    SELECT

                        payment_attempt_id::text
                            AS payment_attempt_id,

                        recovery_status,

                        consecutive_failures

                    FROM public.payment_recovery_jobs

                    WHERE (

                        recovery_status IN (
                            'pending',
                            'retry_required'
                        )

                        AND next_retry_at <=
                            clock_timestamp()

                        AND consecutive_failures >= $1

                    )

                    OR (

                        recovery_status = 'processing'

                        AND lease_expires_at <=
                            clock_timestamp()

                        AND consecutive_failures >=
                            ($1::integer - 1)

                    )

                    ORDER BY

                        COALESCE(
                            next_retry_at,
                            lease_expires_at
                        ),

                        payment_attempt_id

                    LIMIT 1

                    FOR UPDATE SKIP LOCKED
                    `,

                    [config.maxConsecutiveFailures]

                );

                const quarantinedIds = [];

                const completedIds = [];


                // ==================================
                // B. INSPECT COMMITTED FULFILLMENT
                // ==================================

                for (const job of selected.rows) {

                    const attemptId =
                        job.payment_attempt_id;

                    const completion =
                        await inspectRecoveryCompletion(

                            client,

                            attemptId

                        );

                    if (
                        completion.attemptId !==
                            attemptId
                    ) {

                        throw new PaymentError(

                            "RECOVERY_ATTEMPT_ID_MISMATCH",

                            "Recovery completion identity mismatch.",

                            409

                        );

                    }


                    // ==============================
                    // C. RESOLVE COMPLETED FULFILLMENT
                    // ==============================

                    const completed =

                        completion.outcome ===
                            COMPLETION_OUTCOMES.COMPLETED &&

                        completion.completed === true;


                    if (
                        !completed &&

                        ![
                            COMPLETION_OUTCOMES.NOT_COMPLETED,
                            COMPLETION_OUTCOMES.REVIEW_REQUIRED
                        ].includes(completion.outcome)
                    ) {

                        throw new PaymentError(

                            "INVALID_RECOVERY_COMPLETION",

                            "Invalid recovery completion outcome.",

                            500

                        );

                    }


                    // ==============================
                    // D. DETERMINE SAFE FINAL STATE
                    // ==============================

                    const status = completed

                        ? "completed"

                        : "review_required";

                    assertExhaustedRecoveryTransition(

                        job.recovery_status,

                        status,

                        completion

                    );



                    const reason = completed

                        ? null

                        : completion.outcome ===
                            COMPLETION_OUTCOMES.REVIEW_REQUIRED &&

                          typeof completion.reason === "string" &&

                          /^[A-Z][A-Z0-9_]{0,99}$/.test(
                              completion.reason
                          )

                            ? completion.reason

                            : "RECOVERY_ATTEMPTS_EXHAUSTED";


                    // ==============================
                    // E. FINALIZE LOCKED RECOVERY JOB
                    // ==============================

                    const updated = await client.query(

                        `
                        UPDATE public.payment_recovery_jobs

                        SET

                            recovery_status = $2,

                            consecutive_failures =

                                CASE

                                    WHEN $2 = 'completed'

                                    THEN 0

                                    WHEN recovery_status =
                                        'processing'

                                    THEN LEAST(

                                        consecutive_failures::bigint
                                            + 1,

                                        2147483647

                                    )::integer

                                    ELSE consecutive_failures

                                END,

                            last_error_code = $3,

                            next_retry_at = NULL,

                            claim_token = NULL,

                            claimed_at = NULL,

                            lease_expires_at = NULL,

                            last_checked_at =
                                clock_timestamp(),

                            completed_at =

                                CASE

                                    WHEN $2 = 'completed'

                                    THEN clock_timestamp()

                                    ELSE NULL

                                END,

                            updated_at =
                                clock_timestamp()

                        WHERE payment_attempt_id = $1

                        AND recovery_status = $4

                        AND (

                            (
                                recovery_status IN (
                                    'pending',
                                    'retry_required'
                                )

                                AND next_retry_at <=
                                    clock_timestamp()

                                AND consecutive_failures >= $5
                            )

                            OR

                            (
                                recovery_status = 'processing'

                                AND lease_expires_at <=
                                    clock_timestamp()

                                AND consecutive_failures >=
                                    ($5::integer - 1)
                            )

                        )

                        RETURNING payment_attempt_id
                        `,

                        [

                            attemptId,

                            status,

                            reason,

                            job.recovery_status,

                            config.maxConsecutiveFailures

                        ]

                    );


                    if (updated.rowCount !== 1) {

                        throw new PaymentError(

                            "RECOVERY_COMPLETION_UPDATE_CONFLICT",

                            "Recovery completion update conflict.",

                            409

                        );

                    }


                    if (completed) {

                        completedIds.push(attemptId);

                    } else {

                        quarantinedIds.push(attemptId);

                    }

                }


                // ==================================
                // F. RETURN DURABLE OUTCOMES
                // ==================================

                return Object.freeze({

                    quarantined:
                        quarantinedIds.length,

                    attemptIds:
                        Object.freeze(quarantinedIds),

                    completed:
                        completedIds.length,

                    completedAttemptIds:
                        Object.freeze(completedIds)

                });

            }

        );

    }


    // ==============================================
    // 6. CLAIM DUE RECOVERY JOBS
    // ==============================================
    //
    // PostgreSQL row locks prevent multiple workers
    // from acquiring the same job simultaneously.
    //
    // Expired claims receive a new ownership token.
    // ==============================================

    async function claimJobs() {

        return runTransaction(

            pool,

            async client => {

                const selected = await client.query(

                    `
                    SELECT

                        payment_attempt_id,

                        recovery_status

                    FROM public.payment_recovery_jobs

                    WHERE (

                        recovery_status IN (

                            'pending',

                            'retry_required'

                        )

                        AND next_retry_at <=
                            clock_timestamp()

                        AND consecutive_failures < $1

                    )

                    OR (

                        recovery_status = 'processing'

                        AND lease_expires_at <=
                            clock_timestamp()

                        AND consecutive_failures <
                            ($1::integer - 1)

                    )

                    ORDER BY

                        COALESCE(
                            next_retry_at,
                            lease_expires_at
                        ),

                        payment_attempt_id

                    LIMIT $2

                    FOR UPDATE SKIP LOCKED

                    `,

                    [

                        config.maxConsecutiveFailures,

                        config.batchSize

                    ]

                );


                const claims = [];


                for (const row of selected.rows) {

                    assertRecoveryTransition(

                        row.recovery_status,

                        RECOVERY_STATES.PROCESSING

                    );


                    const claimToken = randomUUID();


                    const updated = await client.query(

                        `
                        WITH claim_clock AS (

                            SELECT clock_timestamp()
                                AS claimed_now

                        )

                        UPDATE public.payment_recovery_jobs
                            AS job

                        SET

                            recovery_status = 'processing',

                            processing_attempts =
                                processing_attempts + 1,

                            consecutive_failures =

                                CASE

                                    WHEN recovery_status =
                                        'processing'

                                    THEN consecutive_failures
                                        + 1

                                    ELSE consecutive_failures

                                END,

                            claim_token = $2::uuid,

                            claimed_at =
                                claim_clock.claimed_now,

                            lease_expires_at =

                                claim_clock.claimed_now +

                                ($3::integer *
                                    INTERVAL '1 second'),

                            next_retry_at = NULL,

                            last_error_code =

                                CASE

                                    WHEN recovery_status =
                                        'processing'

                                    THEN 'RECOVERY_LEASE_EXPIRED'

                                    ELSE last_error_code

                                END,

                            updated_at =
                                claim_clock.claimed_now

                        FROM claim_clock

                        WHERE payment_attempt_id = $1

                        RETURNING job.*

                        `,

                        [

                            row.payment_attempt_id,

                            claimToken,

                            config.leaseSeconds

                        ]

                    );


                    if (updated.rowCount !== 1) {

                        throw new PaymentError(

                            "RECOVERY_CLAIM_FAILED",

                            "Payment recovery claim failed.",

                            500

                        );

                    }


                    claims.push(

                        serializeRecoveryClaim(

                            updated.rows[0]

                        )

                    );

                }


                return Object.freeze(claims);

            }

        );

    }


    // ==============================================
    // 7. CHECK ACTIVE CLAIM
    // ==============================================
    //
    // This is an informational ownership check.
    //
    // It is not a substitute for transaction-level
    // financial fencing.
    // ==============================================

    async function hasActiveClaim(claim) {

        const reference =
            validateRecoveryClaim(claim);


        const result = await pool.query(

            `
            SELECT payment_attempt_id

            FROM public.payment_recovery_jobs

            WHERE payment_attempt_id = $1

            AND claim_token = $2::uuid

            AND recovery_status = 'processing'

            AND lease_expires_at >
                clock_timestamp()

            `,

            [

                reference.attemptId,

                reference.claimToken

            ]

        );


        return result.rowCount === 1;

    }


    // ==============================================
    // 8. RENEW ACTIVE CLAIM
    // ==============================================
    //
    // Expired or superseded claims cannot be renewed.
    // ==============================================

    async function renewClaim(claim) {

        const reference =
            validateRecoveryClaim(claim);


        const result = await pool.query(

            `
            UPDATE public.payment_recovery_jobs

            SET

                lease_expires_at = GREATEST(

                    lease_expires_at,

                    clock_timestamp() +

                    ($3::integer * INTERVAL '1 second')

                ),

                updated_at = clock_timestamp()

            WHERE payment_attempt_id = $1

            AND claim_token = $2::uuid

            AND recovery_status = 'processing'

            AND lease_expires_at >
                clock_timestamp()

            RETURNING *

            `,

            [

                reference.attemptId,

                reference.claimToken,

                config.leaseSeconds

            ]

        );


        if (result.rowCount !== 1) {

            return null;

        }


        return serializeRecoveryClaim(

            result.rows[0]

        );

    }


    // ==============================================
    // 9. BUILD CLAIM LOST RESPONSE
    // ==============================================

    function claimLostResult(reference) {

        return Object.freeze({

            updated: false,

            attemptId: reference.attemptId,

            outcome: RECOVERY_OUTCOMES.CLAIM_LOST,

            reason: "RECOVERY_CLAIM_LOST"

        });

    }


    // ==============================================
    // 10. FINALIZE RECOVERY CLAIM
    // ==============================================
    //
    // Decisions use the persisted failure counter,
    // not a counter supplied by the worker.
    //
    // Every update is conditional on active ownership.
    // ==============================================

    async function finalizeClaim(claim, outcome) {

        const reference =
            validateRecoveryClaim(claim);


        if (

            !outcome ||

            outcome.attemptId !==
                reference.attemptId ||

            outcome.claimToken !==
                reference.claimToken

        ) {

            throw new PaymentError(

                "RECOVERY_RESULT_IDENTITY_MISMATCH",

                "Payment recovery result identity mismatch.",

                409

            );

        }


        const recoveryResult = buildRecoveryResult({

            claim: reference,

            outcome: outcome.outcome,

            reason: outcome.reason

        });


        if (

            recoveryResult.outcome ===
                RECOVERY_OUTCOMES.CLAIM_LOST

        ) {

            return claimLostResult(reference);

        }


        return runTransaction(

            pool,

            async client => {

                // Lock the current recovery job.

                const selected = await client.query(

                    `
                    SELECT *

                    FROM public.payment_recovery_jobs

                    WHERE payment_attempt_id = $1

                    AND claim_token = $2::uuid

                    AND recovery_status = 'processing'

                    AND lease_expires_at >
                        clock_timestamp()

                    FOR UPDATE

                    `,

                    [

                        reference.attemptId,

                        reference.claimToken

                    ]

                );


                if (selected.rowCount !== 1) {

                    return claimLostResult(reference);

                }


                const job = selected.rows[0];


                // Derive the next state from
                // the centralized recovery rules.

                let decision = buildRecoveryDecision({

                    outcome: recoveryResult.outcome,

                    reason: recoveryResult.reason,

                    consecutiveFailures:
                        job.consecutive_failures,

                    options: config

                });


                // RETRY_EXHAUSTION_COMPLETION_CHECK
                //
                // Only reconsider automatic retry exhaustion.
                // Never override an explicit financial review.

                let effectiveOutcome =
                    recoveryResult.outcome;

                if (

                    recoveryResult.outcome ===
                        RECOVERY_OUTCOMES.RETRY_REQUIRED &&

                    decision.recoveryStatus ===
                        "review_required" &&

                    decision.lastErrorCode ===
                        "RECOVERY_ATTEMPTS_EXHAUSTED"

                ) {

                    const completion =
                        await inspectRecoveryCompletion(

                            client,

                            reference.attemptId

                        );

                    if (

                        completion.attemptId !==
                            reference.attemptId

                    ) {

                        throw new PaymentError(

                            "RECOVERY_ATTEMPT_ID_MISMATCH",

                            "Recovery completion identity mismatch.",

                            409

                        );

                    }

                    if (

                        completion.outcome ===
                            COMPLETION_OUTCOMES.COMPLETED &&

                        completion.completed === true

                    ) {

                        effectiveOutcome =
                            RECOVERY_OUTCOMES.ALREADY_FULFILLED;

                        decision = buildRecoveryDecision({

                            outcome: effectiveOutcome,

                            reason: "ALREADY_FULFILLED",

                            consecutiveFailures:
                                job.consecutive_failures,

                            options: config

                        });

                    } else if (

                        completion.outcome ===
                            COMPLETION_OUTCOMES.REVIEW_REQUIRED

                    ) {

                        effectiveOutcome =
                            RECOVERY_OUTCOMES.REVIEW_REQUIRED;

                        decision = buildRecoveryDecision({

                            outcome: effectiveOutcome,

                            reason: completion.reason,

                            consecutiveFailures:
                                job.consecutive_failures,

                            options: config

                        });

                    } else if (

                        completion.outcome !==
                            COMPLETION_OUTCOMES.NOT_COMPLETED

                    ) {

                        throw new PaymentError(

                            "INVALID_RECOVERY_COMPLETION",

                            "Invalid recovery completion outcome.",

                            500

                        );

                    }

                }

                if (!decision.shouldUpdate) {

                    return claimLostResult(reference);

                }


                assertRecoveryTransition(

                    job.recovery_status,

                    decision.recoveryStatus

                );


                // Persist the outcome and release
                // the active worker claim atomically.

                const updated = await client.query(

                    `
                    WITH final_clock AS (

                        SELECT clock_timestamp()
                            AS finalized_now

                    )

                    UPDATE public.payment_recovery_jobs
                        AS job

                    SET

                        recovery_status = $3,

                        consecutive_failures = $4,

                        last_error_code = $5,

                        next_retry_at =

                            CASE

                                WHEN $6::integer IS NULL

                                THEN NULL

                                ELSE

                                    final_clock.finalized_now +

                                    ($6::integer *
                                        INTERVAL '1 second')

                            END,

                        completed_at =

                            CASE

                                WHEN $3 IN (

                                    'completed',

                                    'closed'

                                )

                                THEN
                                    final_clock.finalized_now

                                ELSE NULL

                            END,

                        last_checked_at =
                            final_clock.finalized_now,

                        claim_token = NULL,

                        claimed_at = NULL,

                        lease_expires_at = NULL,

                        updated_at =
                            final_clock.finalized_now

                    FROM final_clock

                    WHERE payment_attempt_id = $1

                    AND claim_token = $2::uuid

                    AND recovery_status = 'processing'

                    AND lease_expires_at >
                        clock_timestamp()

                    RETURNING job.*

                    `,

                    [

                        reference.attemptId,

                        reference.claimToken,

                        decision.recoveryStatus,

                        decision.consecutiveFailures,

                        decision.lastErrorCode,

                        decision.retryDelaySeconds

                    ]

                );


                if (updated.rowCount !== 1) {

                    return claimLostResult(reference);

                }


                const saved = updated.rows[0];


                return Object.freeze({

                    updated: true,

                    attemptId: reference.attemptId,

                    outcome: effectiveOutcome,

                    recoveryStatus:
                        saved.recovery_status,

                    processingAttempts: String(
                        saved.processing_attempts
                    ),

                    consecutiveFailures:
                        saved.consecutive_failures,

                    lastErrorCode:
                        saved.last_error_code,

                    nextRetryAt:
                        saved.next_retry_at,

                    completedAt:
                        saved.completed_at

                });

            }

        );

    }


    // ==============================================
    // 11. PUBLIC QUEUE INTERFACE
    // ==============================================

    return Object.freeze({

        registerRecoveryJobs,

        quarantineExhaustedJobs,

        claimJobs,

        hasActiveClaim,

        renewClaim,

        finalizeClaim

    });

}


// ==================================================
// 12. LAZY RUNTIME INITIALIZATION
// ==================================================

let paymentRecoveryQueueInstance = null;


function getPaymentRecoveryQueue() {

    if (paymentRecoveryQueueInstance !== null) {

        return paymentRecoveryQueueInstance;

    }


    const pool = require("../config/db");


    paymentRecoveryQueueInstance =

        createPaymentRecoveryQueue({

            pool

        });


    return paymentRecoveryQueueInstance;

}


// ==================================================
// 13. MODULE EXPORTS
// ==================================================

module.exports = Object.freeze({

    validateRecoveryPool,

    serializeRecoveryClaim,

    createPaymentRecoveryQueue,

    getPaymentRecoveryQueue

});


// ==================================================
// END OF DURABLE PAYMENT RECOVERY QUEUE
// ==================================================
