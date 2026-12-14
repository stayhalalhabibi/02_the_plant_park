
"use strict";

const {
    PaymentError,
    validateCustomerId,
    validateOrderId,
    rupeesToPaise,
    normalizeStoredAmountPaise,
    validateProviderOrder
} = require("./paymentValidation");

const {
    validateAttemptId,
    lockPaymentAttempt,
    assertAttemptMatchesOrder,
    assertReconciliationSnapshot,
    linkProviderOrder
} = require("./paymentAttempts");

const {
    runTransaction,
    lockOrder
} = require("./orderLifecycle");

const {
    isPlainObject
} = require("./inputValidation");

const {
    buildReconciliationContext
} = require("./razorpayReconciliationAdapter");

const {
    validateOptionalContext,
    lockAdminReconciliationContext,
    buildNonMatchOutcome,
    persistAdminOutcomeInTransaction,
    persistAlreadyProcessedInTransaction
} = require("./adminReconciliationContext");


// ==================================================
// THE PLANT PARK
// PAYMENT RECONCILIATION SERVICE
// ==================================================


// ==================================================
// 1. RECONCILIATION CONSTANTS
// ==================================================

const UNRESOLVED_STATES = Object.freeze([
    "creating",
    "creation_unknown"
]);

const NON_MATCH_OUTCOMES = Object.freeze([
    "not_found",
    "ambiguous",
    "conflict",
    "search_incomplete"
]);


// ==================================================
// 2. SANITIZED RECONCILIATION ERROR
// ==================================================

function reconciliationError() {

    return new PaymentError(
        "PAYMENT_RECONCILIATION_REQUIRED",
        "Payment requires reconciliation.",
        409
    );
}


// ==================================================
// 3. VALIDATE SERVICE DEPENDENCIES
// ==================================================

function validateDependencies(pool, adapter) {

    if (
        !pool ||

        typeof pool.connect !== "function" ||

        !adapter ||

        typeof adapter.discoverOrder !== "function"
    ) {

        throw new PaymentError(
            "INVALID_RECONCILIATION_DEPENDENCIES",
            "Payment reconciliation is unavailable.",
            500
        );
    }
}


// ==================================================
// 4. CHECK WHETHER ATTEMPT IS ALREADY PROCESSED
// ==================================================

function isAlreadyProcessed(attempt) {

    return (
        !UNRESOLVED_STATES.includes(
            attempt.state
        ) ||

        attempt.razorpay_order_id !== null
    );
}


// ==================================================
// 5. SERIALIZE ALREADY-PROCESSED ATTEMPT
// ==================================================

function serializeAlreadyProcessed(attempt) {

    return Object.freeze({

        outcome: "already_processed",

        attemptId: validateAttemptId(
            attempt.id
        ),

        state: attempt.state,

        requiresReview:
            attempt.state === "review_required"
    });
}


// ==================================================
// 6. SERIALIZE NON-MATCH RESULT
// ==================================================

function serializeNonMatch(observation) {

    if (
        !isPlainObject(observation) ||

        !NON_MATCH_OUTCOMES.includes(
            observation.outcome
        ) ||

        Object.hasOwn(observation, "order")
    ) {

        throw reconciliationError();
    }

    return Object.freeze({

        outcome: observation.outcome,

        attemptId: validateAttemptId(
            observation.attemptId
        ),

        requiresReview: [
            "ambiguous",
            "conflict"
        ].includes(
            observation.outcome
        )
    });
}


// ==================================================
// 7. LOAD TRUSTED PAYMENT ATTEMPT SNAPSHOT
// ==================================================

