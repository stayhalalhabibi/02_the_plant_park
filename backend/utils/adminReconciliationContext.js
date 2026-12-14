
"use strict";

const {
    PaymentError
} = require("./paymentValidation");

const {
    OPERATION_STATES,
    RECONCILIATION_OUTCOMES,
    isPlainObject,
    validateOperationIdentity,
    validateOutcomeEvidence,
    validateAuditAttemptId,
    validateAuditOrderId
} = require("./adminAuditOperationState");

const {
    validateExecutionFence,
    lockExecutionFence
} = require("./adminAuditExecutionFence");

const {
    recordOutcomeInTransaction,
    recordNonMutatingOutcome
} = require("./adminAuditOutcomePersistence");


// ==================================================
// THE PLANT PARK
// ADMINISTRATIVE RECONCILIATION CONTEXT
// ==================================================


// ==================================================
// 1. INTERNAL CONTEXT REGISTRY
// ==================================================

const trustedContexts = new WeakSet();

const NON_MATCH_OUTCOMES = Object.freeze([
    RECONCILIATION_OUTCOMES.NOT_FOUND,
    RECONCILIATION_OUTCOMES.SEARCH_INCOMPLETE,
    RECONCILIATION_OUTCOMES.AMBIGUOUS,
    RECONCILIATION_OUTCOMES.CONFLICT
]);


// ==================================================
// 2. CONTROLLED ERROR
// ==================================================

function contextError(
    code = "INVALID_ADMIN_RECONCILIATION_CONTEXT"
) {
    return new PaymentError(
        code,
        "Invalid administrative reconciliation context.",
        409
    );
}


// ==================================================
// 3. CREATE TRUSTED EXECUTION CONTEXT
// ==================================================

function createAdminReconciliationContext(claim) {

    if (!isPlainObject(claim)) {
        throw contextError();
    }

    if (
        claim.operationStatus !==
        OPERATION_STATES.EXECUTING
    ) {
        throw contextError(
            "ADMIN_RECONCILIATION_NOT_EXECUTING"
        );
    }

    const identity = validateOperationIdentity({
        operationId: claim.operationId,
        adminId: claim.adminId,
        attemptId: claim.attemptId,
        orderId: claim.orderId
    });

    const fence = validateExecutionFence({
        operationId: claim.operationId,
        executionToken: claim.executionToken
    });

    const context = Object.freeze({
        identity,
        fence
    });

    trustedContexts.add(context);

    return context;
}


// ==================================================
// 4. VALIDATE TRUSTED CONTEXT
// ==================================================

function assertTrustedContext(context) {

    if (
        !context ||
        typeof context !== "object" ||
        !trustedContexts.has(context)
    ) {
        throw contextError();
    }

    return context;
}


// ==================================================
// 5. VALIDATE TARGET PAYMENT ATTEMPT
// ==================================================

function assertContextTarget(
    context,
    orderId,
    attemptId
) {
    assertTrustedContext(context);

    const validatedOrderId =
        validateAuditOrderId(orderId);

    const validatedAttemptId =
        validateAuditAttemptId(attemptId);

    if (
        context.identity.orderId !==
            validatedOrderId ||

        context.identity.attemptId !==
            validatedAttemptId
    ) {
        throw contextError(
            "ADMIN_RECONCILIATION_TARGET_MISMATCH"
        );
    }

    return context;
}


// ==================================================
// 6. OPTIONAL CONTEXT FOR LEGACY COMPATIBILITY
// ==================================================

function validateOptionalContext(
    context,
    orderId,
    attemptId
) {
    if (context === undefined) {
        return undefined;
    }

    return assertContextTarget(
        context,
        orderId,
        attemptId
    );
}


// ==================================================
// 7. SAFE CONTEXT SERIALIZATION
// ==================================================

function serializeAdminReconciliationContext(context) {

    assertTrustedContext(context);

    return Object.freeze({
        operationId: context.identity.operationId,
        adminId: context.identity.adminId,
        attemptId: context.identity.attemptId,
        orderId: context.identity.orderId,
        operationType: context.identity.operationType
    });
}


// ==================================================
// 8. ACQUIRE TRANSACTION EXECUTION FENCE
// ==================================================

async function lockAdminReconciliationContext(
    client,
    context,
    orderId,
    attemptId
) {
    const validated = validateOptionalContext(
        context,
        orderId,
        attemptId
    );

    if (validated === undefined) {
        return null;
    }

    return lockExecutionFence(
        client,
        validated.fence,
        validated.identity
    );
}


// ==================================================
// 9. VALIDATE LOCKED PAYMENT ATTEMPT
// ==================================================

function assertAttemptIdentity(context, attempt) {

    assertTrustedContext(context);

    if (!isPlainObject(attempt)) {
        throw contextError(
            "INVALID_ADMIN_RECONCILIATION_ATTEMPT"
        );
    }

    assertContextTarget(
        context,
        attempt.order_id,
        attempt.id
    );

    return attempt;
}


// ==================================================
// 10. BUILD PROVIDER LINK OUTCOME
// ==================================================

