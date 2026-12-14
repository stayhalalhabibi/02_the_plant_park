
"use strict";

// ==================================================
// THE PLANT PARK
// DURABLE WEBHOOK REPLAY REGISTRY
// ==================================================
//
// RESPONSIBILITIES:
//
// 1. Validate authenticated delivery identity.
// 2. Serialize concurrent webhook registration.
// 3. Detect conflicting event identities.
// 4. Resolve canonical payload events.
// 5. Preserve immutable delivery mappings.
// 6. Support atomic registration and crash recovery.
//
// INTERNAL DATABASE UTILITY ONLY.
//
// All database operations must use the same
// transaction client.
//
// ==================================================

const {
    PaymentError
} = require("./paymentValidation");

const {
    isPlainObject,
    isValidBigIntId
} = require("./inputValidation");

const {
    validateWebhookEventId
} = require("./paymentSignature");


// ==================================================
// 1. REPLAY REGISTRATION OUTCOMES
// ==================================================

const REPLAY_OUTCOMES = Object.freeze({

    NEW_PAYLOAD:
        "new_payload",

    DUPLICATE_DELIVERY:
        "duplicate_delivery",

    DUPLICATE_PAYLOAD:
        "duplicate_payload"

});


// ==================================================
// 2. ADVISORY LOCK NAMESPACE
// ==================================================

// Dedicated namespace for webhook registration.
// Separate from checkout and migration locks.

const WEBHOOK_REPLAY_LOCK_NAMESPACE = 20261216;


// ==================================================
// 3. VALIDATE TRANSACTION CLIENT
// ==================================================

function validateClient(client) {

    if (

        !client ||

        typeof client.query !== "function"

    ) {

        throw new PaymentError(

            "INVALID_REPLAY_DATABASE_CLIENT",

            "Webhook registration is unavailable.",

            500

        );

    }

}


// ==================================================
// 4. VALIDATE PAYLOAD HASH
// ==================================================

function validatePayloadHash(payloadHash) {

    if (

        typeof payloadHash !== "string" ||

        !/^[0-9a-f]{64}$/.test(payloadHash)

    ) {

        throw new PaymentError(

            "INVALID_WEBHOOK_PAYLOAD_HASH",

            "Invalid webhook payload identity.",

            400

        );

    }

    return payloadHash;

}


// ==================================================
// 5. VALIDATE CANONICAL EVENT ID
// ==================================================

function validateCanonicalEventId(eventId) {

    if (!isValidBigIntId(eventId)) {

        throw new PaymentError(

            "INVALID_CANONICAL_EVENT_ID",

            "Invalid canonical webhook event.",

            500

        );

    }

    return String(eventId);

}


// ==================================================
// 6. VALIDATE REPLAY IDENTITY
// ==================================================

function validateReplayIdentity(event) {

    if (!isPlainObject(event)) {

        throw new PaymentError(

            "INVALID_WEBHOOK_REPLAY_IDENTITY",

            "Invalid webhook identity.",

            400

        );

    }

    return Object.freeze({

        providerEventId:
            validateWebhookEventId(
                event.providerEventId
            ),

        payloadHash:
            validatePayloadHash(
                event.payloadHash
            )

    });

}


// ==================================================
// 7. ACQUIRE REGISTRATION LOCKS
// ==================================================
//
// Lock both:
//
// A. Provider event identity.
// B. Authenticated payload hash.
//
// Calculate and sort actual advisory lock keys
// before acquiring them.
//
// This maintains consistent lock ordering even
// when hash collisions occur.
//
// Locks are automatically released when the
// surrounding transaction commits or rolls back.
//
// ==================================================

