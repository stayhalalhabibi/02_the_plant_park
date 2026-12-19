
"use strict";

// ======================================================
// THE PLANT PARK
// CUSTOMER PAYMENT RECOVERY SERVICE
// ======================================================
//
// Customer-owned payment attempt discovery.
//
// This service does not:
// - Create Razorpay orders.
// - Create payment attempts.
// - Mark payments as captured.
// - Deduct inventory.
// - Directly fulfill orders.
//
// ======================================================

const {
    PaymentError,
    validateCustomerId,
    validateOrderId
} = require("../utils/paymentValidation");

const {
    validateAttemptId
} = require("../utils/paymentAttempts");

const {
    getPaymentService
} = require("./paymentService");


// ======================================================
// 1. CUSTOMER RECOVERY STATES
// ======================================================

const RECOVERY_STATES = Object.freeze({

    NO_ATTEMPT: "no_attempt",

    AWAITING_PAYMENT: "awaiting_payment",

    RECOVERY_PENDING: "recovery_pending",

    FULFILLED: "fulfilled",

    REVIEW_REQUIRED: "review_required"

});

const ATTEMPT_STATES = Object.freeze([

    "creating",

    "creation_unknown",

    "awaiting_payment",

    "captured",

    "completed",

    "review_required",

    "closed"

]);


// ======================================================
// 2. VALIDATE DEPENDENCIES
// ======================================================

function validateDependencies(pool, serviceProvider) {

    if (
        !pool ||
        typeof pool.query !== "function" ||
        typeof serviceProvider !== "function"
    ) {

        throw new PaymentError(
            "INVALID_CUSTOMER_RECOVERY_CONFIG",
            "Payment recovery is unavailable.",
            500
        );

    }

}


// ======================================================
// 3. CLASSIFY CUSTOMER PAYMENT STATUS
// ======================================================

function classifyRecoveryState(row) {

    if (!row || typeof row !== "object") {

        throw new PaymentError(
            "INVALID_RECOVERY_RECORD",
            "Payment status is unavailable.",
            503
        );

    }

    // Historical or contradictory attempt evidence
    // requires conservative handling.

    if (
        Number(row.attempt_count) > 1 ||
        row.attempt_state === "review_required" ||
        row.attempt_state === "closed" ||
        row.has_review_transaction === true
    ) {

        return RECOVERY_STATES.REVIEW_REQUIRED;

    }

    // A paid order alone is not sufficient proof
    // of completed V2 financial fulfillment.

    if (row.payment_status === "paid") {

        if (
            row.inventory_deducted === true &&
            row.attempt_state === "completed" &&
            row.has_fulfillment === true
        ) {

            return RECOVERY_STATES.FULFILLED;

        }

        return RECOVERY_STATES.REVIEW_REQUIRED;

    }

    // Contradictory financial evidence.

    if (
        row.inventory_deducted === true ||
        row.has_fulfillment === true ||
        row.attempt_state === "completed"
    ) {

        return RECOVERY_STATES.REVIEW_REQUIRED;

    }

    if (row.payment_status !== "pending") {

        return RECOVERY_STATES.REVIEW_REQUIRED;

    }

    // Do not treat legacy provider references
    // as new payment opportunities.

    if (row.attempt_id === null) {

        if (
            row.razorpay_order_id !== null ||
            row.razorpay_payment_id !== null
        ) {

            return RECOVERY_STATES.REVIEW_REQUIRED;

        }

        return RECOVERY_STATES.NO_ATTEMPT;

    }

    if (!ATTEMPT_STATES.includes(row.attempt_state)) {

        return RECOVERY_STATES.REVIEW_REQUIRED;

    }

    if (
        row.attempt_state === "awaiting_payment" &&
        row.has_payment_transaction !== true
    ) {

        return RECOVERY_STATES.AWAITING_PAYMENT;

    }

    return RECOVERY_STATES.RECOVERY_PENDING;

}


// ======================================================
// 4. SERIALIZE PUBLIC PAYMENT STATUS
// ======================================================

function serializeRecoveryStatus(row) {

    const state = classifyRecoveryState(row);

    const orderId = validateOrderId(row.order_id);

    const attemptId = row.attempt_id === null

        ? null

        : String(validateAttemptId(row.attempt_id));

    const messages = {

        no_attempt:
            "No durable payment attempt was found.",

        awaiting_payment:
            "An existing payment attempt is awaiting resolution.",

        recovery_pending:
            "Payment recovery remains pending.",

        fulfilled:
            "Payment and order fulfillment have been recorded.",

        review_required:
            "Payment requires manual review."

    };

    return Object.freeze({

        order_id: orderId,

        attempt_id: attemptId,

        state,

        fulfilled:
            state === RECOVERY_STATES.FULFILLED,

        requires_review:
            state === RECOVERY_STATES.REVIEW_REQUIRED,

        recovery_required:
            state !== RECOVERY_STATES.FULFILLED,

        // A read-only status response never authorizes
        // an automatic financial retry.

        safe_to_retry_automatically: false,

        message: messages[state]

    });

}


// ======================================================
// 5. CREATE CUSTOMER RECOVERY SERVICE
// ======================================================