async function loadAttemptSnapshot(
    pool,
    customerId,
    orderId,
    attemptId,
    adminContext = undefined
) {

    customerId = validateCustomerId(
        customerId
    );

    orderId = validateOrderId(
        orderId
    );

    attemptId = validateAttemptId(
        attemptId
    );

    adminContext = validateOptionalContext(
        adminContext,
        orderId,
        attemptId
    );

    return runTransaction(pool, async client => {

        // Administrative lock must precede
        // all financial row locks.

        await lockAdminReconciliationContext(
            client,
            adminContext,
            orderId,
            attemptId
        );

        // Lock order:
        // administrative operation -> order -> attempt.

        const order = await lockOrder(
            client,
            customerId,
            orderId
        );

        const attempt = await lockPaymentAttempt(
            client,
            orderId,
            attemptId
        );

        const amount = rupeesToPaise(
            order.total_amount
        );

        assertAttemptMatchesOrder(
            attempt,
            amount
        );

        // Do not rediscover already processed attempts.

        if (isAlreadyProcessed(attempt)) {

            const result =
                serializeAlreadyProcessed(attempt);

            // Record the non-mutating outcome
            // while the payment attempt is locked.

            await persistAlreadyProcessedInTransaction(
                client,
                adminContext,
                attempt
            );

            return result;
        }

        // Create a trusted immutable snapshot.

        const snapshot = Object.freeze({

            id: attempt.id,

            state: attempt.state,

            razorpay_order_id:
                attempt.razorpay_order_id,

            receipt: attempt.receipt,

            amount_paise:
                normalizeStoredAmountPaise(
                    attempt.amount_paise
                ),

            currency: attempt.currency
        });

        buildReconciliationContext(snapshot);

        return Object.freeze({

            outcome: "ready",

            attempt: snapshot
        });
    });
}


// ==================================================
// 8. VALIDATE PROVIDER OBSERVATION
// ==================================================

function validateObservation(
    observation,
    attempt
) {

    if (
        !isPlainObject(observation) ||

        observation.attemptId !== attempt.id
    ) {

        throw reconciliationError();
    }

    // Non-match observations must not contain
    // provider order evidence.

    if (
        NON_MATCH_OUTCOMES.includes(
            observation.outcome
        )
    ) {

        if (
            Object.hasOwn(
                observation,
                "order"
            )
        ) {

            throw reconciliationError();
        }

        return Object.freeze({

            outcome: observation.outcome,

            attemptId: attempt.id
        });
    }

    if (observation.outcome !== "matched") {

        throw reconciliationError();
    }

    // Revalidate provider financial evidence.

    const provider = validateProviderOrder(

        observation.order,

        {
            amount: normalizeStoredAmountPaise(
                attempt.amount_paise
            ),

            receipt: attempt.receipt
        }
    );

    if (
        provider.currency !== attempt.currency ||

        (
            Object.hasOwn(
                observation.order,
                "partial_payment"
            ) &&

            observation.order.partial_payment !== false
        )
    ) {

        throw reconciliationError();
    }

    // Return only trusted provider fields.

    return Object.freeze({

        outcome: "matched",

        attemptId: attempt.id,

        order: Object.freeze({

            entity: "order",

            id: provider.id,

            amount: provider.amount,

            currency: provider.currency,

            receipt: provider.receipt,

            status: provider.status
        })
    });
}


// ==================================================
// 9. FINALIZE NON-MATCH OBSERVATION
// ==================================================

async function finalizeNonMatchObservation(
    pool,
    customerId,
    orderId,
    attemptId,
    snapshot,
    observation,
    adminContext = undefined
) {

    customerId = validateCustomerId(
        customerId
    );

    orderId = validateOrderId(
        orderId
    );

    attemptId = validateAttemptId(
        attemptId
    );

    adminContext = validateOptionalContext(
        adminContext,
        orderId,
        attemptId
    );

    if (
        !isPlainObject(snapshot) ||

        snapshot.id !== attemptId
    ) {

        throw reconciliationError();
    }

    const verified = validateObservation(
        observation,
        snapshot
    );

    if (
        !NON_MATCH_OUTCOMES.includes(
            verified.outcome
        )
    ) {

        throw reconciliationError();
    }

    const result = serializeNonMatch(
        verified
    );

    // Preserve the original customer and
    // background reconciliation behavior.

    if (adminContext === undefined) {

        return result;
    }

    // Administrative outcomes must be recorded
    // against the current locked database state.

    return runTransaction(pool, async client => {

        await lockAdminReconciliationContext(
            client,
            adminContext,
            orderId,
            attemptId
        );

        const order = await lockOrder(
            client,
            customerId,
            orderId
        );

        const attempt = await lockPaymentAttempt(
            client,
            orderId,
            attemptId
        );

        const amount = rupeesToPaise(
            order.total_amount
        );

        assertAttemptMatchesOrder(
            attempt,
            amount
        );

        // Validate the original immutable snapshot.

        assertReconciliationSnapshot(
            attempt,
            snapshot
        );

        // Another worker may have resolved the
        // attempt during external provider discovery.

        if (isAlreadyProcessed(attempt)) {

            const processed =
                serializeAlreadyProcessed(attempt);

            await persistAlreadyProcessedInTransaction(
                client,
                adminContext,
                attempt
            );

            return processed;
        }

        // The attempt is still unresolved.
        // Record the verified provider observation.

        const evidence = buildNonMatchOutcome(
            adminContext,
            verified
        );

        await persistAdminOutcomeInTransaction(
            client,
            adminContext,
            orderId,
            attemptId,
            evidence
        );

        return result;
    });
}


