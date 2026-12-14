"use strict";

// ==================================================
// THE PLANT PARK
// Webhook Completion Recovery Safeguard
// ==================================================

const {
    PaymentError,
    isValidRazorpayOrderId,
    isValidRazorpayPaymentId
} = require("./paymentValidation");

const {
    inspectRecoveryCompletion
} = require("./paymentRecoveryCompletion");


// ==================================================
// 1. SUPPORTED COMPLETION EVENTS
// ==================================================

const CAPTURE_EVENTS = Object.freeze([

    "payment.captured",

    "order.paid"

]);

const WEBHOOK_COMPLETION_OUTCOMES = Object.freeze({

    COMPLETED: "completed",

    NOT_COMPLETED: "not_completed",

    REVIEW_REQUIRED: "review_required",

    NOT_APPLICABLE: "not_applicable"

});


// ==================================================
// 2. BUILD IMMUTABLE RESULT
// ==================================================

function buildWebhookCompletionResult({

    eventId,

    attemptId = null,

    outcome,

    reason

}) {

    return Object.freeze({

        eventId,

        attemptId,

        outcome,

        reason,

        completed:
            outcome ===
                WEBHOOK_COMPLETION_OUTCOMES.COMPLETED,

        requiresReview:
            outcome ===
                WEBHOOK_COMPLETION_OUTCOMES.REVIEW_REQUIRED

    });

}


// ==================================================
// 3. VALIDATE EVENT REFERENCE
// ==================================================

function validateWebhookCompletionEventId(value) {

    if (

        typeof value !== "string" ||

        !/^[1-9][0-9]{0,18}$/.test(value) ||

        BigInt(value) > 9223372036854775807n

    ) {

        throw new PaymentError(

            "INVALID_WEBHOOK_EVENT_REFERENCE",

            "Invalid webhook event reference.",

            400

        );

    }

    return value;

}


// ==================================================
// 4. INSPECT COMMITTED WEBHOOK COMPLETION
// ==================================================
//
// TRANSACTION CONTRACT:
//
// The caller must:
//
// 1. Begin a database transaction.
// 2. Lock the exact webhook event.
// 3. Verify active claim or exhaustion eligibility.
// 4. Call this function using the same client.
// 5. Finalize the event before releasing the lock.
//
// No payment creation or inventory mutation occurs.
// ==================================================

