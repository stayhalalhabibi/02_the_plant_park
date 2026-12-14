
"use strict";

// ==================================================
// THE PLANT PARK
// Durable Payment Recovery Service
// ==================================================

const {
    PaymentError
} = require("../utils/paymentValidation");

const {
    validateRecoveryClaim
} = require("../utils/paymentRecoveryState");

const {
    CONTEXT_OUTCOMES,
    preparePaymentRecoveryContext,
    buildRecoveryVerificationContext
} = require("../utils/paymentRecoveryContext");

const {
    DISCOVERY_OUTCOMES
} = require("../utils/razorpayPaymentDiscoveryAdapter");


// ==================================================
// 1. SERVICE OUTCOMES
// ==================================================

const {
    PAYMENT_OUTCOMES,
    PAYMENT_OPERATION_OUTCOMES,
    isValidPaymentOutcome,
    getPaymentOutcomeFlags,
    assertPaymentOutcomeConsistency
} = require("../utils/paymentOutcomes");

const SERVICE_OUTCOMES = Object.freeze({

    ...PAYMENT_OUTCOMES,

    RETRY_REQUIRED:
        PAYMENT_OPERATION_OUTCOMES.RETRY_REQUIRED,

    CLAIM_LOST:
        PAYMENT_OPERATION_OUTCOMES.CLAIM_LOST

});


// ==================================================
// 2. FINANCIAL REVIEW ERROR CODES
// ==================================================

const REVIEW_ERROR_CODES = Object.freeze([

    "RECOVERY_PAYMENT_MAPPING_CONFLICT",
    "RECOVERY_ATTEMPT_ID_MISMATCH",
    "RECOVERY_ORDER_IDENTITY_MISMATCH",
    "INVALID_RECOVERY_ATTEMPT_STATE",
    "INVALID_RECOVERY_VERIFICATION_CONTEXT",
    "INVALID_STORED_PROVIDER_ORDER",
    "INVALID_VERIFICATION_ATTEMPT_STATE",
    "PAYMENT_ATTEMPT_ORDER_MISMATCH",
    "PAYMENT_IDENTITY_MISMATCH",
    "PAYMENT_BINDING_MISMATCH",
    "PAYMENT_AMOUNT_MISMATCH",
    "PAYMENT_CURRENCY_MISMATCH",
    "PAYMENT_TRANSACTION_CONFLICT",
    "PAYMENT_CONTEXT_CHANGED",
    "COMPETING_PAYMENT",
    "CONFLICTING_FULFILLMENT_EVIDENCE",
    "FULFILLMENT_STATE_CONFLICT",
    "FULFILLMENT_REFUND_REVIEW_REQUIRED",
    "PAYMENT_REFUND_REVIEW_REQUIRED",
    "PAYMENT_NOT_FULFILLABLE",
    "RESERVATION_EXPIRED",
    "ORDER_NOT_FOUND"

]);


// ==================================================
// 3. SAFE ERROR CONSTRUCTION
// ==================================================

function reject(code, message, status = 500) {

    throw new PaymentError(
        code,
        message,
        status
    );

}


// ==================================================
// 4. VALIDATE SERVICE DEPENDENCIES
// ==================================================

function validateRecoveryDependencies({

    pool,
    queue,
    discoveryAdapter,
    recordRecoveredPayment,
    fulfillRecoveredPayment,
    contextService

}) {

    if (
        !pool ||
        typeof pool.connect !== "function"
    ) {

        reject(
            "INVALID_RECOVERY_DATABASE",
            "Payment recovery database is unavailable."
        );

    }

    if (
        !queue ||
        typeof queue.renewClaim !== "function"
    ) {

        reject(
            "INVALID_RECOVERY_QUEUE",
            "Payment recovery queue is unavailable."
        );

    }

    if (
        !discoveryAdapter ||
        typeof discoveryAdapter.discoverPayments !==
            "function"
    ) {

        reject(
            "INVALID_RECOVERY_DISCOVERY_ADAPTER",
            "Payment discovery is unavailable."
        );

    }

    if (
        typeof recordRecoveredPayment !== "function" ||
        typeof fulfillRecoveredPayment !== "function"
    ) {

        reject(
            "INVALID_RECOVERY_FINANCIAL_SERVICES",
            "Fenced financial services are unavailable."
        );

    }

    if (typeof contextService !== "function") {

        reject(
            "INVALID_RECOVERY_CONTEXT_SERVICE",
            "Payment recovery context is unavailable."
        );

    }

}


