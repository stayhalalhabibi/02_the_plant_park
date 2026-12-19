
"use strict";

// ======================================================
// THE PLANT PARK
// CUSTOMER PAYMENT RECOVERY CONTROLLER
// ======================================================

import {

    getOrder,

    getPaymentRecoveryStatus,

    reconcilePayment

} from "./api.js";

import {

    CHECKOUT_STATES,

    readCheckoutSession,

    updateCheckoutSession,

    markCheckoutFulfilled

} from "./checkoutSession.js";


// ======================================================
// 1. RECOVERY OUTCOMES
// ======================================================

export const RECOVERY_OUTCOMES = Object.freeze({

    NO_SESSION: "no_session",

    CHECKOUT_UNRESOLVED: "checkout_unresolved",

    NO_ATTEMPT: "no_attempt",

    AWAITING_PAYMENT: "awaiting_payment",

    RECOVERY_PENDING: "recovery_pending",

    REVIEW_REQUIRED: "review_required",

    FULFILLED: "fulfilled",

    UNAVAILABLE: "unavailable"

});

const SERVER_STATES = Object.freeze([

    "no_attempt",

    "awaiting_payment",

    "recovery_pending",

    "review_required",

    "fulfilled"

]);


// ======================================================
// 2. VALIDATE CUSTOMER IDENTITY
// ======================================================

function validateIdentity(customerId, token) {

    if (

        !Number.isSafeInteger(customerId) ||

        customerId < 1 ||

        customerId > 2147483647 ||

        typeof token !== "string" ||

        token.trim().length === 0

    ) {

        throw new Error(

            "Valid customer authentication is required."

        );

    }

}


// ======================================================
// 3. VALIDATE PAYMENT ATTEMPT ID
// ======================================================

function isValidAttemptId(value) {

    return (

        typeof value === "string" &&

        /^[1-9][0-9]{0,18}$/.test(value) &&

        BigInt(value) <= 9223372036854775807n

    );

}


// ======================================================
// 4. VALIDATE BACKEND RECOVERY RESPONSE
// ======================================================

export function validateRecoveryResponse(

    response,

    expectedOrderId

) {

    if (

        !response ||

        typeof response !== "object" ||

        Array.isArray(response) ||

        response.order_id !== expectedOrderId ||

        !SERVER_STATES.includes(response.state) ||

        typeof response.fulfilled !== "boolean" ||

        typeof response.requires_review !== "boolean" ||

        typeof response.recovery_required !== "boolean" ||

        response.safe_to_retry_automatically !== false

    ) {

        throw new Error(

            "Invalid payment recovery response."

        );

    }

    if (

        response.attempt_id !== null &&

        !isValidAttemptId(response.attempt_id)

    ) {

        throw new Error(

            "Invalid payment attempt identity."

        );

    }

    if (

        response.state === "no_attempt" &&

        response.attempt_id !== null

    ) {

        throw new Error(

            "Contradictory payment attempt evidence."

        );

    }

    if (

        [

            "awaiting_payment",

            "recovery_pending",

            "fulfilled"

        ].includes(response.state) &&

        response.attempt_id === null

    ) {

        throw new Error(

            "Payment attempt identity is missing."

        );

    }

    if (

        response.fulfilled !==

            (response.state === "fulfilled") ||

        response.requires_review !==

            (response.state === "review_required") ||

        response.recovery_required ===

            response.fulfilled

    ) {

        throw new Error(

            "Contradictory financial recovery outcome."

        );

    }

    return Object.freeze({

        orderId: response.order_id,

        attemptId: response.attempt_id,

        state: response.state,

        fulfilled: response.fulfilled,

        requiresReview: response.requires_review

    });

}


// ======================================================
// 5. PUBLIC RECOVERY RESULT
// ======================================================

function createRecoveryResult(

    outcome,

    {

        orderId = null,

        attemptId = null,

        message = "",

        canReconcile = false

    } = {}

) {

    return Object.freeze({

        outcome,

        orderId,

        attemptId,

        message,

        fulfilled:

            outcome === RECOVERY_OUTCOMES.FULFILLED,

        requiresReview:

            outcome === RECOVERY_OUTCOMES.REVIEW_REQUIRED,

        canReconcile,

        canStartNewPayment: false,

        safeToRetryAutomatically: false

    });

}


// ======================================================
// 6. CONFIRM EXISTING ORDER
// ======================================================