function createCustomerPaymentRecoveryService({

    pool,

    serviceProvider = getPaymentService

} = {}) {

    validateDependencies(pool, serviceProvider);


    // ==================================================
    // A. DISCOVER CUSTOMER-OWNED PAYMENT STATUS
    // ==================================================

    async function getStatus(customerId, orderId) {

        customerId = validateCustomerId(customerId);

        orderId = validateOrderId(orderId);

        const result = await pool.query(

            `
            SELECT

                o.id AS order_id,

                o.payment_status,

                o.inventory_deducted,

                o.razorpay_order_id,

                o.razorpay_payment_id,

                pa.id::text AS attempt_id,

                pa.state AS attempt_state,

                (
                    SELECT COUNT(*)
                    FROM public.payment_attempts history
                    WHERE history.order_id = o.id
                ) AS attempt_count,

                EXISTS (
                    SELECT 1
                    FROM public.order_fulfillments f
                    WHERE f.order_id = o.id
                ) AS has_fulfillment,

                EXISTS (
                    SELECT 1
                    FROM public.payment_transactions pt
                    JOIN public.payment_attempts a
                      ON a.id = pt.payment_attempt_id
                    WHERE a.order_id = o.id
                ) AS has_payment_transaction,

                                (
                    EXISTS (
                        SELECT 1
                        FROM public.payment_attempts a
                        WHERE a.order_id = o.id
                          AND a.state = 'completed'
                          AND starts_with(
                              a.last_error_code,
                              'POST_FULFILLMENT_REVIEW_'
                          )
                    )

                    OR EXISTS (
                        SELECT 1
                        FROM public.payment_transactions pt
                        JOIN public.payment_attempts a
                          ON a.id = pt.payment_attempt_id
                        WHERE a.order_id = o.id
                          AND (
                              pt.processing_status IN (
                                  'review_required',
                                  'refund_pending',
                                  'refunded'
                              )
                              OR pt.provider_status = 'refunded'
                              OR pt.amount_refunded_paise > 0
                          )
                    )
                ) AS has_review_transaction

            FROM public.orders o

            LEFT JOIN LATERAL (

                SELECT id, state

                FROM public.payment_attempts

                WHERE order_id = o.id

                ORDER BY
                    (state <> 'closed') DESC,
                    id DESC

                LIMIT 1

            ) pa ON TRUE

            WHERE o.id = $1

              AND o.user_id = $2

            `,

            [orderId, customerId]

        );

        // Missing and foreign-owned orders receive
        // the same public response.

        if (result.rows.length !== 1) {

            throw new PaymentError(

                "ORDER_NOT_FOUND",

                "Order not found.",

                404

            );

        }

        return serializeRecoveryStatus(
            result.rows[0]
        );

    }


    // ==================================================
    // B. RECONCILE EXISTING CUSTOMER PAYMENT
    // ==================================================

    async function reconcile(
        customerId,
        orderId,
        attemptId
    ) {

        customerId = validateCustomerId(customerId);

        orderId = validateOrderId(orderId);

        attemptId = String(
            validateAttemptId(attemptId)
        );

        // Verify ownership before accessing
        // the central reconciliation service.

        const current = await getStatus(

            customerId,

            orderId

        );

        if (
            current.attempt_id === null ||
            current.attempt_id !== attemptId
        ) {

            throw new PaymentError(

                "PAYMENT_ATTEMPT_NOT_FOUND",

                "Payment attempt not found.",

                404

            );

        }

        // Never run automatic reconciliation
        // against a manual-review decision.

        if (
            current.requires_review ||
            current.fulfilled
        ) {

            return Object.freeze({

                outcome: "status_only",

                status: current

            });

        }

        // Linked payment attempts require
        // payment discovery by the recovery worker,
        // not another provider-order creation.

        if (
            current.state ===
                RECOVERY_STATES.AWAITING_PAYMENT
        ) {

            return Object.freeze({

                outcome: "status_only",

                status: current

            });

        }

        const service = serviceProvider();

        if (
            !service ||
            typeof service.reconcileAttempt !==
                "function"
        ) {

            throw new PaymentError(

                "INVALID_PAYMENT_SERVICE",

                "Payment recovery is unavailable.",

                503

            );

        }

        // The existing service revalidates ownership,
        // attempt identity and reconciliation state.

        const result = await service.reconcileAttempt(

            customerId,

            orderId,

            attemptId

        );

        const allowedOutcomes = [

            "linked",

            "already_processed",

            "not_found",

            "search_incomplete",

            "ambiguous",

            "conflict"

        ];

        if (
            !result ||
            !allowedOutcomes.includes(result.outcome) ||
            String(result.attemptId) !== attemptId
        ) {

            throw new PaymentError(

                "INVALID_RECONCILIATION_RESULT",

                "Payment recovery requires inspection.",

                503

            );

        }

        // Re-read durable financial state after
        // reconciliation instead of trusting a
        // transient provider response.

        const updated = await getStatus(

            customerId,

            orderId

        );

        return Object.freeze({

            outcome: result.outcome,

            requires_review:

                result.requiresReview === true ||

                result.outcome === "ambiguous" ||

                result.outcome === "conflict" ||

                updated.requires_review,

            status: updated

        });

    }


    // ==================================================
    // C. PUBLIC SERVICE INTERFACE
    // ==================================================

    return Object.freeze({

        getStatus,

        reconcile

    });

}


// ======================================================
// 6. LAZY RUNTIME INITIALIZATION
// ======================================================

let instance = null;

function getCustomerPaymentRecoveryService() {

    if (instance !== null) {

        return instance;

    }

    const pool = require("../config/db");

    instance = createCustomerPaymentRecoveryService({

        pool

    });

    return instance;

}


// ======================================================
// 7. PUBLIC EXPORTS
// ======================================================

module.exports = Object.freeze({

    RECOVERY_STATES,

    classifyRecoveryState,

    serializeRecoveryStatus,

    createCustomerPaymentRecoveryService,

    getCustomerPaymentRecoveryService

});