// ==================================================
// 5. NORMALIZE SAFE REASON CODE
// ==================================================

function normalizeRecoveryReason(
    reason,
    fallback = "RECOVERY_PROCESSING_RETRY"
) {

    if (
        typeof reason === "string" &&
        /^[A-Z][A-Z0-9_]{0,99}$/.test(reason)
    ) {

        return reason;

    }

    return fallback;

}


// ==================================================
// 6. BUILD INTERNAL SERVICE RESULT
// ==================================================

function buildServiceResult(
    claim,
    outcome,
    reason,
    details = {}
) {

    const reference = validateRecoveryClaim(claim);

    if (!Object.values(SERVICE_OUTCOMES).includes(outcome)) {

        reject(
            "INVALID_RECOVERY_SERVICE_OUTCOME",
            "Invalid payment recovery outcome."
        );

    }

    const flags = isValidPaymentOutcome(outcome)

        ? getPaymentOutcomeFlags(outcome)

        : {
            fulfilled: false,
            replayed: false,
            reviewRequired: false
        };

    return Object.freeze({

        orderId: details.orderId ?? null,

        transactionId:
            details.transactionId ?? null,

        providerPaymentId:
            details.providerPaymentId ?? null,

        fulfilled: flags.fulfilled,

        replayed: flags.replayed,

        requiresReview: flags.reviewRequired,

        attemptId: reference.attemptId,

        claimToken: reference.claimToken,

        outcome,

        reason: normalizeRecoveryReason(reason)

    });

}


// ==================================================
// 7. CLASSIFY RECOVERY ERRORS
// ==================================================

function classifyRecoveryError(error) {

    // DATABASE COMMIT RECOVERY
    // Never assume an uncertain commit was rolled back.

    if (error?.code === "DATABASE_COMMIT_UNCERTAIN") {

        return {

            outcome: SERVICE_OUTCOMES.RETRY_REQUIRED,

            reason: "DATABASE_COMMIT_UNCERTAIN"

        };

    }


    if (error?.code === "RECOVERY_CLAIM_LOST") {

        return {

            outcome: SERVICE_OUTCOMES.CLAIM_LOST,

            reason: "RECOVERY_CLAIM_LOST"

        };

    }

    if (REVIEW_ERROR_CODES.includes(error?.code)) {

        return {

            outcome: SERVICE_OUTCOMES.REVIEW_REQUIRED,

            reason: error.code

        };

    }

    // Unknown failures are retryable.
    // Never expose provider responses, SQL details,
    // credentials or raw exception messages.

    return {

        outcome: SERVICE_OUTCOMES.RETRY_REQUIRED,

        reason: "RECOVERY_PROCESSING_RETRY"

    };

}


// ==================================================
// 8. REQUIRE ACTIVE RECOVERY CLAIM
// ==================================================

async function requireActiveRecoveryClaim(
    queue,
    claim
) {

    const reference =
        validateRecoveryClaim(claim);

    const renewed = await queue.renewClaim(
        reference
    );

    if (!renewed) {

        reject(
            "RECOVERY_CLAIM_LOST",
            "Payment recovery claim is no longer active.",
            409
        );

    }

    const renewedReference =
        validateRecoveryClaim(renewed);

    if (
        renewedReference.attemptId !==
            reference.attemptId ||

        renewedReference.claimToken !==
            reference.claimToken
    ) {

        reject(
            "RECOVERY_CLAIM_LOST",
            "Payment recovery claim identity changed.",
            409
        );

    }

    return renewedReference;

}