async function acquireReplayLocks(
    client,
    event
) {

    validateClient(client);

    const identity =
        validateReplayIdentity(event);


    const result = await client.query(
        `
        SELECT DISTINCT lock_key

        FROM (

            SELECT hashtext($1::text) AS lock_key

            UNION ALL

            SELECT hashtext($2::text) AS lock_key

        ) AS replay_keys

        ORDER BY lock_key ASC
        `,
        [
            `delivery:${identity.providerEventId}`,

            `payload:${identity.payloadHash}`
        ]
    );


    if (

        result.rows.length < 1 ||

        result.rows.length > 2

    ) {

        throw new PaymentError(

            "WEBHOOK_REPLAY_LOCK_FAILED",

            "Webhook registration is unavailable.",

            503

        );

    }


    for (const row of result.rows) {

        if (!Number.isInteger(row.lock_key)) {

            throw new PaymentError(

                "INVALID_WEBHOOK_REPLAY_LOCK",

                "Webhook registration is unavailable.",

                500

            );

        }


        await client.query(
            `
            SELECT pg_advisory_xact_lock(
                $1::integer,
                $2::integer
            )
            `,
            [
                WEBHOOK_REPLAY_LOCK_NAMESPACE,

                row.lock_key
            ]
        );

    }


    return identity;

}


// ==================================================
// 8. FIND EXISTING DELIVERY
// ==================================================

async function findDelivery(
    client,
    providerEventId
) {

    validateClient(client);

    providerEventId =
        validateWebhookEventId(
            providerEventId
        );


    const result = await client.query(
        `
        SELECT

            provider_event_id,

            canonical_event_id::text
                AS canonical_event_id,

            payload_sha256,

            received_at

        FROM public.payment_webhook_deliveries

        WHERE provider_event_id = $1
        `,
        [
            providerEventId
        ]
    );


    return result.rows[0] || null;

}


// ==================================================
// 9. FIND CANONICAL PAYLOAD
// ==================================================

async function findCanonicalPayload(
    client,
    payloadHash
) {

    validateClient(client);

    payloadHash =
        validatePayloadHash(payloadHash);


    const result = await client.query(
        `
        SELECT

            payload_sha256,

            canonical_event_id::text
                AS canonical_event_id,

            created_at

        FROM public.payment_webhook_payloads

        WHERE payload_sha256 = $1
        `,
        [
            payloadHash
        ]
    );


    return result.rows[0] || null;

}


// ==================================================
// 10. LOAD CANONICAL PROCESSING EVENT
// ==================================================
//
// Lock the existing event before inspecting or
// recovering its processing state.
//
// ==================================================

async function loadCanonicalEvent(
    client,
    canonicalEventId,
    payloadHash
) {

    validateClient(client);

    canonicalEventId =
        validateCanonicalEventId(
            canonicalEventId
        );

    payloadHash =
        validatePayloadHash(payloadHash);


    const result = await client.query(
        `
        SELECT *

        FROM public.payment_webhook_events

        WHERE id = $1::bigint

          AND payload_sha256 = $2

        FOR UPDATE
        `,
        [
            canonicalEventId,

            payloadHash
        ]
    );


    if (result.rows.length !== 1) {

        throw new PaymentError(

            "CANONICAL_WEBHOOK_EVENT_NOT_FOUND",

            "Webhook requires reconciliation.",

            503

        );

    }


    return result.rows[0];

}


// ==================================================
// 11. ASSERT CANONICAL EVENT IDENTITY
// ==================================================

function assertCanonicalIdentity(
    stored,
    event
) {

    const identity =
        validateReplayIdentity(event);


    if (

        !stored ||

        stored.payload_sha256 !==
            identity.payloadHash ||

        stored.event_type !==
            event.eventType

    ) {

        throw new PaymentError(

            "WEBHOOK_EVENT_CONFLICT",

            "Webhook event identity conflict.",

            409

        );

    }


    // Preserve previously recorded provider IDs.
    //
    // Legacy events may have missing identities.
    // Existing non-null identities cannot conflict
    // with newly authenticated evidence.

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


    for (const [existing, incoming] of identityPairs) {

        if (

            existing !== null &&

            existing !== undefined &&

            existing !== incoming

        ) {

            throw new PaymentError(

                "WEBHOOK_PROVIDER_IDENTITY_CONFLICT",

                "Webhook provider identity conflict.",

                409

            );

        }

    }


    return true;

}


