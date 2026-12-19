
// ==================================================
// THE PLANT PARK
// Payment Recovery Financial Fence
// ==================================================
//
// Responsibilities:
//
// 1. Validate recovery claim references.
// 2. Lock the durable recovery job.
// 3. Verify active worker ownership.
// 4. Bind recovery to the exact payment attempt.
// 5. Recheck ownership before transaction completion.
//
// IMPORTANT:
//
// All locking and financial operations must use
// the same PostgreSQL transaction client.
//
// This module does not start or commit transactions.
// ==================================================

"use strict";

const {
    PaymentError,
    validateCustomerId,
    validateOrderId,
    isValidRazorpayOrderId,
    isValidRazorpayPaymentId
} = require("./paymentValidation");

const {
    isPlainObject
} = require("./inputValidation");

const {
    validateRecoveryClaim,
    validateRecoveryAttemptId
} = require("./paymentRecoveryState");


// ==================================================
// 1. SAFE ERROR CONSTRUCTION
// ==================================================

function reject(code, message, status = 409) {

    throw new PaymentError(
        code,
        message,
        status
    );

}


// ==================================================
// 2. VALIDATE TRANSACTION CLIENT
// ==================================================

function validateTransactionClient(client) {

    if (
        !client ||
        typeof client.query !== "function"
    ) {

        reject(

            "INVALID_RECOVERY_TRANSACTION_CLIENT",

            "Payment recovery transaction is unavailable.",

            500

        );

    }

    return client;

}


// ==================================================
// 3. VALIDATE RECOVERY FENCE
// ==================================================

function validateRecoveryFence(fence) {

    const reference =
        validateRecoveryClaim(fence);

    return Object.freeze({

        attemptId: reference.attemptId,

        claimToken: reference.claimToken

    });

}


// ==================================================
// 4. VALIDATE EXPECTED FINANCIAL IDENTITY
// ==================================================

function validateRecoveryExpectedIdentity(
    expected
) {

    if (!isPlainObject(expected)) {

        reject(

            "INVALID_RECOVERY_FINANCIAL_IDENTITY",

            "Invalid recovery financial identity.",

            500

        );

    }


    const customerId = validateCustomerId(

        expected.customerId

    );


    const orderId = validateOrderId(

        expected.orderId

    );


    const attemptId = validateRecoveryAttemptId(

        expected.attemptId

    );


    if (
        !isValidRazorpayOrderId(
            expected.providerOrderId
        )
    ) {

        reject(

            "INVALID_PROVIDER_ORDER_ID",

            "Invalid recovery provider order ID.",

            500

        );

    }


    if (
        !isValidRazorpayPaymentId(
            expected.providerPaymentId
        )
    ) {

        reject(

            "INVALID_PROVIDER_PAYMENT_ID",

            "Invalid recovery provider payment ID.",

            500

        );

    }


    return Object.freeze({

        customerId,

        orderId,

        attemptId,

        providerOrderId:
            expected.providerOrderId,

        providerPaymentId:
            expected.providerPaymentId

    });

}


// ==================================================
// 5. CLAIM LOST ERROR
// ==================================================

function rejectClaimLost() {

    reject(

        "RECOVERY_CLAIM_LOST",

        "Payment recovery claim is no longer active.",

        409

    );

}


// ==================================================
// 6. LOCK ACTIVE RECOVERY FENCE
// ==================================================
//
// Call inside an existing database transaction.
//
// Lock ordering:
//
// Recovery job
//     -> Checkout advisory lock, if required
//     -> Order
//     -> Payment attempt
//     -> Payment transaction
//     -> Inventory
//
// The recovery job remains locked until the
// surrounding transaction commits or rolls back.
// ==================================================

async function lockRecoveryFence(
    client,
    fence
) {

    validateTransactionClient(client);


    const reference =
        validateRecoveryFence(fence);


    const result = await client.query(

        `
        SELECT

            payment_attempt_id::text
                AS payment_attempt_id,

            claim_token::text
                AS claim_token,

            recovery_status,

            lease_expires_at

        FROM public.payment_recovery_jobs

        WHERE payment_attempt_id = $1

        AND claim_token = $2::uuid

        AND recovery_status = 'processing'

        AND lease_expires_at >
            clock_timestamp()

        FOR UPDATE

        `,

        [

            reference.attemptId,

            reference.claimToken

        ]

    );


    if (result.rowCount !== 1) {

        rejectClaimLost();

    }


    const row = result.rows[0];


    if (

        row.payment_attempt_id !==
            reference.attemptId ||

        row.claim_token !==
            reference.claimToken ||

        row.recovery_status !==
            "processing"

    ) {

        rejectClaimLost();

    }


    return Object.freeze({

        attemptId:
            reference.attemptId,

        claimToken:
            reference.claimToken

    });

}


// ==================================================
// 7. ASSERT FINANCIAL IDENTITY
// ==================================================
//
// This function must receive order and attempt
// records loaded and locked by the surrounding
// financial transaction.
//
// The provider observation must have been
// independently retrieved and validated.
//
// Never pass customer-controlled identity data
// as trusted provider evidence.
// ==================================================

