
"use strict";

// ==================================================
// THE PLANT PARK
// SECURE PAYMENT WEBHOOK SERVICE
// DURABLE REGISTRATION AND REPLAY PROTECTION
// ==================================================

const {
    TextDecoder
} = require("node:util");

const {
    PaymentError
} = require("./paymentValidation");

const {
    isPlainObject
} = require("./inputValidation");

const {
    extractWebhookIdentity
} = require("./paymentWebhookIdentity");

const {
    assertWebhookSignature,
    validateWebhookEventId,
    hashWebhookPayload,
    validateSeparateSecrets
} = require("./paymentSignature");

const {
    runTransaction
} = require("./orderLifecycle");

const {
    REPLAY_OUTCOMES,
    resolveWebhookReplay,
    completeReplayRegistration,
    assertCanonicalIdentity
} = require("./paymentWebhookReplay");


// ==================================================
// 1. RECOGNIZED WEBHOOK EVENTS
// ==================================================

const SUPPORTED_EVENTS = Object.freeze([

    "payment.captured",
    "payment.authorized",
    "payment.failed",
    "order.paid",
    "refund.created",
    "refund.processed",
    "refund.failed"

]);


// ==================================================
// 2. VALIDATE SERVICE DEPENDENCIES
// ==================================================

function validateDependencies(
    pool,
    apiSecret,
    webhookSecret
) {

    if (
        !pool ||
        typeof pool.connect !== "function"
    ) {

        throw new PaymentError(
            "INVALID_WEBHOOK_DATABASE",
            "Webhook service is unavailable.",
            500
        );

    }

    validateSeparateSecrets(
        apiSecret,
        webhookSecret
    );

}


// ==================================================
// 3. PARSE AUTHENTICATED WEBHOOK PAYLOAD
// ==================================================

function parseWebhookPayload(rawBody) {

    let payload;

    try {

        const decoder = new TextDecoder(
            "utf-8",
            { fatal: true }
        );

        payload = JSON.parse(
            decoder.decode(rawBody)
        );

    } catch {

        throw new PaymentError(
            "INVALID_WEBHOOK_JSON",
            "Invalid webhook payload.",
            400
        );

    }


    if (

        !isPlainObject(payload) ||

        payload.entity !== "event" ||

        typeof payload.event !== "string" ||

        !/^[A-Za-z0-9_.-]{1,100}$/.test(
            payload.event
        ) ||

        !isPlainObject(payload.payload)

    ) {

        throw new PaymentError(
            "INVALID_WEBHOOK_PAYLOAD",
            "Invalid webhook event.",
            400
        );

    }

    return payload;

}


// ==================================================
// 4. AUTHENTICATE AND NORMALIZE WEBHOOK
// ==================================================

function authenticateWebhook({

    rawBody,

    signature,

    eventId,

    webhookSecret

} = {}) {

    // Authenticate the original payload bytes
    // before parsing or registering anything.

    assertWebhookSignature({

        rawBody,

        signature,

        webhookSecret

    });


    const providerEventId =
        validateWebhookEventId(eventId);


    const payload =
        parseWebhookPayload(rawBody);


    const payloadHash =
        hashWebhookPayload(rawBody);


    const identity =
        extractWebhookIdentity(payload);


    return Object.freeze({

        providerEventId,

        eventType:
            payload.event,

        payloadHash,

        supported:
            SUPPORTED_EVENTS.includes(
                payload.event
            ),

        ...identity

    });

}


// ==================================================
// 5. INSERT NEW CANONICAL PROCESSING EVENT
// ==================================================
//
// Called only after replay locks are acquired
// and the payload has been classified as new.
//
// Must use the existing transaction client.
// ==================================================

async function insertCanonicalEvent(
    client,
    event
) {

    const result = await client.query(
        `
        INSERT INTO public.payment_webhook_events (

            provider_event_id,

            event_type,

            payload_sha256,

            provider_order_id,

            provider_payment_id,

            provider_refund_id,

            recovery_ready,

            processing_status,

            last_error_code,

            processed_at

        )

        VALUES (

            $1, $2, $3, $4, $5,

            $6, $7, $8::text, $9,

            CASE

                WHEN $8::text = 'ignored'

                THEN statement_timestamp()

                ELSE NULL

            END

        )

        ON CONFLICT (provider_event_id)

        DO NOTHING

        RETURNING *
        `,
        [

            event.providerEventId,

            event.eventType,

            event.payloadHash,

            event.providerOrderId,

            event.providerPaymentId,

            event.providerRefundId,

            event.recoveryReady,

            event.processingStatus,

            event.errorCode

        ]
    );


    if (result.rows.length !== 1) {

        // A conflicting event without a registry
        // mapping indicates inconsistent database
        // state or an incompatible registration path.
        //
        // Fail closed instead of silently creating
        // or changing financial identities.

        throw new PaymentError(

            "WEBHOOK_REGISTRATION_CONFLICT",

            "Webhook requires reconciliation.",

            503

        );

    }


    return result.rows[0];

}