// ==================================================
// 12. REGISTER CANONICAL PAYLOAD
// ==================================================
//
// Call only after:
//
// 1. Acquiring registration locks.
// 2. Confirming that the payload is new.
// 3. Creating the canonical processing event.
//
// All three operations must share one transaction.
//
// ==================================================

async function registerCanonicalPayload(
    client,
    payloadHash,
    canonicalEventId
) {

    validateClient(client);

    payloadHash =
        validatePayloadHash(payloadHash);

    canonicalEventId =
        validateCanonicalEventId(
            canonicalEventId
        );


    const result = await client.query(
        `
        INSERT INTO public.payment_webhook_payloads (

            payload_sha256,

            canonical_event_id

        )

        VALUES (
            $1,
            $2::bigint
        )

        RETURNING

            payload_sha256,

            canonical_event_id::text
                AS canonical_event_id,

            created_at
        `,
        [
            payloadHash,

            canonicalEventId
        ]
    );


    if (result.rows.length !== 1) {

        throw new PaymentError(

            "WEBHOOK_PAYLOAD_REGISTRATION_FAILED",

            "Webhook registration failed.",

            503

        );

    }


    return result.rows[0];

}


// ==================================================
// 13. REGISTER DELIVERY IDENTITY
// ==================================================
//
// Existing mappings are immutable.
//
// Never overwrite an existing delivery ID.
//
// ==================================================

async function registerDelivery(
    client,
    event,
    canonicalEventId
) {

    validateClient(client);

    const identity =
        validateReplayIdentity(event);

    canonicalEventId =
        validateCanonicalEventId(
            canonicalEventId
        );


    const result = await client.query(
        `
        INSERT INTO public.payment_webhook_deliveries (

            provider_event_id,

            canonical_event_id,

            payload_sha256

        )

        VALUES (
            $1,
            $2::bigint,
            $3
        )

        RETURNING

            provider_event_id,

            canonical_event_id::text
                AS canonical_event_id,

            payload_sha256,

            received_at
        `,
        [
            identity.providerEventId,

            canonicalEventId,

            identity.payloadHash
        ]
    );


    if (result.rows.length !== 1) {

        throw new PaymentError(

            "WEBHOOK_DELIVERY_REGISTRATION_FAILED",

            "Webhook registration failed.",

            503

        );

    }


    return result.rows[0];

}


// ==================================================
// 14. RESOLVE WEBHOOK REPLAY
// ==================================================
//
// This function must run inside an existing
// database transaction.
//
// Outcomes:
//
// A. Duplicate delivery:
//    Same event ID and payload.
//
// B. Duplicate payload:
//    Different event ID but identical payload.
//
// C. New payload:
//    Caller must create the canonical event
//    and register both immutable mappings.
//
// ==================================================

