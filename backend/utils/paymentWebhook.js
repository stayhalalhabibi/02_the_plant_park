
"use strict";

// ==================================================
// THE PLANT PARK
// SECURE PAYMENT WEBHOOK SERVICE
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

    // Authenticate original bytes before parsing.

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

        eventType: payload.event,

        payloadHash,

        supported:
            SUPPORTED_EVENTS.includes(payload.event),

        ...identity

    });

}


// ==================================================
// 5. REGISTER DURABLE WEBHOOK EVENT
// ==================================================

async function registerWebhookEvent(pool, event) {

    return runTransaction(pool, async client => {

        // A. Persist authenticated recovery information.

        const inserted = await client.query(`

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
                $6, $7, $8, $9,

                CASE
                    WHEN $8 = 'ignored'
                    THEN statement_timestamp()
                    ELSE NULL
                END

            )

            ON CONFLICT (provider_event_id)
            DO NOTHING

            RETURNING *

        `, [

            event.providerEventId,
            event.eventType,
            event.payloadHash,
            event.providerOrderId,
            event.providerPaymentId,
            event.providerRefundId,
            event.recoveryReady,
            event.processingStatus,
            event.errorCode

        ]);

        if (inserted.rows.length === 1) {

            return {
                event: inserted.rows[0],
                duplicate: false
            };

        }


        // B. Retrieve existing event under row lock.

        const existing = await client.query(`

            SELECT *
            FROM public.payment_webhook_events
            WHERE provider_event_id = $1
            FOR UPDATE

        `, [event.providerEventId]);

        if (existing.rows.length !== 1) {

            throw new PaymentError(

                "WEBHOOK_REGISTRATION_CONFLICT",

                "Webhook requires reconciliation.",

                503

            );

        }

        const stored = existing.rows[0];


        // C. Protect immutable event identity.

        if (
            stored.event_type !== event.eventType ||
            stored.payload_sha256 !== event.payloadHash
        ) {

            throw new PaymentError(

                "WEBHOOK_EVENT_CONFLICT",

                "Webhook event identity conflict.",

                409

            );

        }


        // D. Protect previously stored provider IDs.

        const identityPairs = [

            [
                stored.provider_order_id,
                event.providerOrderId
            ],

            [
                stored.provider_payment_id,
                event.providerPaymentId
            ],

            [
                stored.provider_refund_id,
                event.providerRefundId
            ]

        ];

        for (const [previous, incoming] of identityPairs) {

            if (
                previous !== null &&
                previous !== incoming
            ) {

                throw new PaymentError(

                    "WEBHOOK_PROVIDER_ID_CONFLICT",

                    "Webhook provider identity conflict.",

                    409

                );

            }

        }


        // E. Recover eligible historical events
        // from an authenticated identical redelivery.

        if (
            stored.processing_status === "review_required" &&

            stored.last_error_code ===
                "LEGACY_RECOVERY_DATA_MISSING" &&

            stored.recovery_ready === false &&

            event.recoveryReady === true
        ) {

            const recovered = await client.query(`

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

                WHERE id = $1

                RETURNING *

            `, [

                stored.id,
                event.providerOrderId,
                event.providerPaymentId,
                event.providerRefundId

            ]);

            if (recovered.rows.length !== 1) {

                throw new PaymentError(

                    "WEBHOOK_RECOVERY_CONFLICT",

                    "Webhook recovery failed.",

                    503

                );

            }

            return {

                event: recovered.rows[0],

                duplicate: true

            };

        }


        // F. Preserve existing processing state.
        // Duplicate deliveries must not reset claims,
        // retries, completed events or manual reviews.

        return {

            event: stored,

            duplicate: true

        };

    });

}


// ==================================================
// 6. SERIALIZE INTERNAL REGISTRATION RESULT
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
            event.processing_status === "review_required",

        terminal:
            ["processed", "ignored"].includes(
                event.processing_status
            )

    });

}


// ==================================================
// 7. CREATE WEBHOOK SERVICE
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

        // A. Authenticate incoming notification.

        const authenticatedEvent =
            authenticateWebhook({

                rawBody,

                signature,

                eventId,

                webhookSecret

            });


        // B. Register event durably.

        const registration =
            await registerWebhookEvent(

                pool,

                authenticatedEvent

            );


        // C. Return internal registration result.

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
// 8. RUNTIME SERVICE INITIALIZATION
// ==================================================

let webhookServiceInstance = null;


function getPaymentWebhookService() {

    if (webhookServiceInstance !== null) {

        return webhookServiceInstance;

    }

    const pool = require("../config/db");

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
// 9. PUBLIC EXPORTS
// ==================================================

module.exports = {

    SUPPORTED_EVENTS,

    createPaymentWebhookService,

    getPaymentWebhookService

};