function assertRecoveryFenceIdentity({

    fence,

    expected,

    order,

    attempt,

    payment

} = {}) {

    const reference =
        validateRecoveryFence(fence);


    const identity =
        validateRecoveryExpectedIdentity(
            expected
        );


    if (

        !isPlainObject(order) ||

        !isPlainObject(attempt) ||

        !isPlainObject(payment)

    ) {

        reject(

            "INVALID_RECOVERY_FINANCIAL_CONTEXT",

            "Recovery financial context is incomplete.",

            500

        );

    }


    // ==============================================
    // Validate the exact recovery attempt.
    // ==============================================

    if (

        reference.attemptId !==
            identity.attemptId ||

        String(attempt.id) !==
            identity.attemptId

    ) {

        reject(

            "RECOVERY_ATTEMPT_ID_MISMATCH",

            "Recovery attempt identity mismatch."

        );

    }


    // ==============================================
    // Validate order and customer ownership.
    // ==============================================

    if (

        String(order.id) !==
            String(identity.orderId) ||

        String(order.user_id) !==
            String(identity.customerId) ||

        String(attempt.order_id) !==
            String(identity.orderId)

    ) {

        reject(

            "RECOVERY_ORDER_IDENTITY_MISMATCH",

            "Recovery order identity mismatch."

        );

    }


    // ==============================================
    // Validate stored provider order binding.
    // ==============================================

         // The payment attempt must always contain the exact
    // independently validated provider order identity.

    const attemptProviderMatches =
        attempt.razorpay_order_id ===
            identity.providerOrderId;

    // An order may not yet contain its provider order ID
    // during the pending, pre-fulfillment lifecycle.

        const pendingOrderWithoutProviderId =
        order.razorpay_order_id === null &&
        order.status === "pending" &&
        order.payment_status === "pending" &&
        order.inventory_deducted === false &&
        (
            order.reservation_status === "active" ||
            order.reservation_status === "released"
        ) &&
        (
            attempt.state === "awaiting_payment" ||
            attempt.state === "captured" ||
            attempt.state === "review_required"
        );

    const orderProviderMatches =
        order.razorpay_order_id ===
            identity.providerOrderId;

    if (
        !attemptProviderMatches ||
        (
            !orderProviderMatches &&
            !pendingOrderWithoutProviderId
        )
    ) {

        reject(
            "PAYMENT_IDENTITY_MISMATCH",
            "Recovery provider order identity mismatch."
        );
    }

    // ==============================================
    // Support validated provider observations
    // and persisted payment transaction records.
    // ==============================================

    const observedPaymentId =

        payment.razorpay_payment_id ??
        payment.id;


    if (

        !isValidRazorpayPaymentId(
            observedPaymentId
        ) ||

        observedPaymentId !==
            identity.providerPaymentId

    ) {

        reject(

            "PAYMENT_IDENTITY_MISMATCH",

            "Recovery provider payment identity mismatch."

        );

    }


    // Provider observations include order_id.
    // Persisted payment transactions instead
    // reference the internal payment attempt.

    if (
        payment.razorpay_payment_id === undefined
    ) {

        if (
            payment.order_id !==
                identity.providerOrderId
        ) {

            reject(

                "PAYMENT_IDENTITY_MISMATCH",

                "Recovery payment order binding mismatch."

            );

        }

    } else {

        if (
            String(payment.payment_attempt_id) !==
                identity.attemptId
        ) {

            reject(

                "RECOVERY_ATTEMPT_ID_MISMATCH",

                "Recovery payment attempt binding mismatch."

            );

        }

    }


    return true;

}


// ==================================================
// 8. ASSERT ACTIVE RECOVERY CLAIM
// ==================================================
//
// Recheck the lease using the database clock
// immediately before returning from the financial
// transaction callback.
//
// The caller must still hold the recovery job lock.
// ==================================================

async function assertRecoveryFenceActive(
    client,
    fence
) {

    validateTransactionClient(client);


    const reference =
        validateRecoveryFence(fence);


    const result = await client.query(

        `
        SELECT payment_attempt_id

        FROM public.payment_recovery_jobs

        WHERE payment_attempt_id = $1

        AND claim_token = $2::uuid

        AND recovery_status = 'processing'

        AND lease_expires_at >
            clock_timestamp()

        FOR UPDATE

        `,

        [

            reference.attemptId,

            reference.claimToken

        ]

    );


    if (result.rowCount !== 1) {

        rejectClaimLost();

    }


    return true;

}


// ==================================================
// 9. MODULE EXPORTS
// ==================================================

module.exports = Object.freeze({

    validateTransactionClient,

    validateRecoveryFence,

    validateRecoveryExpectedIdentity,

    lockRecoveryFence,

    assertRecoveryFenceIdentity,

    assertRecoveryFenceActive

});


// ==================================================
// END OF PAYMENT RECOVERY FINANCIAL FENCE
// ==================================================
