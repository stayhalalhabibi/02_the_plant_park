"use strict";

const {
    PaymentError,
    validateCustomerId,
    validateVerifyPaymentRequest
} = require("./paymentValidation");

const {
    validateSecret
} = require("./paymentSignature");

const {
    validateAttemptId
} = require("./paymentAttempts");

const {
    isPlainObject
} = require("./inputValidation");

const {
    preparePaymentVerification
} = require("./paymentVerificationContext");

const {
    createRazorpayPaymentAdapter
} = require("./razorpayPaymentAdapter");

const {
    recordPaymentObservation
} = require("./paymentTransactions");


// ==================================================
// 1. VERIFICATION OUTCOMES
// ==================================================

const VERIFICATION_OUTCOMES = Object.freeze({

    CAPTURE_RECORDED: "capture_recorded",

    PAYMENT_PENDING: "payment_pending",

    REVIEW_REQUIRED: "review_required",

    ALREADY_COMPLETED: "already_completed"
});


// ==================================================
// 2. VALIDATE SERVICE DEPENDENCIES
// ==================================================

function validateVerificationDependencies(
    pool,
    contextService,
    ledgerService
) {

    if (
        !pool ||
        typeof pool.connect !== "function" ||
        typeof contextService !== "function" ||
        typeof ledgerService !== "function"
    ) {

        throw new PaymentError(
            "INVALID_VERIFICATION_DEPENDENCIES",
            "Payment verification is unavailable.",
            500
        );
    }

    return true;
}


// ==================================================
// 3. VERIFY INTERNAL CONTEXT BINDING
// ==================================================

function assertContextBinding(
    context,
    customerId,
    request
) {

    if (
        !isPlainObject(context) ||
        context.customerId !== customerId ||
        context.orderId !== request.order_id ||
        context.providerOrderId !==
            request.razorpay_order_id ||
        context.providerPaymentId !==
            request.razorpay_payment_id ||
        context.currency !== "INR" ||
        !Number.isSafeInteger(
            context.expectedAmountPaise
        ) ||
        context.expectedAmountPaise < 1 ||
        context.expectedAmountPaise > 9999999999
    ) {

        throw new PaymentError(
            "VERIFICATION_CONTEXT_MISMATCH",
            "Payment requires reconciliation.",
            500
        );
    }

    validateAttemptId(context.attemptId);

    return true;
}


// ==================================================
// 4. VERIFY LEDGER RESULT BINDING
// ==================================================

function assertLedgerBinding(
    result,
    context
) {

    if (
        !isPlainObject(result) ||
        result.orderId !== context.orderId ||
        result.attemptId !== context.attemptId ||
        result.providerPaymentId !==
            context.providerPaymentId
    ) {

        throw new PaymentError(
            "PAYMENT_LEDGER_RESULT_MISMATCH",
            "Payment requires reconciliation.",
            500
        );
    }

    validateAttemptId(result.transactionId);

    for (const key of [

        "inserted",

        "replayed",

        "fulfillmentCandidate",

        "reviewRequired",

        "alreadyCompleted"

    ]) {

        if (typeof result[key] !== "boolean") {

            throw new PaymentError(
                "INVALID_PAYMENT_LEDGER_RESULT",
                "Payment requires reconciliation.",
                500
            );
        }
    }

    if (
        result.inserted === result.replayed ||

        (
            result.fulfillmentCandidate &&
            (
                result.reviewRequired ||
                result.alreadyCompleted
            )
        ) ||

        (
            result.alreadyCompleted &&
            result.reviewRequired
        )
    ) {

        throw new PaymentError(
            "CONFLICTING_PAYMENT_LEDGER_RESULT",
            "Payment requires reconciliation.",
            500
        );
    }

    if (
        result.fulfillmentCandidate &&
        (
            result.providerStatus !== "captured" ||
            result.processingStatus !== "observed" ||
            result.attemptState !== "captured"
        )
    ) {

        throw new PaymentError(
            "INVALID_FULFILLMENT_CANDIDATE",
            "Payment requires reconciliation.",
            500
        );
    }

    if (
        result.alreadyCompleted &&
        (
            result.processingStatus !== "completed" ||
            result.attemptState !== "completed" ||
            result.providerStatus !== "captured"
        )
    ) {

        throw new PaymentError(
            "INVALID_COMPLETED_PAYMENT_RESULT",
            "Payment requires reconciliation.",
            500
        );
    }

    return true;
}