async function confirmFulfilledOrder(

    orderId,

    token

) {

    const response = await getOrder(

        orderId,

        token

    );

    const order = response?.order;

    if (

        !order ||

        order.id !== orderId ||

        order.payment_status !== "paid" ||

        order.inventory_deducted !== true ||

        order.status !== "confirmed"

    ) {

        throw new Error(

            "Order fulfillment could not be confirmed."

        );

    }

    return order;

}


// ======================================================
// 7. PRESERVE EXISTING SESSION IDENTITY
// ======================================================

function assertCurrentSession(session) {

    const current = readCheckoutSession(

        session.customerId

    );

    if (

        !current ||

        current.idempotencyKey !==

            session.idempotencyKey ||

        current.orderId !== session.orderId

    ) {

        throw new Error(

            "Checkout session changed during recovery."

        );

    }

    return current;

}


// ======================================================
// 8. RECORD UNRESOLVED RECOVERY STATE
// ======================================================

function preserveRecoveryState(

    session,

    requiresReview = false

) {

    const current = assertCurrentSession(session);

    if (

        current.state === CHECKOUT_STATES.FULFILLED ||

        current.state === CHECKOUT_STATES.REVIEW_REQUIRED

    ) {

        return current;

    }

    const nextState = requiresReview

        ? CHECKOUT_STATES.REVIEW_REQUIRED

        : CHECKOUT_STATES.RECOVERY_REQUIRED;

    return updateCheckoutSession(

        current.customerId,

        current.idempotencyKey,

        nextState

    );

}


// ======================================================
// 9. PROCESS BACKEND RECOVERY STATUS
// ======================================================

async function resolveRecoveryStatus(

    session,

    response,

    token

) {

    const status = validateRecoveryResponse(

        response,

        session.orderId

    );

    const current = assertCurrentSession(session);


    // ==================================================
    // A. CONFIRMED FULFILLMENT
    // ==================================================

    if (status.fulfilled) {

        await confirmFulfilledOrder(

            session.orderId,

            token

        );

        assertCurrentSession(session);

        markCheckoutFulfilled(

            session.customerId,

            session.idempotencyKey,

            session.orderId

        );

        return createRecoveryResult(

            RECOVERY_OUTCOMES.FULFILLED,

            {

                orderId: status.orderId,

                attemptId: status.attemptId,

                message:

                    "Your existing order has been confirmed."

            }

        );

    }


    // ==================================================
    // B. MANUAL REVIEW
    // ==================================================

    if (

        status.requiresReview ||

        current.state === CHECKOUT_STATES.REVIEW_REQUIRED ||

        current.state === CHECKOUT_STATES.FULFILLED

    ) {

        preserveRecoveryState(session, true);

        return createRecoveryResult(

            RECOVERY_OUTCOMES.REVIEW_REQUIRED,

            {

                orderId: status.orderId,

                attemptId: status.attemptId,

                message:

                    "Your payment requires review. Please do not make another payment."

            }

        );

    }


    // ==================================================
    // C. PRESERVE UNRESOLVED PAYMENT
    // ==================================================

    preserveRecoveryState(session);


    // ==================================================
    // D. NO DURABLE PAYMENT ATTEMPT
    // ==================================================

    if (status.state === "no_attempt") {

        return createRecoveryResult(

            RECOVERY_OUTCOMES.NO_ATTEMPT,

            {

                orderId: status.orderId,

                message:

                    "No payment attempt was found. The existing order must be checked before continuing."

            }

        );

    }


    // ==================================================
    // E. EXISTING PAYMENT AWAITING RESOLUTION
    // ==================================================

    if (status.state === "awaiting_payment") {

        return createRecoveryResult(

            RECOVERY_OUTCOMES.AWAITING_PAYMENT,

            {

                orderId: status.orderId,

                attemptId: status.attemptId,

                message:

                    "An existing payment attempt is awaiting resolution."

            }

        );

    }


    // ==================================================
    // F. RECOVERY PENDING
    // ==================================================

    return createRecoveryResult(

        RECOVERY_OUTCOMES.RECOVERY_PENDING,

        {

            orderId: status.orderId,

            attemptId: status.attemptId,

            canReconcile: status.attemptId !== null,

            message:

                "Payment recovery is pending. Please do not pay again."

        }

    );

}


// ======================================================
// 10. DISCOVER EXISTING CHECKOUT
// ======================================================