// ==================================================
// 6. RECOVER LEGACY WEBHOOK EVENT
// ==================================================
//
// Migration 015 may have quarantined historical
// events that lacked durable recovery identities.
//
// Authenticated redelivery may restore these
// identities when the original payload matches.
//
// Never reset ordinary manual reviews,
// active claims, retries or completed events.
// ==================================================

async function recoverLegacyEvent(
    client,
    stored,
    event
) {

    assertCanonicalIdentity(
        stored,
        event
    );


    const canRecover =

        stored.processing_status ===
            "review_required" &&

        stored.last_error_code ===
            "LEGACY_RECOVERY_DATA_MISSING" &&

        stored.recovery_ready === false &&

        event.recoveryReady === true;


    if (!canRecover) {

        return stored;

    }


    const result = await client.query(
        `
        UPDATE public.payment_webhook_events

        SET

            provider_order_id = $2,

            provider_payment_id = $3,

            provider_refund_id = $4,

            recovery_ready = TRUE,

            processing_status = 'received',

            last_error_code = NULL,

            updated_at = GREATEST(

                updated_at,

                clock_timestamp()

            )

        WHERE id = $1::bigint

          AND processing_status =
              'review_required'

          AND last_error_code =
              'LEGACY_RECOVERY_DATA_MISSING'

          AND recovery_ready = FALSE

          AND claim_token IS NULL

          AND lease_expires_at IS NULL

        RETURNING *
        `,
        [

            String(stored.id),

            event.providerOrderId,

            event.providerPaymentId,

            event.providerRefundId

        ]
    );


    if (result.rows.length !== 1) {

        throw new PaymentError(

            "WEBHOOK_RECOVERY_CONFLICT",

            "Webhook recovery failed.",

            503

        );

    }


    return result.rows[0];

}


// ==================================================
// 7. BUILD INTERNAL REGISTRATION RESULT
// ==================================================

function buildRegistrationResult(
    registration,
    storedEvent,
    legacyRecovered = false
) {

    return Object.freeze({

        outcome:
            registration.outcome,

        event:
            storedEvent,

        duplicate:
            registration.duplicate,

        deliveryDuplicate:
            registration.deliveryDuplicate,

        payloadDuplicate:
            registration.payloadDuplicate,

        providerEventId:
            registration.providerEventId,

        canonicalEventId:
            String(storedEvent.id),

        canonicalProviderEventId:
            storedEvent.provider_event_id,

        legacyRecovered

    });

}


// ==================================================
// 8. REGISTER DURABLE WEBHOOK EVENT
// ==================================================
//
// ATOMIC REGISTRATION:
//
// A. Acquire replay locks.
// B. Resolve delivery and payload identity.
// C. Create or reuse canonical event.
// D. Preserve immutable mappings.
// E. Commit through runTransaction.
//
// No Razorpay API calls occur in this transaction.
// ==================================================

async function registerWebhookEvent(
    pool,
    event
) {

    return runTransaction(

        pool,

        async client => {

            // --------------------------------------
            // A. RESOLVE AUTHENTICATED REPLAY
            // --------------------------------------

            const replay =
                await resolveWebhookReplay(

                    client,

                    event

                );


            // --------------------------------------
            // B. REGISTER NEW PAYLOAD
            // --------------------------------------

            if (

                replay.outcome ===
                    REPLAY_OUTCOMES.NEW_PAYLOAD

            ) {

                const inserted =
                    await insertCanonicalEvent(

                        client,

                        event

                    );


                const registration =
                    await completeReplayRegistration(

                        client,

                        event,

                        String(inserted.id)

                    );


                return buildRegistrationResult(

                    registration,

                    registration.event

                );

            }


            // --------------------------------------
            // C. REUSE EXISTING CANONICAL EVENT
            // --------------------------------------

            if (

                replay.outcome ===
                    REPLAY_OUTCOMES.DUPLICATE_DELIVERY ||

                replay.outcome ===
                    REPLAY_OUTCOMES.DUPLICATE_PAYLOAD

            ) {

                const stored =
                    replay.event;


                assertCanonicalIdentity(

                    stored,

                    event

                );


                // Preserve the existing recovery
                // exception for historical events.

                const recovered =
                    await recoverLegacyEvent(

                        client,

                        stored,

                        event

                    );


                const legacyRecovered =

                    stored.recovery_ready === false &&

                    recovered.recovery_ready === true;


                return buildRegistrationResult(

                    replay,

                    recovered,

                    legacyRecovered

                );

            }


            // --------------------------------------
            // D. REJECT UNKNOWN REPLAY OUTCOMES
            // --------------------------------------

            throw new PaymentError(

                "INVALID_WEBHOOK_REPLAY_OUTCOME",

                "Webhook registration failed.",

                500

            );

        }

    );

}