async function resolveWebhookReplay(
    client,
    event
) {

    // ----------------------------------------------
    // A. SERIALIZE CONCURRENT REGISTRATION
    // ----------------------------------------------

    const identity =
        await acquireReplayLocks(
            client,
            event
        );


    // ----------------------------------------------
    // B. CHECK EXISTING DELIVERY IDENTITY
    // ----------------------------------------------

    const delivery =
        await findDelivery(
            client,
            identity.providerEventId
        );


    if (delivery !== null) {

        // Same event ID with a different payload
        // is a conflict, not a valid replay.

        if (

            delivery.payload_sha256 !==
                identity.payloadHash

        ) {

            throw new PaymentError(

                "WEBHOOK_EVENT_CONFLICT",

                "Webhook event identity conflict.",

                409

            );

        }


        const stored =
            await loadCanonicalEvent(

                client,

                delivery.canonical_event_id,

                identity.payloadHash

            );


        assertCanonicalIdentity(
            stored,
            event
        );


        return Object.freeze({

            outcome:
                REPLAY_OUTCOMES.DUPLICATE_DELIVERY,

            duplicate: true,

            deliveryDuplicate: true,

            payloadDuplicate: true,

            providerEventId:
                identity.providerEventId,

            canonicalEventId:
                String(stored.id),

            event:
                stored

        });

    }


    // ----------------------------------------------
    // C. CHECK EXISTING CANONICAL PAYLOAD
    // ----------------------------------------------

    const payload =
        await findCanonicalPayload(

            client,

            identity.payloadHash

        );


    if (payload !== null) {

        const stored =
            await loadCanonicalEvent(

                client,

                payload.canonical_event_id,

                identity.payloadHash

            );


        assertCanonicalIdentity(
            stored,
            event
        );


        // Preserve the additional provider event ID
        // without creating another processing event.

        await registerDelivery(

            client,

            event,

            String(stored.id)

        );


        return Object.freeze({

            outcome:
                REPLAY_OUTCOMES.DUPLICATE_PAYLOAD,

            duplicate: true,

            deliveryDuplicate: false,

            payloadDuplicate: true,

            providerEventId:
                identity.providerEventId,

            canonicalEventId:
                String(stored.id),

            event:
                stored

        });

    }


    // ----------------------------------------------
    // D. NEW AUTHENTICATED PAYLOAD
    // ----------------------------------------------
    //
    // The caller must create and register the event
    // before committing the current transaction.
    //
    // Registration locks remain held.
    // ----------------------------------------------

    return Object.freeze({

        outcome:
            REPLAY_OUTCOMES.NEW_PAYLOAD,

        duplicate: false,

        deliveryDuplicate: false,

        payloadDuplicate: false,

        providerEventId:
            identity.providerEventId,

        canonicalEventId: null,

        event: null

    });

}


// ==================================================
// 15. COMPLETE NEW CANONICAL REGISTRATION
// ==================================================
//
// Called after resolveWebhookReplay returns
// NEW_PAYLOAD and the caller inserts the new
// payment_webhook_events record.
//
// ==================================================

async function completeReplayRegistration(
    client,
    event,
    canonicalEventId
) {

    validateClient(client);

    const identity =
        validateReplayIdentity(event);

    canonicalEventId =
        validateCanonicalEventId(
            canonicalEventId
        );


    const stored =
        await loadCanonicalEvent(

            client,

            canonicalEventId,

            identity.payloadHash

        );


    assertCanonicalIdentity(
        stored,
        event
    );


    if (

        stored.provider_event_id !==
            identity.providerEventId

    ) {

        throw new PaymentError(

            "CANONICAL_DELIVERY_IDENTITY_CONFLICT",

            "Webhook registration conflict.",

            409

        );

    }


    // ----------------------------------------------
    // A. REGISTER CANONICAL PAYLOAD
    // ----------------------------------------------

    await registerCanonicalPayload(

        client,

        identity.payloadHash,

        canonicalEventId

    );


    // ----------------------------------------------
    // B. REGISTER ORIGINAL DELIVERY IDENTITY
    // ----------------------------------------------

    await registerDelivery(

        client,

        event,

        canonicalEventId

    );


    // ----------------------------------------------
    // C. RETURN DURABLE REGISTRATION RESULT
    // ----------------------------------------------

    return Object.freeze({

        outcome:
            REPLAY_OUTCOMES.NEW_PAYLOAD,

        duplicate: false,

        deliveryDuplicate: false,

        payloadDuplicate: false,

        providerEventId:
            identity.providerEventId,

        canonicalEventId,

        event:
            stored

    });

}


// ==================================================
// 16. PUBLIC EXPORTS
// ==================================================

module.exports = Object.freeze({

    REPLAY_OUTCOMES,

    validatePayloadHash,

    validateCanonicalEventId,

    validateReplayIdentity,

    acquireReplayLocks,

    findDelivery,

    findCanonicalPayload,

    loadCanonicalEvent,

    assertCanonicalIdentity,

    registerCanonicalPayload,

    registerDelivery,

    resolveWebhookReplay,

    completeReplayRegistration

});


// ==================================================
// END OF WEBHOOK REPLAY REGISTRY
// ==================================================