// ==================================================
// 9. CHECK STORED FINANCIAL EVIDENCE
// ==================================================

function hasStoredCaptureEvidence(context) {

    return (

        context.attemptState === "captured" ||

        context.storedPayments.some(payment =>

            payment.providerStatus === "captured" ||

            payment.providerStatus === "refunded" ||

            payment.processingStatus === "completed" ||

            payment.processingStatus === "refund_pending" ||

            payment.processingStatus === "refunded" ||

            payment.amountRefundedPaise !== "0"

        )

    );

}


// ==================================================
// 10. VALIDATE LEDGER RESULT IDENTITY
// ==================================================

function assertRecoveredLedgerIdentity(
    context,
    providerPayment,
    recorded
) {

    if (
        !recorded ||

        String(recorded.orderId) !==
            String(context.orderId) ||

        String(recorded.attemptId) !==
            context.attemptId ||

        recorded.providerPaymentId !==
            providerPayment.id ||

        typeof recorded.fulfillmentCandidate !==
            "boolean" ||

        typeof recorded.reviewRequired !==
            "boolean" ||

        typeof recorded.alreadyCompleted !==
            "boolean"
    ) {

        reject(
            "PAYMENT_CONTEXT_CHANGED",
            "Recovered payment ledger identity mismatch.",
            409
        );

    }

    if (
        recorded.fulfillmentCandidate &&
        recorded.alreadyCompleted
    ) {

        reject(
            "CONFLICTING_FULFILLMENT_EVIDENCE",
            "Recovered payment evidence conflicts.",
            409
        );

    }

}


// ==================================================
// 11. CREATE PAYMENT RECOVERY SERVICE
// ==================================================