// ==================================================
// 9. SERIALIZE INTERNAL REGISTRATION RESULT
// ==================================================
//
// Preserve the existing response interface.
//
// Additional canonical delivery information
// will be exposed in the next integration step.
// ==================================================

function serializeWebhookResult(
    registration,
    authenticatedEvent
) {

    const event = registration.event;

    return Object.freeze({

        eventId:
            String(event.id),

        providerEventId:
            event.provider_event_id,

        eventType:
            event.event_type,

        processingStatus:
            event.processing_status,

        processingAttempts:
            event.processing_attempts,

        recoveryReady:
            event.recovery_ready === true,

        duplicate:
            registration.duplicate,

        supported:
            authenticatedEvent.supported,

        requiresReview:
            event.processing_status ===
                "review_required",

        terminal:
            [
                "processed",
                "ignored"
            ].includes(
                event.processing_status
            ),

        deliveryProviderEventId:
            registration.providerEventId,

        canonicalEventId:
            registration.canonicalEventId,

        canonicalProviderEventId:
            registration.canonicalProviderEventId,

        replayOutcome:
            registration.outcome,

        deliveryDuplicate:
            registration.deliveryDuplicate === true,

        payloadDuplicate:
            registration.payloadDuplicate === true,

        legacyRecovered:
            registration.legacyRecovered === true

    });

}

// ==================================================
// 10. CREATE WEBHOOK SERVICE
// ==================================================

function createPaymentWebhookService({

    pool,

    apiSecret,

    webhookSecret

} = {}) {

    validateDependencies(

        pool,

        apiSecret,

        webhookSecret

    );


    // ==============================================
    // RECEIVE AUTHENTICATED WEBHOOK
    // ==============================================

    async function receiveWebhook({

        rawBody,

        signature,

        eventId

    } = {}) {

        // ------------------------------------------
        // A. AUTHENTICATE INCOMING NOTIFICATION
        // ------------------------------------------

        const authenticatedEvent =
            authenticateWebhook({

                rawBody,

                signature,

                eventId,

                webhookSecret

            });


        // ------------------------------------------
        // B. REGISTER EVENT DURABLY
        // ------------------------------------------

        const registration =
            await registerWebhookEvent(

                pool,

                authenticatedEvent

            );


        // ------------------------------------------
        // C. RETURN COMMITTED REGISTRATION RESULT
        // ------------------------------------------

        return serializeWebhookResult(

            registration,

            authenticatedEvent

        );

    }


    // ==============================================
    // PUBLIC SERVICE INTERFACE
    // ==============================================

    return Object.freeze({

        receiveWebhook

    });

}


// ==================================================
// 11. LAZY RUNTIME INITIALIZATION
// ==================================================

let webhookServiceInstance = null;


function getPaymentWebhookService() {

    if (webhookServiceInstance !== null) {

        return webhookServiceInstance;

    }


    const pool =
        require("../config/db");


    webhookServiceInstance =
        createPaymentWebhookService({

            pool,

            apiSecret:
                process.env.RAZORPAY_KEY_SECRET,

            webhookSecret:
                process.env.RAZORPAY_WEBHOOK_SECRET

        });


    return webhookServiceInstance;

}


// ==================================================
// 12. PUBLIC EXPORTS
// ==================================================

module.exports = {

    SUPPORTED_EVENTS,

    createPaymentWebhookService,

    getPaymentWebhookService

};


// ==================================================
// END OF PAYMENT WEBHOOK SERVICE
// ==================================================
