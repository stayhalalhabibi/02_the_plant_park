
"use strict";

const {
    WEBHOOK_COMPLETION_OUTCOMES,
    inspectWebhookCompletion
} = require("./paymentWebhookCompletion");


// ==================================================
// THE PLANT PARK
// PAYMENT WEBHOOK FINALIZATION AND RETRY
// ==================================================

const {
    randomInt
} = require("node:crypto");

const {
    PaymentError
} = require("./paymentValidation");

const {
    runTransaction
} = require("./orderLifecycle");


// ==================================================
// 1. RETRY CONFIGURATION
// ==================================================

const DEFAULT_BASE_DELAY_SECONDS = 30;

const DEFAULT_MAX_DELAY_SECONDS = 3600;

const DEFAULT_MAX_ATTEMPTS = 10;

const MAX_ALLOWED_ATTEMPTS = 100;


// ==================================================
// 2. CONFIGURATION VALIDATION
// ==================================================

function validateInteger(
    value,
    minimum,
    maximum,
    name
) {

    if (
        !Number.isSafeInteger(value) ||
        value < minimum ||
        value > maximum
    ) {

        throw new PaymentError(
            "INVALID_WEBHOOK_FINALIZATION_CONFIG",
            `Invalid ${name}.`,
            500
        );

    }

    return value;

}


// ==================================================
// 3. CLAIM REFERENCE VALIDATION
// ==================================================

function validateClaimReference(
    eventId,
    claimToken
) {

    if (
        typeof eventId !== "string" ||
        !/^[1-9][0-9]{0,18}$/.test(eventId) ||
        BigInt(eventId) > 9223372036854775807n
    ) {

        throw new PaymentError(
            "INVALID_WEBHOOK_EVENT_ID",
            "Invalid webhook event identifier.",
            400
        );

    }

    if (
        typeof claimToken !== "string" ||
        !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(
            claimToken
        )
    ) {

        throw new PaymentError(
            "INVALID_WEBHOOK_CLAIM_TOKEN",
            "Invalid webhook claim token.",
            400
        );

    }

}


// ==================================================
// 4. SAFE ERROR CODE NORMALIZATION
// ==================================================

function normalizeReason(
    reason,
    fallback
) {

    if (
        typeof reason === "string" &&
        /^[A-Z][A-Z0-9_]{0,99}$/.test(reason)
    ) {

        return reason;

    }

    return fallback;

}


// ==================================================
// 5. EXPONENTIAL BACKOFF WITH JITTER
// ==================================================

function calculateRetryDelay(
    attempts,
    baseDelaySeconds =
        DEFAULT_BASE_DELAY_SECONDS,
    maxDelaySeconds =
        DEFAULT_MAX_DELAY_SECONDS
) {

    validateInteger(
        attempts,
        1,
        2147483647,
        "processing attempts"
    );

    validateInteger(
        baseDelaySeconds,
        1,
        86400,
        "base retry delay"
    );

    validateInteger(
        maxDelaySeconds,
        baseDelaySeconds,
        86400,
        "maximum retry delay"
    );

    const exponent = Math.min(
        attempts - 1,
        30
    );

    const nominalDelay = Math.min(

        maxDelaySeconds,

        baseDelaySeconds * (2 ** exponent)

    );

    // Random delay between 75% and 100%
    // of the nominal exponential delay.

    const minimumDelay = Math.max(

        1,

        Math.floor(nominalDelay * 0.75)

    );

    return randomInt(

        minimumDelay,

        nominalDelay + 1

    );

}


// ==================================================
// 6. SERIALIZE FINALIZATION RESULT
// ==================================================

function serializeResult(row) {

    return Object.freeze({

        updated: true,

        eventId:
            String(row.id),

        processingStatus:
            row.processing_status,

        processingAttempts:
            row.processing_attempts,

        lastErrorCode:
            row.last_error_code,

        nextRetryAt:
            row.next_retry_at,

        processedAt:
            row.processed_at

    });

}


function claimLostResult(eventId) {

    return Object.freeze({

        updated: false,

        eventId,

        outcome: "claim_lost"

    });

}


// ==================================================
// 7. CREATE FINALIZATION SERVICE
// ==================================================

