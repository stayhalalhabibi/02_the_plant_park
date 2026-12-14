
"use strict";

// ==================================================
// THE PLANT PARK
// ADMIN PAYMENT MANAGEMENT SERVICE
// ==================================================

const {
    PaymentError
} = require("../utils/paymentValidation");

const {
    validateAttemptId
} = require("../utils/paymentAttempts");

const {
    parsePagination
} = require("../utils/inputValidation");


// ==================================================
// 1. PAYMENT STATES
// ==================================================

const ATTEMPT_STATES = Object.freeze([

    "creating",
    "creation_unknown",
    "awaiting_payment",
    "captured",
    "completed",
    "review_required",
    "closed"

]);

const TRANSACTION_STATES = Object.freeze([

    "observed",
    "completed",
    "review_required",
    "refund_pending",
    "refunded"

]);

const WEBHOOK_STATES = Object.freeze([

    "received",
    "processing",
    "processed",
    "retry_required",
    "ignored"

]);


// ==================================================
// 2. VALIDATE LIST PARAMETERS
// ==================================================

function validateListParameters(
    query,
    allowedStates
) {

    const pagination = parsePagination(query);

    if (
        !pagination ||
        pagination.limit > 100 ||
        pagination.offset > 100000
    ) {

        throw new PaymentError(

            "INVALID_PAGINATION",

            "Invalid pagination parameters.",

            400

        );

    }

    const state = query.state ?? null;

    if (
        state !== null &&
        !allowedStates.includes(state)
    ) {

        throw new PaymentError(

            "INVALID_PAYMENT_STATE",

            "Invalid payment state filter.",

            400

        );

    }

    return {

        ...pagination,

        state

    };

}


// ==================================================
// 3. CREATE ADMIN PAYMENT SERVICE
// ==================================================

