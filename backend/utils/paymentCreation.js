"use strict";

const {
    PaymentError,
    PAYMENT_CURRENCY,
    validateCustomerId,
    validateOrderId,
    normalizeStoredAmountPaise,
    isValidRazorpayOrderId
} = require("./paymentValidation");

const defaultAttempts =
    require("./paymentAttempts");

const {
    createRazorpayOrderAdapter
} = require("./razorpayOrderAdapter");


// ==================================================
// 1. VALIDATE DEPENDENCIES
// ==================================================

function validateDependencies(pool, attempts) {

    if (
        !pool ||
        typeof pool.connect !== "function"
    ) {

        throw new PaymentError(
            "INVALID_PAYMENT_DATABASE",
            "Payment service is unavailable.",
            500
        );
    }

    for (const method of [
        "preparePaymentAttempt",
        "linkProviderOrder",
        "markCreationUnknown"
    ]) {

        if (
            !attempts ||
            typeof attempts[method] !== "function"
        ) {

            throw new PaymentError(
                "INVALID_PAYMENT_SERVICE",
                "Payment service is unavailable.",
                500
            );
        }
    }
}


// ==================================================
// 2. SANITIZED UNCERTAIN OUTCOME
// ==================================================

function uncertainPaymentError() {

    return new PaymentError(
        "PAYMENT_CREATION_UNCERTAIN",
        "Payment creation requires reconciliation.",
        503
    );
}


// ==================================================
// 3. VALIDATE ATTEMPT OWNERSHIP
// ==================================================

function assertAttemptOrder(attempt, orderId) {

    if (
        !attempt ||
        attempt.order_id !== orderId
    ) {

        throw new PaymentError(
            "PAYMENT_ATTEMPT_ORDER_MISMATCH",
            "Payment requires reconciliation.",
            500
        );
    }

    defaultAttempts.validateAttemptId(
        attempt.id
    );

    return true;
}


// ==================================================
// 4. SERIALIZE CHECKOUT RESPONSE
// ==================================================

function serializeCheckout(
    attempt,
    orderId,
    reused
) {

    assertAttemptOrder(attempt, orderId);

    if (
        attempt.state !== "awaiting_payment" ||

        attempt.currency !== PAYMENT_CURRENCY ||

        !isValidRazorpayOrderId(
            attempt.razorpay_order_id
        )
    ) {

        throw new PaymentError(
            "PAYMENT_NOT_READY",
            "Payment requires reconciliation.",
            409
        );
    }

    return Object.freeze({

        order_id: orderId,

        razorpay_order_id:
            attempt.razorpay_order_id,

        amount: normalizeStoredAmountPaise(
            attempt.amount_paise
        ),

        currency: PAYMENT_CURRENCY,

        reused: reused === true
    });
}


// ==================================================
// 5. CREATE PAYMENT ORCHESTRATION SERVICE
// ==================================================

function createPaymentCreationService({

    pool,

    providerClient,

    adapterOptions = {},

    attempts = defaultAttempts

} = {}) {

    validateDependencies(pool, attempts);

    const adapter = createRazorpayOrderAdapter(
        providerClient,
        adapterOptions
    );


    // ==============================================
    // 6. RECORD UNCERTAIN CREATION
    // ==============================================

    async function recordUncertainOutcome(
        customerId,
        orderId,
        attemptId
    ) {

        try {

            await attempts.markCreationUnknown(
                pool,
                customerId,
                orderId,
                attemptId
            );

            return true;

        } catch {

            // Do not expose raw database errors.
            //
            // If this update fails, the original
            // durable creating state must remain
            // blocked from automatic retries.
            //
            // Recovery monitoring is implemented
            // in the reconciliation phase.

            return false;
        }
    }


    // ==============================================
    // 7. CREATE OR REUSE PAYMENT
    // ==============================================

    async function createPayment(
        customerId,
        orderId
    ) {

        customerId = validateCustomerId(
            customerId
        );

        orderId = validateOrderId(orderId);


        // ------------------------------------------
        // A. PREPARE AND COMMIT DURABLE INTENT
        // ------------------------------------------

        const prepared =
            await attempts.preparePaymentAttempt(
                pool,
                customerId,
                orderId
            );

        if (
            !prepared ||
            !["create", "reuse"].includes(
                prepared.action
            )
        ) {

            throw new PaymentError(
                "INVALID_PREPARATION_RESULT",
                "Payment service is unavailable.",
                500
            );
        }

        const attempt = prepared.attempt;

        assertAttemptOrder(
            attempt,
            orderId
        );


        // ------------------------------------------
        // B. REUSE EXISTING PROVIDER ORDER
        // ------------------------------------------

        if (prepared.action === "reuse") {

            return serializeCheckout(
                attempt,
                orderId,
                true
            );
        }


        // ------------------------------------------
        // C. CREATE PROVIDER ORDER
        // ------------------------------------------

        // Only the request receiving action=create
        // from the committed preparation transaction
        // may call the provider.
        //
        // No database transaction is held open
        // during the external API request.

        let providerOrder;

        try {

            providerOrder =
                await adapter.createOrder(attempt);

        } catch {

            await recordUncertainOutcome(
                customerId,
                orderId,
                attempt.id
            );

            throw uncertainPaymentError();
        }


        // ------------------------------------------
        // D. PERSIST VERIFIED PROVIDER ORDER
        // ------------------------------------------

        let linked;

        try {

            linked =
                await attempts.linkProviderOrder(
                    pool,
                    customerId,
                    orderId,
                    attempt.id,
                    providerOrder
                );

        } catch {

            // The provider may already have created
            // an order. Never create another one.

            await recordUncertainOutcome(
                customerId,
                orderId,
                attempt.id
            );

            throw uncertainPaymentError();
        }


        // ------------------------------------------
        // E. VALIDATE LINKED RESULT
        // ------------------------------------------

        assertAttemptOrder(
            linked,
            orderId
        );

        if (
            linked.id !== attempt.id ||

            linked.razorpay_order_id !==
                providerOrder.id ||

            normalizeStoredAmountPaise(
                linked.amount_paise
            ) !== providerOrder.amount ||

            linked.currency !==
                providerOrder.currency
        ) {

            throw uncertainPaymentError();
        }


        // ------------------------------------------
        // F. RETURN CHECKOUT DATA ONLY WHEN READY
        // ------------------------------------------

        // A late provider response may have been
        // persisted as review_required.
        //
        // Never open checkout for that state.

        return serializeCheckout(
            linked,
            orderId,
            false
        );
    }


    // ==============================================
    // 8. PUBLIC SERVICE INTERFACE
    // ==============================================

    return Object.freeze({
        createPayment
    });
}


// ==================================================
// 9. PUBLIC EXPORTS
// ==================================================

module.exports = {

    validateDependencies,

    uncertainPaymentError,

    assertAttemptOrder,

    serializeCheckout,

    createPaymentCreationService
};