function buildLinkedOutcome(
    context,
    attempt,
    financialMutation
) {
    assertAttemptIdentity(context, attempt);

    if (typeof financialMutation !== "boolean") {
        throw contextError(
            "INVALID_ADMIN_RECONCILIATION_MUTATION"
        );
    }

    return validateOutcomeEvidence({

        outcome: RECONCILIATION_OUTCOMES.LINKED,

        paymentState: attempt.state,

        providerOrderId:
            attempt.razorpay_order_id,

        financialMutation,

        requiresReview:
            attempt.state === "review_required"

    });
}


// ==================================================
// 11. BUILD ALREADY-PROCESSED OUTCOME
// ==================================================

function buildAlreadyProcessedOutcome(
    context,
    attempt
) {
    assertAttemptIdentity(context, attempt);

    if (
        ["creating", "creation_unknown"].includes(
            attempt.state
        ) &&
        attempt.razorpay_order_id === null
    ) {
        throw contextError(
            "ADMIN_RECONCILIATION_ATTEMPT_UNRESOLVED"
        );
    }

    return validateOutcomeEvidence({

        outcome:
            RECONCILIATION_OUTCOMES.ALREADY_PROCESSED,

        paymentState: attempt.state,

        providerOrderId:
            attempt.razorpay_order_id,

        financialMutation: false,

        requiresReview:
            attempt.state === "review_required"

    });
}


// ==================================================
// 12. BUILD NON-MATCH OUTCOME
// ==================================================

function buildNonMatchOutcome(context, observation) {

    assertTrustedContext(context);

    if (
        !isPlainObject(observation) ||

        observation.attemptId !==
            context.identity.attemptId ||

        !NON_MATCH_OUTCOMES.includes(
            observation.outcome
        ) ||

        Object.hasOwn(observation, "order")
    ) {
        throw contextError(
            "INVALID_ADMIN_RECONCILIATION_OBSERVATION"
        );
    }

    return validateOutcomeEvidence({

        outcome: observation.outcome,

        paymentState: null,

        providerOrderId: null,

        financialMutation: false,

        requiresReview: [
            RECONCILIATION_OUTCOMES.AMBIGUOUS,
            RECONCILIATION_OUTCOMES.CONFLICT
        ].includes(observation.outcome)

    });
}


// ==================================================
// 13. PERSIST OUTCOME INSIDE FINANCIAL TRANSACTION
// ==================================================

async function persistAdminOutcomeInTransaction(
    client,
    context,
    orderId,
    attemptId,
    evidence
) {
    const validated = validateOptionalContext(
        context,
        orderId,
        attemptId
    );

    if (validated === undefined) {
        return null;
    }

    const safeEvidence =
        validateOutcomeEvidence(evidence);

    return recordOutcomeInTransaction(
        client,
        validated.fence,
        validated.identity,
        safeEvidence
    );
}


// ==================================================
// 14. PERSIST PROVIDER LINK OUTCOME
// ==================================================

async function persistLinkedOutcomeInTransaction(
    client,
    context,
    attempt,
    financialMutation
) {
    if (context === undefined) {
        return null;
    }

    const evidence = buildLinkedOutcome(
        context,
        attempt,
        financialMutation
    );

    return persistAdminOutcomeInTransaction(
        client,
        context,
        attempt.order_id,
        attempt.id,
        evidence
    );
}


// ==================================================
// 15. PERSIST ALREADY-PROCESSED OUTCOME
// ==================================================

async function persistAlreadyProcessedInTransaction(
    client,
    context,
    attempt
) {
    if (context === undefined) {
        return null;
    }

    const evidence = buildAlreadyProcessedOutcome(
        context,
        attempt
    );

    return persistAdminOutcomeInTransaction(
        client,
        context,
        attempt.order_id,
        attempt.id,
        evidence
    );
}


// ==================================================
// 16. PERSIST NON-MUTATING PROVIDER OBSERVATION
// ==================================================

async function persistNonMatchOutcome(
    pool,
    context,
    orderId,
    attemptId,
    observation
) {
    const validated = validateOptionalContext(
        context,
        orderId,
        attemptId
    );

    if (validated === undefined) {
        return null;
    }

    const evidence = buildNonMatchOutcome(
        validated,
        observation
    );

    return recordNonMutatingOutcome(
        pool,
        validated.fence,
        validated.identity,
        evidence
    );
}


// ==================================================
// 17. PUBLIC EXPORTS
// ==================================================

module.exports = Object.freeze({

    NON_MATCH_OUTCOMES,

    createAdminReconciliationContext,

    assertTrustedContext,

    assertContextTarget,

    validateOptionalContext,

    serializeAdminReconciliationContext,

    lockAdminReconciliationContext,

    assertAttemptIdentity,

    buildLinkedOutcome,

    buildAlreadyProcessedOutcome,

    buildNonMatchOutcome,

    persistAdminOutcomeInTransaction,

    persistLinkedOutcomeInTransaction,

    persistAlreadyProcessedInTransaction,

    persistNonMatchOutcome

});