function createPaymentRecoveryService({

    pool,

    queue,

    discoveryAdapter,

    recordRecoveredPayment,

    fulfillRecoveredPayment,

    contextService =
        preparePaymentRecoveryContext

} = {}) {

    validateRecoveryDependencies({

        pool,
        queue,
        discoveryAdapter,
        recordRecoveredPayment,
        fulfillRecoveredPayment,
        contextService

    });


    // ==============================================
    // 12. PROCESS RECOVERY CLAIM
    // ==============================================

    async function recoverPayment(claim) {

        const reference =
            validateRecoveryClaim(claim);

        try {

            // ======================================
            // A. Renew active recovery claim
            // ======================================

            await requireActiveRecoveryClaim(
                queue,
                reference
            );


            // ======================================
            // B. Load trusted database context
            // ======================================

            const context = await contextService(
                pool,
                reference
            );

            if (
                !context ||
                context.attemptId !==
                    reference.attemptId ||
                !Array.isArray(context.storedPayments)
            ) {

                reject(
                    "PAYMENT_CONTEXT_CHANGED",
                    "Recovery context identity mismatch.",
                    409
                );

            }

            const details = {
                orderId: context.orderId
            };


            // ======================================
            // C. Preserve existing review decisions
            // ======================================

            if (
                context.outcome ===
                    CONTEXT_OUTCOMES.REVIEW_REQUIRED
            ) {

                return buildServiceResult(

                    reference,

                    SERVICE_OUTCOMES.REVIEW_REQUIRED,

                    context.reason,

                    details

                );

            }


            // ======================================
            // D. Existing completed fulfillment
            // ======================================

            if (
                context.outcome ===
                    CONTEXT_OUTCOMES.ALREADY_FULFILLED
            ) {

                await requireActiveRecoveryClaim(
                    queue,
                    reference
                );

                return buildServiceResult(

                    reference,

                    SERVICE_OUTCOMES.ALREADY_FULFILLED,

                    "ALREADY_FULFILLED",

                    details

                );

            }


            if (
                context.outcome !==
                    CONTEXT_OUTCOMES.DISCOVERY_REQUIRED
            ) {

                reject(
                    "INVALID_RECOVERY_CONTEXT_OUTCOME",
                    "Unexpected recovery context outcome."
                );

            }


            // ======================================
            // E. Discover provider payments
            // ======================================
            //
            // No database transaction is held
            // during the provider network request.

            await requireActiveRecoveryClaim(
                queue,
                reference
            );

            const discovery =
                await discoveryAdapter.discoverPayments({

                    providerOrderId:
                        context.providerOrderId,

                    expectedAmountPaise:
                        context.expectedAmountPaise,

                    currency:
                        context.currency

                });


            // Provider requests may outlive a lease.
            // Renew before proceeding.

            await requireActiveRecoveryClaim(
                queue,
                reference
            );

            if (!discovery) {

                reject(
                    "INVALID_RECOVERY_DISCOVERY_RESULT",
                    "Payment discovery result is invalid."
                );

            }


            // ======================================
            // F. Handle incomplete provider search
            // ======================================

            if (
                discovery.outcome ===
                    DISCOVERY_OUTCOMES.SEARCH_INCOMPLETE
            ) {

                return buildServiceResult(

                    reference,

                    SERVICE_OUTCOMES.RETRY_REQUIRED,

                    discovery.reason,

                    details

                );

            }


            // ======================================
            // G. Handle financial conflicts
            // ======================================

            if (
                discovery.outcome ===
                    DISCOVERY_OUTCOMES.REVIEW_REQUIRED
            ) {

                return buildServiceResult(

                    reference,

                    SERVICE_OUTCOMES.REVIEW_REQUIRED,

                    discovery.reason,

                    details

                );

            }


            // ======================================
            // H. Handle pending payment
            // ======================================

            if (
                discovery.outcome ===
                    DISCOVERY_OUTCOMES.PAYMENT_PENDING
            ) {

                // Previously recorded financial
                // evidence must never be silently
                // downgraded to unpaid.

                if (hasStoredCaptureEvidence(context)) {

                    return buildServiceResult(

                        reference,

                        SERVICE_OUTCOMES.REVIEW_REQUIRED,

                        "PROVIDER_CAPTURE_STATE_REGRESSION",

                        details

                    );

                }

                return buildServiceResult(

                    reference,

                    SERVICE_OUTCOMES.PAYMENT_PENDING,

                    "NO_CAPTURED_PAYMENT",

                    details

                );

            }


            // ======================================
            // I. Require verified captured payment
            // ======================================

            if (

                discovery.outcome !==
                    DISCOVERY_OUTCOMES.CAPTURE_FOUND ||

                discovery.searchComplete !== true ||

                discovery.requiresReview !== false ||

                !discovery.candidate

            ) {

                reject(
                    "INVALID_RECOVERY_DISCOVERY_RESULT",
                    "Verified captured payment is unavailable."
                );

            }

            const providerPayment =
                discovery.candidate;

            const verificationContext =

                buildRecoveryVerificationContext(

                    context,

                    providerPayment

                );


            // ======================================
            // J. Record payment through fenced ledger
            // ======================================
            //
            // The injected operation MUST acquire
            // the recovery job lock inside its own
            // financial database transaction.

            await requireActiveRecoveryClaim(
                queue,
                reference
            );

            const recorded =
                await recordRecoveredPayment({

                    pool,

                    verificationContext,

                    observation: providerPayment,

                    recoveryFence: reference

                });

            assertRecoveredLedgerIdentity(

                context,

                providerPayment,

                recorded

            );

            const financialDetails = {

                orderId: context.orderId,

                transactionId:
                    recorded.transactionId,

                providerPaymentId:
                    providerPayment.id

            };


            // ======================================
            // K. Preserve financial review outcome
            // ======================================

            if (recorded.reviewRequired) {

                return buildServiceResult(

                    reference,

                    SERVICE_OUTCOMES.REVIEW_REQUIRED,

                    recorded.reason ??
                        "RECOVERY_FINANCIAL_REVIEW_REQUIRED",

                    financialDetails

                );

            }


            // A captured payment without valid
            // fulfillment eligibility requires review.

            if (
                !recorded.fulfillmentCandidate &&
                !recorded.alreadyCompleted
            ) {

                return buildServiceResult(

                    reference,

                    SERVICE_OUTCOMES.REVIEW_REQUIRED,

                    "PAYMENT_NOT_FULFILLABLE",

                    financialDetails

                );

            }


            // ======================================
            // L. Execute shared fenced fulfillment
            // ======================================

            await requireActiveRecoveryClaim(
                queue,
                reference
            );

            const fulfillment =
                await fulfillRecoveredPayment({

                    customerId:
                        context.customerId,

                    paymentEvidence:
                        recorded,

                    recoveryFence:
                        reference

                });

            if (
                !fulfillment ||

                String(fulfillment.orderId) !==
                    String(context.orderId) ||

                String(fulfillment.attemptId) !==
                    context.attemptId ||

                fulfillment.providerPaymentId !==
                    providerPayment.id ||

                String(fulfillment.transactionId) !==
                    String(recorded.transactionId)
            ) {

                reject(
                    "PAYMENT_CONTEXT_CHANGED",
                    "Recovery fulfillment identity mismatch.",
                    409
                );

            }


            // ======================================
            // M. Map shared fulfillment outcomes
            // ======================================

            assertPaymentOutcomeConsistency(fulfillment);

            switch (fulfillment.outcome) {

                case PAYMENT_OUTCOMES.FULFILLED:

                    if (
                        fulfillment.fulfilled !== true ||
                        fulfillment.replayed !== false
                    ) {

                        reject(
                            "FULFILLMENT_STATE_CONFLICT",
                            "Invalid fulfillment result.",
                            409
                        );

                    }

                    return buildServiceResult(

                        reference,

                        SERVICE_OUTCOMES.FULFILLED,

                        "ORDER_FULFILLED",

                        financialDetails

                    );


                case PAYMENT_OUTCOMES.ALREADY_FULFILLED:

                    if (
                        fulfillment.fulfilled !== true ||
                        fulfillment.replayed !== true
                    ) {

                        reject(
                            "FULFILLMENT_STATE_CONFLICT",
                            "Invalid fulfillment replay.",
                            409
                        );

                    }

                    return buildServiceResult(

                        reference,

                        SERVICE_OUTCOMES.ALREADY_FULFILLED,

                        "ALREADY_FULFILLED",

                        financialDetails

                    );


                case PAYMENT_OUTCOMES.REVIEW_REQUIRED:

                    return buildServiceResult(

                        reference,

                        SERVICE_OUTCOMES.REVIEW_REQUIRED,

                        fulfillment.reason ??
                            "RECOVERY_FINANCIAL_REVIEW_REQUIRED",

                        financialDetails

                    );


                case PAYMENT_OUTCOMES.PAYMENT_PENDING:

                    return buildServiceResult(

                        reference,

                        SERVICE_OUTCOMES.REVIEW_REQUIRED,

                        "RECOVERY_CAPTURE_STATE_CONFLICT",

                        financialDetails

                    );


                default:

                    reject(
                        "INVALID_SHARED_FULFILLMENT_OUTCOME",
                        "Unexpected fulfillment outcome."
                    );

            }

        } catch (error) {

            const decision =
                classifyRecoveryError(error);

            return buildServiceResult(

                reference,

                decision.outcome,

                decision.reason

            );

        }

    }


    // ==============================================
    // 13. PUBLIC SERVICE INTERFACE
    // ==============================================

    return Object.freeze({

        recoverPayment

    });

}