async function inspectExistingCheckout(

    customerId,

    token

) {

    validateIdentity(customerId, token);

    const session = readCheckoutSession(customerId);

    if (session === null) {

        return createRecoveryResult(

            RECOVERY_OUTCOMES.NO_SESSION,

            {

                message:

                    "No local checkout session was found."

            }

        );

    }


    // The order may have been committed even when
    // its identity was not returned to the frontend.

    if (session.orderId === null) {

        return createRecoveryResult(

            RECOVERY_OUTCOMES.CHECKOUT_UNRESOLVED,

            {

                message:

                    "The existing checkout must be recovered using its original idempotency key."

            }

        );

    }

    const response = await getPaymentRecoveryStatus(

        session.orderId,

        token

    );

    return resolveRecoveryStatus(

        session,

        response,

        token

    );

}


// ======================================================
// 11. RECONCILE EXISTING PAYMENT
// ======================================================

async function reconcileExistingCheckout(

    customerId,

    token

) {

    validateIdentity(customerId, token);

    const session = readCheckoutSession(customerId);

    if (

        session === null ||

        session.orderId === null

    ) {

        return inspectExistingCheckout(

            customerId,

            token

        );

    }


    // Discover current financial status before
    // requesting reconciliation.

    const current = await inspectExistingCheckout(

        customerId,

        token

    );

    if (

        current.outcome !==

            RECOVERY_OUTCOMES.RECOVERY_PENDING ||

        current.canReconcile !== true ||

        !isValidAttemptId(current.attemptId)

    ) {

        return current;

    }

    assertCurrentSession(session);

    let response;

    try {

        response = await reconcilePayment(

            session.orderId,

            current.attemptId,

            token

        );

    } catch (error) {

        // HTTP 409 can represent a durable
        // manual-review outcome.

        if (error?.status === 409) {

            if (

                error.data?.state === "review_required" &&

                error.data?.order_id === session.orderId &&

                error.data?.attempt_id === current.attemptId

            ) {

                return resolveRecoveryStatus(

                    session,

                    error.data,

                    token

                );

            }

            preserveRecoveryState(session, true);

            return createRecoveryResult(

                RECOVERY_OUTCOMES.REVIEW_REQUIRED,

                {

                    orderId: session.orderId,

                    attemptId: current.attemptId,

                    message:

                        "Payment reconciliation requires manual review."

                }

            );

        }

        // Never repeat a mutation automatically.

        throw error;

    }

    if (response?.attempt_id !== current.attemptId) {

        throw new Error(

            "Reconciliation attempt identity mismatch."

        );

    }

    return resolveRecoveryStatus(

        session,

        response,

        token

    );

}


// ======================================================
// 12. SAME-TAB CONCURRENT REQUEST PROTECTION
// ======================================================

const activeRecoveries = new Set();

async function runExclusiveRecovery(

    customerId,

    token,

    operation

) {

    validateIdentity(customerId, token);

    if (activeRecoveries.has(customerId)) {

        return createRecoveryResult(

            RECOVERY_OUTCOMES.RECOVERY_PENDING,

            {

                message:

                    "A recovery request is already running."

            }

        );

    }

    activeRecoveries.add(customerId);

    try {

        return await operation(customerId, token);

    } catch (error) {

        // Do not delete the checkout session or
        // generate another checkout identity.

        return createRecoveryResult(

            RECOVERY_OUTCOMES.UNAVAILABLE,

            {

                message:

                    error?.status === 401

                        ? "Please sign in again to recover your existing checkout."

                        : "Payment status could not be confirmed. Please do not make another payment."

            }

        );

    } finally {

        activeRecoveries.delete(customerId);

    }

}


// ======================================================
// 13. PUBLIC RECOVERY FUNCTIONS
// ======================================================

// Read-only backend discovery.

export function recoverCheckoutStatus(

    customerId,

    token

) {

    return runExclusiveRecovery(

        customerId,

        token,

        inspectExistingCheckout

    );

}


// Explicit reconciliation request.
// Call only after customer action.

export function requestPaymentReconciliation(

    customerId,

    token

) {

    return runExclusiveRecovery(

        customerId,

        token,

        reconcileExistingCheckout

    );

}


// ======================================================
// 14. RECOVERY ACTIVITY STATUS
// ======================================================

export function isPaymentRecoveryRunning(customerId) {

    return activeRecoveries.has(customerId);

}


// ======================================================
// END OF PAYMENT RECOVERY CONTROLLER
// ======================================================