async function inspectWebhookCompletion(

    client,

    eventId

) {

    if (

        !client ||

        typeof client.query !== "function"

    ) {

        throw new PaymentError(

            "INVALID_WEBHOOK_DATABASE_CLIENT",

            "Invalid webhook database client.",

            500

        );

    }

    const reference =
        validateWebhookCompletionEventId(eventId);


    // ----------------------------------------------
    // A. LOAD DURABLE WEBHOOK IDENTITY
    // ----------------------------------------------

    const eventResult = await client.query(

        `
        SELECT

            id::text AS id,

            event_type,

            provider_order_id,

            provider_payment_id,

            provider_refund_id,

            recovery_ready

        FROM public.payment_webhook_events

        WHERE id = $1::bigint

        FOR UPDATE
        `,

        [reference]

    );

    if (eventResult.rows.length !== 1) {

        throw new PaymentError(

            "WEBHOOK_COMPLETION_EVENT_NOT_FOUND",

            "Webhook completion event not found.",

            409

        );

    }

    const event = eventResult.rows[0];


    // ----------------------------------------------
    // B. PRESERVE NON-CAPTURE EVENT HANDLING
    // ----------------------------------------------

    if (!CAPTURE_EVENTS.includes(event.event_type)) {

        return buildWebhookCompletionResult({

            eventId: reference,

            outcome:
                WEBHOOK_COMPLETION_OUTCOMES.NOT_APPLICABLE,

            reason:
                "WEBHOOK_COMPLETION_NOT_APPLICABLE"

        });

    }


    // ----------------------------------------------
    // C. VALIDATE DURABLE PROVIDER IDENTITY
    // ----------------------------------------------

    if (

        event.recovery_ready !== true ||

        !isValidRazorpayOrderId(
            event.provider_order_id
        ) ||

        !isValidRazorpayPaymentId(
            event.provider_payment_id
        ) ||

        event.provider_refund_id !== null

    ) {

        return buildWebhookCompletionResult({

            eventId: reference,

            outcome:
                WEBHOOK_COMPLETION_OUTCOMES.REVIEW_REQUIRED,

            reason:
                "WEBHOOK_COMPLETION_IDENTITY_INVALID"

        });

    }


    // ----------------------------------------------
    // D. RESOLVE EXACT PAYMENT ATTEMPT
    // ----------------------------------------------

    const attemptResult = await client.query(

        `
        SELECT

            id::text AS attempt_id

        FROM public.payment_attempts

        WHERE razorpay_order_id = $1
        `,

        [event.provider_order_id]

    );

    if (attemptResult.rows.length === 0) {

        return buildWebhookCompletionResult({

            eventId: reference,

            outcome:
                WEBHOOK_COMPLETION_OUTCOMES.NOT_COMPLETED,

            reason:
                "WEBHOOK_PAYMENT_ATTEMPT_NOT_FOUND"

        });

    }

    if (attemptResult.rows.length !== 1) {

        return buildWebhookCompletionResult({

            eventId: reference,

            outcome:
                WEBHOOK_COMPLETION_OUTCOMES.REVIEW_REQUIRED,

            reason:
                "WEBHOOK_PAYMENT_MAPPING_CONFLICT"

        });

    }

    const attemptId =
        attemptResult.rows[0].attempt_id;


    // ----------------------------------------------
    // E. REUSE SHARED COMPLETION SAFEGUARD
    // ----------------------------------------------

    const completion =
        await inspectRecoveryCompletion(

            client,

            attemptId

        );

    if (completion.attemptId !== attemptId) {

        throw new PaymentError(

            "WEBHOOK_COMPLETION_ATTEMPT_MISMATCH",

            "Webhook completion attempt mismatch.",

            409

        );

    }


    // ----------------------------------------------
    // F. PRESERVE FINANCIAL REVIEW DECISIONS
    // ----------------------------------------------

    if (completion.requiresReview === true) {

        return buildWebhookCompletionResult({

            eventId: reference,

            attemptId,

            outcome:
                WEBHOOK_COMPLETION_OUTCOMES.REVIEW_REQUIRED,

            reason:
                completion.reason ??
                    "WEBHOOK_FINANCIAL_REVIEW_REQUIRED"

        });

    }

    if (

        completion.outcome === "not_completed" &&

        completion.completed === false

    ) {

        return buildWebhookCompletionResult({

            eventId: reference,

            attemptId,

            outcome:
                WEBHOOK_COMPLETION_OUTCOMES.NOT_COMPLETED,

            reason:
                "WEBHOOK_FULFILLMENT_NOT_COMPLETED"

        });

    }

    if (

        completion.outcome !== "completed" ||

        completion.completed !== true ||

        completion.requiresReview !== false ||

        !completion.transactionId

    ) {

        throw new PaymentError(

            "INVALID_WEBHOOK_COMPLETION_RESULT",

            "Invalid webhook completion result.",

            500

        );

    }


    // ----------------------------------------------
    // G. VALIDATE EXACT PAYMENT TRANSACTION
    // ----------------------------------------------

    const transactionResult = await client.query(

        `
        SELECT

            payment.id::text AS transaction_id,

            payment.payment_attempt_id::text
                AS attempt_id,

            payment.razorpay_payment_id,

            payment.provider_status,

            payment.processing_status,

            payment.amount_refunded_paise,

            attempt.razorpay_order_id

        FROM public.payment_transactions AS payment

        JOIN public.payment_attempts AS attempt

            ON attempt.id =
                payment.payment_attempt_id

        WHERE payment.id = $1::bigint

          AND payment.payment_attempt_id = $2::bigint
        `,

        [

            completion.transactionId,

            attemptId

        ]

    );

    if (transactionResult.rows.length !== 1) {

        return buildWebhookCompletionResult({

            eventId: reference,

            attemptId,

            outcome:
                WEBHOOK_COMPLETION_OUTCOMES.REVIEW_REQUIRED,

            reason:
                "WEBHOOK_COMPLETION_TRANSACTION_MISSING"

        });

    }

    const payment = transactionResult.rows[0];


    // ----------------------------------------------
    // H. VALIDATE EVENT-TO-PAYMENT BINDING
    // ----------------------------------------------

    if (

        payment.transaction_id !==
            completion.transactionId ||

        payment.attempt_id !== attemptId ||

        payment.razorpay_order_id !==
            event.provider_order_id ||

        payment.razorpay_payment_id !==
            event.provider_payment_id ||

        payment.provider_status !== "captured" ||

        payment.processing_status !== "completed" ||

        ![0, "0"].includes(
            payment.amount_refunded_paise
        )

    ) {

        return buildWebhookCompletionResult({

            eventId: reference,

            attemptId,

            outcome:
                WEBHOOK_COMPLETION_OUTCOMES.REVIEW_REQUIRED,

            reason:
                "WEBHOOK_COMPLETION_PAYMENT_CONFLICT"

        });

    }


    // ----------------------------------------------
    // I. VERIFIED COMMITTED FULFILLMENT
    // ----------------------------------------------

    return buildWebhookCompletionResult({

        eventId: reference,

        attemptId,

        outcome:
            WEBHOOK_COMPLETION_OUTCOMES.COMPLETED,

        reason:
            "WEBHOOK_ALREADY_FULFILLED"

    });

}


// ==================================================
// 5. MODULE EXPORTS
// ==================================================

module.exports = Object.freeze({

    CAPTURE_EVENTS,

    WEBHOOK_COMPLETION_OUTCOMES,

    buildWebhookCompletionResult,

    validateWebhookCompletionEventId,

    inspectWebhookCompletion

});


// ==================================================
// END OF WEBHOOK COMPLETION RECOVERY SAFEGUARD
// ==================================================