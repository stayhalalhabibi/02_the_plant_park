
"use strict";

const {
    WEBHOOK_COMPLETION_OUTCOMES,
    inspectWebhookCompletion
} = require("./paymentWebhookCompletion");


// ==================================================
// THE PLANT PARK
// DURABLE PAYMENT WEBHOOK QUEUE
// ==================================================

const {
    randomUUID
} = require("node:crypto");

const {
    PaymentError
} = require("./paymentValidation");

const {
    runTransaction
} = require("./orderLifecycle");


// ==================================================
// 1. QUEUE CONFIGURATION
// ==================================================

const DEFAULT_BATCH_SIZE = 10;

const MAX_BATCH_SIZE = 50;

const DEFAULT_LEASE_SECONDS = 120;

const MIN_LEASE_SECONDS = 30;

const MAX_LEASE_SECONDS = 900;

const DEFAULT_MAX_ATTEMPTS = 10;

const MAX_ALLOWED_ATTEMPTS = 100;


// ==================================================
// 2. VALIDATION UTILITIES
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
            "INVALID_WEBHOOK_QUEUE_CONFIG",
            `Invalid ${name}.`,
            500
        );

    }

    return value;

}


function validatePool(pool) {

    if (
        !pool ||
        typeof pool.connect !== "function"
    ) {

        throw new PaymentError(
            "INVALID_WEBHOOK_QUEUE_DATABASE",
            "Webhook queue is unavailable.",
            500
        );

    }

}


function validateEventId(value) {

    if (
        typeof value !== "string" ||
        !/^[1-9][0-9]{0,18}$/.test(value) ||
        BigInt(value) > 9223372036854775807n
    ) {

        throw new PaymentError(
            "INVALID_WEBHOOK_QUEUE_EVENT_ID",
            "Invalid webhook event identifier.",
            400
        );

    }

    return value;

}


function validateClaimToken(value) {

    if (
        typeof value !== "string" ||
        !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value)
    ) {

        throw new PaymentError(
            "INVALID_WEBHOOK_CLAIM_TOKEN",
            "Invalid webhook claim token.",
            400
        );

    }

    return value;

}


// ==================================================
// 3. SERIALIZE CLAIMED EVENT
// ==================================================

function serializeClaim(row) {

    return Object.freeze({

        eventId:
            String(row.id),

        providerEventId:
            row.provider_event_id,

        eventType:
            row.event_type,

        payloadHash:
            row.payload_sha256,

        providerOrderId:
            row.provider_order_id,

        providerPaymentId:
            row.provider_payment_id,

        providerRefundId:
            row.provider_refund_id,

        processingStatus:
            row.processing_status,

        processingAttempts:
            row.processing_attempts,

        claimToken:
            row.claim_token,

        claimedAt:
            row.claimed_at,

        leaseExpiresAt:
            row.lease_expires_at

    });

}


// ==================================================
// 4. CREATE WEBHOOK QUEUE
// ==================================================