function createPaymentWebhookFinalization({

    pool,

    baseDelaySeconds =
        DEFAULT_BASE_DELAY_SECONDS,

    maxDelaySeconds =
        DEFAULT_MAX_DELAY_SECONDS,

    maxAttempts =
        DEFAULT_MAX_ATTEMPTS

} = {}) {

    if (
        !pool ||
        typeof pool.connect !== "function"
    ) {

        throw new PaymentError(
            "INVALID_WEBHOOK_FINALIZATION_DATABASE",
            "Webhook finalization is unavailable.",
            500
        );

    }

    validateInteger(
        baseDelaySeconds,
        1,
        86400,
        "base retry delay"
    );

    validateInteger(
        maxDelaySeconds,
        baseDelaySeconds,
        86400,
        "maximum retry delay"
    );

    validateInteger(
        maxAttempts,
        1,
        MAX_ALLOWED_ATTEMPTS,
        "maximum processing attempts"
    );


    // ==============================================
    // 8. FINALIZE AN ACTIVE CLAIM
    // ==============================================

    async function finalizeClaim({

        eventId,

        claimToken,

        outcome,

        reason = null

    } = {}) {

        validateClaimReference(
            eventId,
            claimToken
        );

        if (
            ![
                "processed",
                "retry_required",
                "review_required"
            ].includes(outcome)
        ) {

            throw new PaymentError(
                "INVALID_WEBHOOK_FINALIZATION_OUTCOME",
                "Invalid webhook processing outcome.",
                400
            );

        }

        return runTransaction(

            pool,

            async client => {

                // A. Lock the exact active claim.

                const existing =
                    await client.query(`

                        SELECT
                            id,
                            processing_attempts

                        FROM public.payment_webhook_events

                        WHERE id = $1::bigint

                          AND claim_token = $2::uuid

                          AND processing_status =
                              'processing'

                          AND recovery_ready = TRUE

                          AND lease_expires_at >
                              clock_timestamp()

                        FOR UPDATE

                    `, [

                        eventId,

                        claimToken

                    ]);

                if (existing.rows.length !== 1) {

                    return claimLostResult(eventId);

                }


                // B. Determine the final queue state.

                const attempts =
                    existing.rows[0].processing_attempts;

                validateInteger(
                    attempts,
                    1,
                    2147483647,
                    "stored processing attempts"
                );

                let nextStatus = outcome;

                let errorCode = null;

                let retryDelay = null;


                if (outcome === "retry_required") {

                    if (attempts >= maxAttempts) {

                        // Inspect committed fulfillment before
                        // converting an exhausted retry to review.

                        const completion =
                            await inspectWebhookCompletion(

                                client,

                                eventId

                            );

                        if (completion.eventId !== eventId) {

                            throw new PaymentError(

                                "WEBHOOK_COMPLETION_EVENT_MISMATCH",

                                "Webhook completion identity mismatch.",

                                409

                            );

                        }

                        if (

                            completion.outcome ===
                                WEBHOOK_COMPLETION_OUTCOMES.COMPLETED &&

                            completion.completed === true &&

                            completion.requiresReview === false

                        ) {

                            nextStatus = "processed";

                            errorCode = null;

                        } else if (

                            completion.outcome ===
                                WEBHOOK_COMPLETION_OUTCOMES.REVIEW_REQUIRED &&

                            completion.requiresReview === true &&

                            completion.completed === false

                        ) {

                            nextStatus = "review_required";

                            errorCode = normalizeReason(

                                completion.reason,

                                "WEBHOOK_ATTEMPTS_EXHAUSTED"

                            );

                        } else if (

                            [

                                WEBHOOK_COMPLETION_OUTCOMES.NOT_COMPLETED,

                                WEBHOOK_COMPLETION_OUTCOMES.NOT_APPLICABLE

                            ].includes(completion.outcome) &&

                            completion.completed === false &&

                            completion.requiresReview === false

                        ) {

                            nextStatus = "review_required";

                            errorCode =
                                "WEBHOOK_ATTEMPTS_EXHAUSTED";

                        } else {

                            throw new PaymentError(

                                "INVALID_WEBHOOK_COMPLETION_RESULT",

                                "Invalid webhook completion result.",

                                500

                            );

                        }

                    } else {

                        errorCode = normalizeReason(

                            reason,

                            "WEBHOOK_PROCESSING_RETRY"

                        );

                        retryDelay = calculateRetryDelay(

                            attempts,

                            baseDelaySeconds,

                            maxDelaySeconds

                        );

                    }

                } else if (
                    outcome === "review_required"
                ) {

                    errorCode = normalizeReason(

                        reason,

                        "WEBHOOK_MANUAL_REVIEW_REQUIRED"

                    );

                }


                // C. Update only the current active claim.
                // Recheck token and lease expiration.
                // Never overwrite another worker's claim.

                const updated =
                    await client.query(`

                        UPDATE public.payment_webhook_events

                        SET

                            processing_status = $3,

                            last_error_code = $4,

                            next_retry_at = CASE

                                WHEN $3 = 'retry_required'

                                THEN clock_timestamp()
                                     + (
                                         $5::integer
                                         * INTERVAL '1 second'
                                     )

                                ELSE NULL

                            END,

                            processed_at = CASE

                                WHEN $3 = 'processed'

                                THEN GREATEST(
                                    updated_at,
                                    clock_timestamp()
                                )

                                ELSE NULL

                            END,

                            claim_token = NULL,

                            claimed_at = NULL,

                            lease_expires_at = NULL,

                            updated_at = GREATEST(
                                updated_at,
                                clock_timestamp()
                            )

                        WHERE id = $1::bigint

                          AND claim_token = $2::uuid

                          AND processing_status =
                              'processing'

                          AND recovery_ready = TRUE

                          AND lease_expires_at >
                              clock_timestamp()

                        RETURNING *

                    `, [

                        eventId,

                        claimToken,

                        nextStatus,

                        errorCode,

                        retryDelay

                    ]);

                if (updated.rows.length !== 1) {

                    return claimLostResult(eventId);

                }

                return serializeResult(
                    updated.rows[0]
                );

            }

        );

    }


    // ==============================================
    // 9. MARK SUCCESSFULLY PROCESSED
    // ==============================================

    async function markProcessed(
        eventId,
        claimToken
    ) {

        return finalizeClaim({

            eventId,

            claimToken,

            outcome: "processed"

        });

    }


    // ==============================================
    // 10. SCHEDULE RETRY
    // ==============================================

    async function scheduleRetry(
        eventId,
        claimToken,
        reason
    ) {

        return finalizeClaim({

            eventId,

            claimToken,

            outcome: "retry_required",

            reason

        });

    }


    // ==============================================
    // 11. REQUIRE MANUAL REVIEW
    // ==============================================

    async function markReviewRequired(
        eventId,
        claimToken,
        reason
    ) {

        return finalizeClaim({

            eventId,

            claimToken,

            outcome: "review_required",

            reason

        });

    }


    // ==============================================
    // 12. APPLY PROCESSOR RESULT
    // ==============================================

    async function applyProcessingResult(result) {

        if (
            !result ||
            typeof result !== "object"
        ) {

            throw new PaymentError(
                "INVALID_WEBHOOK_PROCESSING_RESULT",
                "Invalid webhook processing result.",
                500
            );

        }

        validateClaimReference(

            result.eventId,

            result.claimToken

        );

        switch (result.outcome) {

            case "processed":

                return markProcessed(

                    result.eventId,

                    result.claimToken

                );


            case "retry_required":

                return scheduleRetry(

                    result.eventId,

                    result.claimToken,

                    result.reason

                );


            case "review_required":

                return markReviewRequired(

                    result.eventId,

                    result.claimToken,

                    result.reason

                );


            case "claim_lost":

                return claimLostResult(
                    result.eventId
                );


            default:

                throw new PaymentError(
                    "UNKNOWN_WEBHOOK_PROCESSING_OUTCOME",
                    "Unknown webhook processing outcome.",
                    500
                );

        }

    }


    // ==============================================
    // 13. PUBLIC SERVICE INTERFACE
    // ==============================================

    return Object.freeze({

        markProcessed,

        scheduleRetry,

        markReviewRequired,

        applyProcessingResult

    });

}


// ==================================================
// 14. RUNTIME INITIALIZATION
// ==================================================

let finalizationInstance = null;


function getPaymentWebhookFinalization() {

    if (finalizationInstance !== null) {

        return finalizationInstance;

    }

    const pool = require("../config/db");

    finalizationInstance =
        createPaymentWebhookFinalization({

            pool

        });

    return finalizationInstance;

}


// ==================================================
// 15. PUBLIC EXPORTS
// ==================================================

module.exports = {

    DEFAULT_BASE_DELAY_SECONDS,

    DEFAULT_MAX_DELAY_SECONDS,

    DEFAULT_MAX_ATTEMPTS,

    calculateRetryDelay,

    createPaymentWebhookFinalization,

    getPaymentWebhookFinalization

};
