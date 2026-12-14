
"use strict";

// ==================================================
// THE PLANT PARK
// Unified Payment Financial Fence
// ==================================================
//
// Supported financial operation sources:
//
// 1. Customer verification.
// 2. Durable webhook processing.
// 3. Durable payment recovery.
//
// Customer operations retain their existing
// authentication and payment validation requirements.
//
// Webhook and recovery operations require active
// database-backed processing claims.
// ==================================================

const {
    PaymentError
} = require("./paymentValidation");

const {
    isPlainObject
} = require("./inputValidation");

const {
    validateWebhookFence,
    lockWebhookFence,
    assertWebhookFenceIdentity,
    assertWebhookFenceActive
} = require("./paymentWebhookFence");

const {
    validateRecoveryFence,
    lockRecoveryFence,
    assertRecoveryFenceIdentity,
    assertRecoveryFenceActive
} = require("./paymentRecoveryFence");


// ==================================================
// 1. FINANCIAL FENCE TYPES
// ==================================================

const FINANCIAL_FENCE_TYPES = Object.freeze({

    WEBHOOK: "webhook",

    RECOVERY: "recovery"

});


// ==================================================
// 2. SAFE ERROR CONSTRUCTION
// ==================================================

function reject(code, message, status = 409) {

    throw new PaymentError(
        code,
        message,
        status
    );

}


// ==================================================
// 3. VALIDATE FINANCIAL FENCE
// ==================================================
//
// Undefined:
//     Customer verification.
//
// Legacy webhook reference:
//     { eventId, claimToken }
//
// Explicit webhook reference:
//     { type: "webhook", eventId, claimToken }
//
// Recovery reference:
//     { type: "recovery", attemptId, claimToken }
//
// Null and unknown fence types are rejected.
// ==================================================

function validateFinancialFence(fence) {

    if (fence === undefined) {

        return undefined;

    }

    if (!isPlainObject(fence)) {

        reject(

            "INVALID_FINANCIAL_FENCE",

            "Invalid financial operation fence.",

            400

        );

    }


    // ==============================================
    // A. Legacy webhook compatibility
    // ==============================================

    if (

        fence.type === undefined &&

        Object.prototype.hasOwnProperty.call(
            fence,
            "eventId"
        ) &&

        !Object.prototype.hasOwnProperty.call(
            fence,
            "attemptId"
        )

    ) {

        const reference =
            validateWebhookFence(fence);

        return Object.freeze({

            type: FINANCIAL_FENCE_TYPES.WEBHOOK,

            eventId: reference.eventId,

            claimToken: reference.claimToken

        });

    }


    // ==============================================
    // B. Explicit webhook fence
    // ==============================================

    if (
        fence.type ===
            FINANCIAL_FENCE_TYPES.WEBHOOK
    ) {

        if (
            Object.prototype.hasOwnProperty.call(
                fence,
                "attemptId"
            )
        ) {

            reject(

                "CONFLICTING_FINANCIAL_FENCE",

                "Conflicting financial fence identity.",

                400

            );

        }

        const reference =
            validateWebhookFence(fence);

        return Object.freeze({

            type: FINANCIAL_FENCE_TYPES.WEBHOOK,

            eventId: reference.eventId,

            claimToken: reference.claimToken

        });

    }


    // ==============================================
    // C. Explicit recovery fence
    // ==============================================

    if (
        fence.type ===
            FINANCIAL_FENCE_TYPES.RECOVERY
    ) {

        if (
            Object.prototype.hasOwnProperty.call(
                fence,
                "eventId"
            )
        ) {

            reject(

                "CONFLICTING_FINANCIAL_FENCE",

                "Conflicting financial fence identity.",

                400

            );

        }

        const reference =
            validateRecoveryFence(fence);

        return Object.freeze({

            type: FINANCIAL_FENCE_TYPES.RECOVERY,

            attemptId: reference.attemptId,

            claimToken: reference.claimToken

        });

    }


    // ==============================================
    // D. Reject unsupported fence
    // ==============================================

    reject(

        "INVALID_FINANCIAL_FENCE_TYPE",

        "Unsupported financial operation fence.",

        400

    );

}


// ==================================================
// 4. BUILD EXPLICIT WEBHOOK FENCE
// ==================================================

function createWebhookFinancialFence(claim) {

    const reference =
        validateWebhookFence(claim);

    return validateFinancialFence({

        type: FINANCIAL_FENCE_TYPES.WEBHOOK,

        eventId: reference.eventId,

        claimToken: reference.claimToken

    });

}