function createPaymentWebhookQueue({

    pool,

    batchSize = DEFAULT_BATCH_SIZE,

    leaseSeconds = DEFAULT_LEASE_SECONDS,

    maxAttempts = DEFAULT_MAX_ATTEMPTS

} = {}) {

    validatePool(pool);

    validateInteger(
        batchSize,
        1,
        MAX_BATCH_SIZE,
        "webhook batch size"
    );

    validateInteger(
        leaseSeconds,
        MIN_LEASE_SECONDS,
        MAX_LEASE_SECONDS,
        "webhook lease duration"
    );

    validateInteger(
        maxAttempts,
        1,
        MAX_ALLOWED_ATTEMPTS,
        "webhook maximum attempts"
    );


    // ==============================================
    // 5. CLAIM AVAILABLE WEBHOOK EVENTS
    // ==============================================

    async function claimEvents() {

        return runTransaction(

            pool,

            async client => {

                const candidates =
                    await client.query(`

                        SELECT id::text AS id

                        FROM public.payment_webhook_events

                        WHERE recovery_ready = TRUE

                          AND processing_attempts < $1

                          AND (

                              processing_status = 'received'

                              OR (

                                  processing_status =
                                      'retry_required'

                                  AND next_retry_at <=
                                      clock_timestamp()

                              )

                              OR (

                                  processing_status =
                                      'processing'

                                  AND lease_expires_at <=
                                      clock_timestamp()

                              )

                          )

                        ORDER BY

                            CASE

                                WHEN processing_status =
                                    'retry_required'

                                THEN next_retry_at

                                WHEN processing_status =
                                    'processing'

                                THEN lease_expires_at

                                ELSE received_at

                            END ASC,

                            id ASC

                        LIMIT $2

                        FOR UPDATE SKIP LOCKED

                    `, [

                        maxAttempts,

                        batchSize

                    ]);


                const claimedEvents = [];


                for (const candidate of candidates.rows) {

                    const claimToken = randomUUID();

                    const claimed =
                        await client.query(`

                            UPDATE public.payment_webhook_events

                            SET

                                processing_status =
                                    'processing',

                                processing_attempts =
                                    processing_attempts + 1,

                                claim_token = $2::uuid,

                                claimed_at =
                                    statement_timestamp(),

                                lease_expires_at =
                                    statement_timestamp()
                                    + (
                                        $3::integer
                                        * INTERVAL '1 second'
                                    ),

                                next_retry_at = NULL,

                                last_error_code = NULL,

                                updated_at = GREATEST(
                                    updated_at,
                                    statement_timestamp()
                                )

                            WHERE id = $1::bigint

                            RETURNING *

                        `, [

                            candidate.id,

                            claimToken,

                            leaseSeconds

                        ]);


                    if (claimed.rows.length !== 1) {

                        throw new PaymentError(

                            "WEBHOOK_CLAIM_CONFLICT",

                            "Webhook event could not be claimed.",

                            503

                        );

                    }


                    claimedEvents.push(

                        serializeClaim(
                            claimed.rows[0]
                        )

                    );

                }


                return Object.freeze(
                    claimedEvents
                );

            }

        );

    }


    // ==============================================
    // 6. VERIFY ACTIVE CLAIM OWNERSHIP
    // ==============================================

    async function hasActiveClaim(
        eventId,
        claimToken
    ) {

        validateEventId(eventId);

        validateClaimToken(claimToken);


        return runTransaction(

            pool,

            async client => {

                const result =
                    await client.query(`

                        SELECT id

                        FROM public.payment_webhook_events

                        WHERE id = $1::bigint

                          AND processing_status =
                              'processing'

                          AND claim_token = $2::uuid

                          AND recovery_ready = TRUE

                          AND lease_expires_at >
                              clock_timestamp()

                    `, [

                        eventId,

                        claimToken

                    ]);


                return result.rows.length === 1;

            }

        );

    }


    // ==============================================
    // 7. RENEW ACTIVE PROCESSING LEASE
    // ==============================================

    async function renewClaim(
        eventId,
        claimToken
    ) {

        validateEventId(eventId);

        validateClaimToken(claimToken);


        return runTransaction(

            pool,

            async client => {

                const result =
                    await client.query(`

                        UPDATE public.payment_webhook_events

                        SET

                            lease_expires_at =
                                GREATEST(

                                    lease_expires_at,

                                    clock_timestamp()
                                    + (
                                        $3::integer
                                        * INTERVAL '1 second'
                                    )

                                ),

                            updated_at = GREATEST(
                                updated_at,
                                clock_timestamp()
                            )

                        WHERE id = $1::bigint

                          AND processing_status =
                              'processing'

                          AND claim_token = $2::uuid

                          AND recovery_ready = TRUE

                          AND lease_expires_at >
                              clock_timestamp()

                        RETURNING *

                    `, [

                        eventId,

                        claimToken,

                        leaseSeconds

                    ]);


                if (result.rows.length !== 1) {

                    return null;

                }


                return serializeClaim(
                    result.rows[0]
                );

            }

        );

    }


    // ==============================================
    // 8. QUARANTINE EXHAUSTED EVENTS
    // ==============================================

    async function quarantineExhaustedEvents() {

        return runTransaction(

            pool,

            async client => {

                // A. Lock one exhausted webhook event.

                const selected = await client.query(

                    `
                    SELECT id::text AS id

                    FROM public.payment_webhook_events

                    WHERE recovery_ready = TRUE

                      AND processing_attempts >= $1

                      AND (

                          processing_status = 'received'

                          OR (

                              processing_status =
                                  'retry_required'

                              AND next_retry_at <=
                                  clock_timestamp()

                          )

                          OR (

                              processing_status =
                                  'processing'

                              AND lease_expires_at <=
                                  clock_timestamp()

                          )

                      )

                    ORDER BY updated_at, id

                    LIMIT 1

                    FOR UPDATE SKIP LOCKED
                    `,

                    [maxAttempts]

                );

                const quarantinedIds = [];

                const completedIds = [];

                // B. Inspect committed financial evidence.

                for (const event of selected.rows) {

                    const completion =
                        await inspectWebhookCompletion(

                            client,

                            event.id

                        );

                    if (completion.eventId !== event.id) {

                        throw new PaymentError(

                            "WEBHOOK_COMPLETION_EVENT_MISMATCH",

                            "Webhook completion identity mismatch.",

                            409

                        );

                    }

                    const completed =

                        completion.outcome ===
                            WEBHOOK_COMPLETION_OUTCOMES.COMPLETED &&

                        completion.completed === true &&

                        completion.requiresReview === false;

                    if (

                        !completed &&

                        ![
                            WEBHOOK_COMPLETION_OUTCOMES.NOT_COMPLETED,
                            WEBHOOK_COMPLETION_OUTCOMES.REVIEW_REQUIRED,
                            WEBHOOK_COMPLETION_OUTCOMES.NOT_APPLICABLE
                        ].includes(completion.outcome)

                    ) {

                        throw new PaymentError(

                            "INVALID_WEBHOOK_COMPLETION_RESULT",

                            "Invalid webhook completion result.",

                            500

                        );

                    }

                    // C. Determine the durable queue state.

                    const status = completed

                        ? "processed"

                        : "review_required";

                    const reason = completed

                        ? null

                        : completion.requiresReview === true &&

                          typeof completion.reason === "string" &&

                          /^[A-Z][A-Z0-9_]{0,99}$/.test(
                              completion.reason
                          )

                            ? completion.reason

                            : "WEBHOOK_ATTEMPTS_EXHAUSTED";

                    // D. Finalize the locked event.

                    const updated = await client.query(

                        `
                        UPDATE public.payment_webhook_events

                        SET

                            processing_status = $2,

                            last_error_code = $3,

                            processed_at = CASE

                                WHEN $2 = 'processed'

                                THEN GREATEST(

                                    updated_at,

                                    clock_timestamp()

                                )

                                ELSE NULL

                            END,

                            claim_token = NULL,

                            claimed_at = NULL,

                            lease_expires_at = NULL,

                            next_retry_at = NULL,

                            updated_at = GREATEST(

                                updated_at,

                                clock_timestamp()

                            )

                        WHERE id = $1::bigint

                          AND recovery_ready = TRUE

                          AND processing_attempts >= $4

                          AND (

                              processing_status = 'received'

                              OR (

                                  processing_status =
                                      'retry_required'

                                  AND next_retry_at <=
                                      clock_timestamp()

                              )

                              OR (

                                  processing_status =
                                      'processing'

                                  AND lease_expires_at <=
                                      clock_timestamp()

                              )

                          )

                        RETURNING id::text AS id
                        `,

                        [

                            event.id,

                            status,

                            reason,

                            maxAttempts

                        ]

                    );

                    if (updated.rowCount !== 1) {

                        throw new PaymentError(

                            "WEBHOOK_COMPLETION_UPDATE_CONFLICT",

                            "Webhook completion update conflict.",

                            409

                        );

                    }

                    if (completed) {

                        completedIds.push(event.id);

                    } else {

                        quarantinedIds.push(event.id);

                    }

                }

                // E. Return durable recovery results.

                return Object.freeze({

                    quarantined:
                        quarantinedIds.length,

                    eventIds:
                        Object.freeze(quarantinedIds),

                    completed:
                        completedIds.length,

                    completedEventIds:
                        Object.freeze(completedIds)

                });

            }

        );

    }


    // ==============================================
    // 9. PUBLIC QUEUE INTERFACE
    // ==============================================

    return Object.freeze({

        claimEvents,

        hasActiveClaim,

        renewClaim,

        quarantineExhaustedEvents

    });

}


// ==================================================
// 10. RUNTIME INITIALIZATION
// ==================================================

let webhookQueueInstance = null;


function getPaymentWebhookQueue() {

    if (webhookQueueInstance !== null) {

        return webhookQueueInstance;

    }

    const pool = require("../config/db");

    webhookQueueInstance =
        createPaymentWebhookQueue({

            pool

        });

    return webhookQueueInstance;

}


// ==================================================
// 11. PUBLIC EXPORTS
// ==================================================

module.exports = {

    DEFAULT_BATCH_SIZE,

    MAX_BATCH_SIZE,

    DEFAULT_LEASE_SECONDS,

    MIN_LEASE_SECONDS,

    MAX_LEASE_SECONDS,

    DEFAULT_MAX_ATTEMPTS,

    MAX_ALLOWED_ATTEMPTS,

    createPaymentWebhookQueue,

    getPaymentWebhookQueue

};