// ==================================================
// 5. CLASSIFY VERIFICATION RESULT
// ==================================================

function classifyVerificationResult(result) {

    if (result.reviewRequired) {

        return VERIFICATION_OUTCOMES
            .REVIEW_REQUIRED;
    }

    if (result.alreadyCompleted) {

        return VERIFICATION_OUTCOMES
            .ALREADY_COMPLETED;
    }

    if (result.fulfillmentCandidate) {

        return VERIFICATION_OUTCOMES
            .CAPTURE_RECORDED;
    }

    return VERIFICATION_OUTCOMES
        .PAYMENT_PENDING;
}


// ==================================================
// 6. SERIALIZE INTERNAL VERIFICATION RESULT
// ==================================================

function serializeVerificationResult(
    result,
    context
) {

    assertLedgerBinding(result, context);

    const outcome =
        classifyVerificationResult(result);

    return Object.freeze({

        orderId:
            result.orderId,

        attemptId:
            result.attemptId,

        transactionId:
            result.transactionId,

        providerPaymentId:
            result.providerPaymentId,

        outcome,

        providerStatus:
            result.providerStatus,

        processingStatus:
            result.processingStatus,

        fulfillmentCandidate:
            result.fulfillmentCandidate,

        reviewRequired:
            result.reviewRequired,

        alreadyCompleted:
            result.alreadyCompleted,

        replayed:
            result.replayed,

        reason:
            result.reason
    });
}


// ==================================================
// 7. CREATE PAYMENT VERIFICATION SERVICE
// ==================================================

function createPaymentVerificationService({

    pool,

    providerClient,

    apiSecret,

    adapterOptions = {},

    contextService = preparePaymentVerification,

    ledgerService = recordPaymentObservation

} = {}) {

    validateVerificationDependencies(

        pool,

        contextService,

        ledgerService
    );

    validateSecret(apiSecret);

    const adapter =
        createRazorpayPaymentAdapter(

            providerClient,

            adapterOptions
        );


    // ==============================================
    // 8. VERIFY PAYMENT
    // ==============================================

    async function verifyPayment(
        customerId,
        body
    ) {

        // STEP 1:
        // Validate request before database access.

        customerId =
            validateCustomerId(customerId);

        const request =
            validateVerifyPaymentRequest(body);


        // STEP 2:
        // Verify ownership and signature.
        //
        // This database transaction must finish
        // before contacting the provider.

        const context =
            await contextService(

                pool,

                customerId,

                request,

                apiSecret
            );

        assertContextBinding(

            context,

            customerId,

            request
        );


        // STEP 3:
        // Retrieve provider evidence.
        //
        // Do not use fetchCapturedPayment here.
        // Non-captured, mismatched and refunded
        // payments may also require recording.

        const observation =
            await adapter.fetchPayment(

                context.providerPaymentId,

                context.providerOrderId
            );


        // STEP 4:
        // Record provider evidence.
        //
        // Ledger service reacquires database locks
        // and validates the latest stored state.

        const result =
            await ledgerService(

                pool,

                context,

                observation
            );


        // STEP 5:
        // Return internal verification outcome.
        //
        // No inventory deduction.
        // No cart deletion.
        // No order confirmation.
        // No automatic refunds.

        return serializeVerificationResult(

            result,

            context
        );
    }


    // ==============================================
    // 9. PUBLIC SERVICE INTERFACE
    // ==============================================

    return Object.freeze({

        verifyPayment
    });
}


// ==================================================
// 10. EXPORTS
// ==================================================

module.exports = {

    VERIFICATION_OUTCOMES,

    validateVerificationDependencies,

    assertContextBinding,

    assertLedgerBinding,

    classifyVerificationResult,

    serializeVerificationResult,

    createPaymentVerificationService
};