// ==================================================
// 14. MODULE EXPORTS
// ==================================================


// ==================================================
// RUNTIME PAYMENT RECOVERY INTEGRATION
// ==================================================

function createRuntimePaymentRecoveryService({

    pool,
    providerClient,
    queue = undefined,
    queueOptions = {},
    discoveryOptions = {}

} = {}) {

    const {
        createPaymentRecoveryQueue
    } = require("../utils/paymentRecoveryQueue");

    const {
        createRazorpayPaymentDiscoveryAdapter
    } = require("../utils/razorpayPaymentDiscoveryAdapter");

    const {
        createRecoveryFinancialFence
    } = require("../utils/paymentFinancialFence");

    const {
        recordPaymentObservation
    } = require("../utils/paymentTransactions");

    const {
        createPaymentFulfillmentService
    } = require("./paymentFulfillmentService");


    // ==============================================
    // 1. DURABLE RECOVERY QUEUE
    // ==============================================

    const recoveryQueue = queue === undefined

        ? createPaymentRecoveryQueue({
            pool,
            options: queueOptions
        })

        : queue;


    // ==============================================
    // 2. PROVIDER PAYMENT DISCOVERY
    // ==============================================

    const discoveryAdapter =
        createRazorpayPaymentDiscoveryAdapter(
            providerClient,
            discoveryOptions
        );


    // ==============================================
    // 3. SHARED FULFILLMENT SERVICE
    // ==============================================

    const fulfillmentService =
        createPaymentFulfillmentService({
            pool
        });


    // ==============================================
    // 4. FENCED PAYMENT TRANSACTION LEDGER
    // ==============================================

    async function recordRecoveredPayment({

        pool: operationPool,
        verificationContext,
        observation,
        recoveryFence

    }) {

        if (operationPool !== pool) {

            throw new PaymentError(
                "RECOVERY_DATABASE_CONTEXT_MISMATCH",
                "Invalid recovery database context.",
                500
            );

        }

        const fence =
            createRecoveryFinancialFence(recoveryFence);

        if (
            fence.attemptId !==
            verificationContext.attemptId
        ) {

            throw new PaymentError(
                "PAYMENT_CONTEXT_CHANGED",
                "Recovery attempt identity mismatch.",
                409
            );

        }

        return recordPaymentObservation(
            pool,
            verificationContext,
            observation,
            fence
        );

    }


    // ==============================================
    // 5. FENCED ORDER FULFILLMENT
    // ==============================================

    async function fulfillRecoveredPayment({

        customerId,
        paymentEvidence,
        recoveryFence

    }) {

        const fence =
            createRecoveryFinancialFence(recoveryFence);

        if (
            fence.attemptId !==
            paymentEvidence.attemptId
        ) {

            throw new PaymentError(
                "PAYMENT_CONTEXT_CHANGED",
                "Recovery fulfillment identity mismatch.",
                409
            );

        }

        return fulfillmentService.resolvePayment(
            customerId,
            paymentEvidence,
            fence
        );

    }


    // ==============================================
    // 6. RECOVERY ORCHESTRATION
    // ==============================================

    const recoveryService =
        createPaymentRecoveryService({

            pool,
            queue: recoveryQueue,
            discoveryAdapter,
            recordRecoveredPayment,
            fulfillRecoveredPayment

        });


    // ==============================================
    // 7. RUNTIME INTERFACE
    // ==============================================

    return Object.freeze({

        queue: recoveryQueue,

        recoverPayment:
            recoveryService.recoverPayment

    });

}


module.exports = Object.freeze({

    SERVICE_OUTCOMES,

    REVIEW_ERROR_CODES,

    validateRecoveryDependencies,

    normalizeRecoveryReason,

    buildServiceResult,

    classifyRecoveryError,

    requireActiveRecoveryClaim,

    hasStoredCaptureEvidence,

    assertRecoveredLedgerIdentity,

    createPaymentRecoveryService,

    createRuntimePaymentRecoveryService

});


// ==================================================
// END OF PAYMENT RECOVERY SERVICE
// ==================================================