// ==================================================
// 10. SERIALIZE VERIFIED LINKED ATTEMPT
// ==================================================

function serializeLinkedAttempt(
    linked,
    snapshot,
    providerOrder
) {

    if (
        !isPlainObject(linked) ||

        linked.id !== snapshot.id ||

        linked.receipt !== snapshot.receipt ||

        linked.razorpay_order_id !== providerOrder.id ||

        normalizeStoredAmountPaise(
            linked.amount_paise
        ) !== snapshot.amount_paise ||

        linked.currency !== snapshot.currency ||

        ![
            "awaiting_payment",
            "review_required"
        ].includes(linked.state)
    ) {

        throw reconciliationError();
    }

    return Object.freeze({

        outcome: "linked",

        attemptId: linked.id,

        state: linked.state,

        requiresReview:
            linked.state === "review_required"
    });
}


// ==================================================
// 11. CREATE PAYMENT RECONCILIATION SERVICE
// ==================================================

function createPaymentReconciliationService({
    pool,
    adapter
} = {}) {

    validateDependencies(pool, adapter);


    async function reconcileAttempt(
        customerId,
        orderId,
        attemptId,
        adminContext = undefined
    ) {

        // A. Validate all identifiers.

        customerId = validateCustomerId(
            customerId
        );

        orderId = validateOrderId(
            orderId
        );

        attemptId = validateAttemptId(
            attemptId
        );

        adminContext = validateOptionalContext(
            adminContext,
            orderId,
            attemptId
        );


        // B. Load trusted database snapshot.

        const prepared = await loadAttemptSnapshot(
            pool,
            customerId,
            orderId,
            attemptId,
            adminContext
        );

        if (prepared.outcome !== "ready") {

            return prepared;
        }

        const snapshot = prepared.attempt;


        // C. Discover provider order outside
        // the database transaction.

        const observation =
            await adapter.discoverOrder(
                snapshot
            );


        // D. Independently validate the observation.

        const verified = validateObservation(
            observation,
            snapshot
        );


        // E. Preserve unresolved attempts when
        // provider evidence is insufficient.

        if (verified.outcome !== "matched") {

            return finalizeNonMatchObservation(
                pool,
                customerId,
                orderId,
                attemptId,
                snapshot,
                verified,
                adminContext
            );
        }


        // F. Reacquire database locks and validate
        // the original snapshot before linking.
        //
        // linkProviderOrder is responsible for
        // atomic financial mutation and durable
        // administrative outcome persistence.

        const linked = await linkProviderOrder(

            pool,

            customerId,

            orderId,

            attemptId,

            verified.order,

            snapshot,

            adminContext
        );


        // G. Return sanitized reconciliation result.
        //
        // No execution token or administrative
        // context is exposed in this response.

        return serializeLinkedAttempt(

            linked,

            snapshot,

            verified.order
        );
    }


    return Object.freeze({

        reconcileAttempt
    });
}


// ==================================================
// 12. PUBLIC EXPORTS
// ==================================================

module.exports = {

    UNRESOLVED_STATES,

    NON_MATCH_OUTCOMES,

    reconciliationError,

    validateDependencies,

    isAlreadyProcessed,

    serializeAlreadyProcessed,

    serializeNonMatch,

    loadAttemptSnapshot,

    validateObservation,

    finalizeNonMatchObservation,

    serializeLinkedAttempt,

    createPaymentReconciliationService
};
