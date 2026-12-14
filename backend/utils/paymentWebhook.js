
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

    // Verify original bytes before parsing.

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

    return Object.freeze({

        providerEventId,

        eventType:
            payload.event,

        payloadHash,

        supported:
            SUPPORTED_EVENTS.includes(
                payload.event
            )

    });

}


// ==================================================
// 5. REGISTER DURABLE WEBHOOK EVENT
// ==================================================

async function registerWebhookEvent(
    pool,
    event
) {

    return runTransaction(

        pool,

        async client => {

            // --------------------------------------
            // A. INSERT EVENT IF NOT ALREADY PRESENT
            // --------------------------------------

            const inserted =
                await client.query(

                    `
                    INSERT INTO
                        public.payment_webhook_events (
                            provider_event_id,
                            event_type,
                            payload_sha256
                        )
                    VALUES ($1, $2, $3)
                    ON CONFLICT (provider_event_id)
                    DO NOTHING
                    RETURNING *
                    `,

                    [

                        event.providerEventId,

                        event.eventType,

                        event.payloadHash

                    ]

                );


            if (inserted.rows.length === 1) {

                return {

                    event: inserted.rows[0],

                    duplicate: false

                };

            }


            // --------------------------------------
            // B. RETRIEVE EXISTING EVENT
            // --------------------------------------

            const existing =
                await client.query(

                    `
                    SELECT *
                    FROM public.payment_webhook_events
                    WHERE provider_event_id = $1
                    FOR UPDATE
                    `,

                    [event.providerEventId]

                );


            if (existing.rows.length !== 1) {

                throw new PaymentError(

                    "WEBHOOK_REGISTRATION_CONFLICT",

                    "Webhook requires reconciliation.",

                    503

                );

            }


            const stored = existing.rows[0];


            // --------------------------------------
            // C. PROTECT IMMUTABLE EVENT IDENTITY
            // --------------------------------------

            if (

                stored.event_type !==
                    event.eventType ||

                stored.payload_sha256 !==
                    event.payloadHash

            ) {

                throw new PaymentError(

                    "WEBHOOK_EVENT_CONFLICT",

                    "Webhook event identity conflict.",

                    409

                );

            }


            // --------------------------------------
            // D. RETURN EXISTING EVENT
            // --------------------------------------

            return {

                event: stored,

                duplicate: true

            };

        }

    );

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

        duplicate:
            registration.duplicate,

        supported:
            authenticatedEvent.supported,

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