function createAdminPaymentService({

    pool

} = {}) {

    if (
        !pool ||
        typeof pool.query !== "function"
    ) {

        throw new TypeError(
            "A valid database pool is required."
        );

    }


    // ==============================================
    // A. PAYMENT OVERVIEW
    // ==============================================

    async function getOverview() {

        const result = await pool.query(`

            SELECT

                (
                    SELECT COUNT(*)::text
                    FROM public.payment_attempts
                ) AS total_attempts,

                (
                    SELECT COUNT(*)::text
                    FROM public.payment_attempts
                    WHERE state IN (
                        'creating',
                        'creation_unknown'
                    )
                ) AS unresolved_attempts,

                (
                    SELECT COUNT(*)::text
                    FROM public.payment_attempts
                    WHERE state = 'awaiting_payment'
                ) AS awaiting_payment,

                (
                    SELECT COUNT(*)::text
                    FROM public.payment_attempts
                    WHERE state = 'captured'
                ) AS captured_attempts,

                (
                    SELECT COUNT(*)::text
                    FROM public.payment_attempts
                    WHERE state = 'completed'
                ) AS completed_attempts,

                (
                    SELECT COUNT(*)::text
                    FROM public.payment_attempts
                    WHERE state = 'review_required'
                ) AS review_required,

                (
                    SELECT COUNT(*)::text
                    FROM public.payment_transactions
                ) AS total_transactions,

                (
                    SELECT COUNT(*)::text
                    FROM public.payment_webhook_events
                    WHERE processing_status IN (
                        'received',
                        'processing',
                        'retry_required'
                    )
                ) AS pending_webhooks

        `);

        return result.rows[0];

    }


    // ==============================================
    // B. LIST PAYMENT ATTEMPTS
    // ==============================================

    async function listAttempts(query = {}) {

        const {
            page,
            limit,
            offset,
            state
        } = validateListParameters(

            query,

            ATTEMPT_STATES

        );

        const result = await pool.query(`

            SELECT

                id::text AS id,

                order_id,

                amount_paise::text AS amount_paise,

                currency,

                razorpay_order_id,

                state,

                last_error_code,

                created_at,

                updated_at

            FROM public.payment_attempts

            WHERE (
                $1::text IS NULL
                OR state = $1
            )

            ORDER BY id DESC

            LIMIT $2 OFFSET $3

        `, [

            state,

            limit + 1,

            offset

        ]);

        return {

            attempts: result.rows.slice(0, limit),

            pagination: {

                page,

                limit,

                hasMore: result.rows.length > limit

            }

        };

    }


    // ==============================================
    // C. GET INDIVIDUAL PAYMENT ATTEMPT
    // ==============================================

    async function getAttempt(attemptId) {

        const id = validateAttemptId(attemptId);

        const result = await pool.query(`

            SELECT

                id::text AS id,

                order_id,

                amount_paise::text AS amount_paise,

                currency,

                razorpay_order_id,

                state,

                last_error_code,

                created_at,

                updated_at,

                provider_linked_at,

                closed_at

            FROM public.payment_attempts

            WHERE id = $1

        `, [id]);

        if (result.rows.length !== 1) {

            throw new PaymentError(

                "PAYMENT_ATTEMPT_NOT_FOUND",

                "Payment attempt not found.",

                404

            );

        }

        return result.rows[0];

    }


    // ==============================================
    // D. LIST PAYMENT TRANSACTIONS
    // ==============================================

    async function listTransactions(query = {}) {

        const {
            page,
            limit,
            offset,
            state
        } = validateListParameters(

            query,

            TRANSACTION_STATES

        );

        const result = await pool.query(`

            SELECT

                pt.id::text AS id,

                pt.payment_attempt_id::text
                    AS payment_attempt_id,

                pa.order_id,

                pt.razorpay_payment_id,

                pt.amount_paise::text
                    AS amount_paise,

                pt.currency,

                pt.provider_status,

                pt.processing_status,

                pt.amount_refunded_paise::text
                    AS amount_refunded_paise,

                pt.verified_at,

                pt.created_at,

                pt.updated_at,

                pt.processed_at

            FROM public.payment_transactions pt

            INNER JOIN public.payment_attempts pa

                ON pa.id = pt.payment_attempt_id

            WHERE (
                $1::text IS NULL
                OR pt.processing_status = $1
            )

            ORDER BY pt.id DESC

            LIMIT $2 OFFSET $3

        `, [

            state,

            limit + 1,

            offset

        ]);

        return {

            transactions:
                result.rows.slice(0, limit),

            pagination: {

                page,

                limit,

                hasMore: result.rows.length > limit

            }

        };

    }


    // ==============================================
    // E. LIST WEBHOOK EVENTS
    // ==============================================

    async function listWebhookEvents(query = {}) {

        const {
            page,
            limit,
            offset,
            state
        } = validateListParameters(

            query,

            WEBHOOK_STATES

        );

        const result = await pool.query(`

            SELECT

                id::text AS id,

                provider_event_id,

                event_type,

                processing_status,

                processing_attempts,

                last_error_code,

                received_at,

                updated_at,

                processed_at

            FROM public.payment_webhook_events

            WHERE (
                $1::text IS NULL
                OR processing_status = $1
            )

            ORDER BY id DESC

            LIMIT $2 OFFSET $3

        `, [

            state,

            limit + 1,

            offset

        ]);

        return {

            events: result.rows.slice(0, limit),

            pagination: {

                page,

                limit,

                hasMore: result.rows.length > limit

            }

        };

    }


    // ==============================================
    // F. PUBLIC SERVICE INTERFACE
    // ==============================================

    return Object.freeze({

        getOverview,

        listAttempts,

        getAttempt,

        listTransactions,

        listWebhookEvents

    });

}


// ==================================================
// 4. RUNTIME SERVICE INITIALIZATION
// ==================================================

let adminPaymentServiceInstance = null;

function getAdminPaymentService() {

    if (adminPaymentServiceInstance === null) {

        const pool = require("../config/db");

        adminPaymentServiceInstance =
            createAdminPaymentService({

                pool

            });

    }

    return adminPaymentServiceInstance;

}


// ==================================================
// 5. PUBLIC EXPORTS
// ==================================================

module.exports = {

    createAdminPaymentService,

    getAdminPaymentService

};