// ==================================================
// 5. BUILD EXPLICIT RECOVERY FENCE
// ==================================================

function createRecoveryFinancialFence(claim) {

    const reference =
        validateRecoveryFence(claim);

    return validateFinancialFence({

        type: FINANCIAL_FENCE_TYPES.RECOVERY,

        attemptId: reference.attemptId,

        claimToken: reference.claimToken

    });

}


// ==================================================
// 6. LOCK FINANCIAL FENCE
// ==================================================
//
// Must execute inside the same transaction
// as the financial operation.
//
// Acquire this lock before acquiring order,
// payment attempt and inventory locks.
// ==================================================

async function lockFinancialFence(
    client,
    fence
) {

    const reference =
        validateFinancialFence(fence);


    if (reference === undefined) {

        return undefined;

    }


    switch (reference.type) {


        case FINANCIAL_FENCE_TYPES.WEBHOOK: {

            const locked = await lockWebhookFence(

                client,

                reference

            );

            return Object.freeze({

                ...locked,

                type: FINANCIAL_FENCE_TYPES.WEBHOOK

            });

        }


        case FINANCIAL_FENCE_TYPES.RECOVERY: {

            const locked = await lockRecoveryFence(

                client,

                reference

            );

            return Object.freeze({

                ...locked,

                type: FINANCIAL_FENCE_TYPES.RECOVERY

            });

        }


        default:

            reject(

                "INVALID_FINANCIAL_FENCE_TYPE",

                "Unsupported financial operation fence."

            );

    }

}


// ==================================================
// 7. ASSERT FINANCIAL FENCE IDENTITY
// ==================================================
//
// The order and payment attempt must already
// be locked by the financial transaction.
//
// The payment argument may contain:
//
// - Verified provider payment observation.
// - Persisted payment transaction record.
//
// The existing financial validation functions
// remain responsible for amounts, currencies,
// refunds and fulfillment eligibility.
// ==================================================

function assertFinancialFenceIdentity({

    fence,

    expected,

    order,

    attempt,

    payment

} = {}) {

    const reference =
        validateFinancialFence(fence);


    if (reference === undefined) {

        return true;

    }


    if (!isPlainObject(expected)) {

        reject(

            "INVALID_FINANCIAL_FENCE_IDENTITY",

            "Financial identity is unavailable.",

            500

        );

    }


    switch (reference.type) {


        case FINANCIAL_FENCE_TYPES.WEBHOOK:

            assertWebhookFenceIdentity(

                fence,

                {

                    providerOrderId:
                        expected.providerOrderId,

                    providerPaymentId:
                        expected.providerPaymentId

                }

            );

            return true;


        case FINANCIAL_FENCE_TYPES.RECOVERY:

            return assertRecoveryFenceIdentity({

                fence: reference,

                expected,

                order,

                attempt,

                payment

            });


        default:

            reject(

                "INVALID_FINANCIAL_FENCE_TYPE",

                "Unsupported financial operation fence."

            );

    }

}


// ==================================================
// 8. ASSERT ACTIVE FINANCIAL FENCE
// ==================================================
//
// Call immediately before returning from the
// financial transaction callback.
//
// The original fence row must remain locked
// throughout the surrounding transaction.
// ==================================================

async function assertFinancialFenceActive(
    client,
    fence
) {

    const reference =
        validateFinancialFence(fence);


    if (reference === undefined) {

        return true;

    }


    switch (reference.type) {


        case FINANCIAL_FENCE_TYPES.WEBHOOK:

            await assertWebhookFenceActive(

                client,

                reference

            );

            return true;


        case FINANCIAL_FENCE_TYPES.RECOVERY:

            await assertRecoveryFenceActive(

                client,

                reference

            );

            return true;


        default:

            reject(

                "INVALID_FINANCIAL_FENCE_TYPE",

                "Unsupported financial operation fence."

            );

    }

}


// ==================================================
// 9. MODULE EXPORTS
// ==================================================

module.exports = Object.freeze({

    FINANCIAL_FENCE_TYPES,

    validateFinancialFence,

    createWebhookFinancialFence,

    createRecoveryFinancialFence,

    lockFinancialFence,

    assertFinancialFenceIdentity,

    assertFinancialFenceActive

});


// ==================================================
// END OF UNIFIED PAYMENT FINANCIAL FENCE
// ==================================================
