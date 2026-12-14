
"use strict";

const { PaymentError } = require("./paymentValidation");

// ==================================================
// 1. OPERATION CONSTANTS
// ==================================================

const OPERATION_TYPES = Object.freeze({
    PAYMENT_RECONCILIATION: "payment_reconciliation"
});

const OPERATION_STATES = Object.freeze({
    REQUESTED: "requested",
    EXECUTING: "executing",
    OUTCOME_RECORDED: "outcome_recorded",
    OUTCOME_UNKNOWN: "outcome_unknown",
    FAILED: "failed"
});

const AUDIT_STATES = Object.freeze({
    PENDING: "pending",
    PROCESSING: "processing",
    RETRY_REQUIRED: "retry_required",
    RECORDED: "recorded",
    REVIEW_REQUIRED: "review_required"
});

const RECONCILIATION_OUTCOMES = Object.freeze({
    LINKED: "linked",
    ALREADY_PROCESSED: "already_processed",
    NOT_FOUND: "not_found",
    SEARCH_INCOMPLETE: "search_incomplete",
    AMBIGUOUS: "ambiguous",
    CONFLICT: "conflict"
});

const AUDIT_PHASES = Object.freeze({
    INTENT: "intent",
    TERMINAL: "terminal"
});

const AUDIT_ACTIONS = Object.freeze({
    REQUESTED: "PAYMENT_RECONCILIATION_REQUESTED",
    RESULT: "PAYMENT_RECONCILIATION_RESULT",
    ERROR: "PAYMENT_RECONCILIATION_ERROR",
    OUTCOME_UNKNOWN:
        "PAYMENT_RECONCILIATION_OUTCOME_UNKNOWN"
});

const PAYMENT_STATES = Object.freeze([
    "creating",
    "creation_unknown",
    "awaiting_payment",
    "captured",
    "completed",
    "review_required",
    "closed"
]);

const TERMINAL_OPERATION_STATES = Object.freeze([
    OPERATION_STATES.OUTCOME_RECORDED,
    OPERATION_STATES.OUTCOME_UNKNOWN,
    OPERATION_STATES.FAILED
]);

const DEFAULT_EXECUTION_LEASE_SECONDS = 120;
const MIN_EXECUTION_LEASE_SECONDS = 30;
const MAX_EXECUTION_LEASE_SECONDS = 900;

const MAX_BIGINT = 9223372036854775807n;

// ==================================================
// 2. COMMON VALIDATION
// ==================================================

function invalid(code, message) {
    return new PaymentError(code, message, 400);
}

function isPlainObject(value) {
    if (
        value === null ||
        typeof value !== "object" ||
        Array.isArray(value)
    ) {
        return false;
    }

    const prototype = Object.getPrototypeOf(value);

    return (
        prototype === Object.prototype ||
        prototype === null
    );
}

function validateBigintId(value, code) {
    if (
        typeof value !== "string" ||
        !/^[1-9][0-9]{0,18}$/.test(value) ||
        /[\r\n]/.test(value) ||
        BigInt(value) > MAX_BIGINT
    ) {
        throw invalid(code, "Invalid identifier.");
    }

    return value;
}

function validateAdminId(value) {
    return validateBigintId(
        value,
        "INVALID_AUDIT_ADMIN_ID"
    );
}

function validateAuditAttemptId(value) {
    return validateBigintId(
        value,
        "INVALID_AUDIT_ATTEMPT_ID"
    );
}

function validateAuditOrderId(value) {
    if (
        !Number.isInteger(value) ||
        value < 1 ||
        value > 2147483647
    ) {
        throw invalid(
            "INVALID_AUDIT_ORDER_ID",
            "Invalid order identifier."
        );
    }

    return value;
}

// ==================================================
// 3. UUID VALIDATION
// ==================================================

function validateUuid(value, code) {
    if (
        typeof value !== "string" ||
        value.length !== 36 ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
            .test(value)
    ) {
        throw invalid(code, "Invalid operation token.");
    }

    return value.toLowerCase();
}

function validateOperationId(value) {
    return validateUuid(
        value,
        "INVALID_AUDIT_OPERATION_ID"
    );
}

function validateExecutionToken(value) {
    return validateUuid(
        value,
        "INVALID_AUDIT_EXECUTION_TOKEN"
    );
}

function validateAuditClaimToken(value) {
    return validateUuid(
        value,
        "INVALID_AUDIT_CLAIM_TOKEN"
    );
}

// ==================================================
// 4. STATE VALIDATION
// ==================================================

function validateOperationState(value) {
    if (!Object.values(OPERATION_STATES).includes(value)) {
        throw invalid(
            "INVALID_AUDIT_OPERATION_STATE",
            "Invalid administrative operation state."
        );
    }

    return value;
}

function validateAuditState(value) {
    if (!Object.values(AUDIT_STATES).includes(value)) {
        throw invalid(
            "INVALID_AUDIT_DELIVERY_STATE",
            "Invalid audit delivery state."
        );
    }

    return value;
}

function validateReconciliationOutcome(value) {
    if (
        !Object.values(RECONCILIATION_OUTCOMES)
            .includes(value)
    ) {
        throw invalid(
            "INVALID_AUDIT_OUTCOME",
            "Invalid reconciliation outcome."
        );
    }

    return value;
}

function isTerminalOperationState(value) {
    return TERMINAL_OPERATION_STATES.includes(value);
}

// ==================================================
// 5. EXECUTION LEASE VALIDATION
// ==================================================

function validateExecutionLeaseSeconds(
    value = DEFAULT_EXECUTION_LEASE_SECONDS
) {
    if (
        !Number.isInteger(value) ||
        value < MIN_EXECUTION_LEASE_SECONDS ||
        value > MAX_EXECUTION_LEASE_SECONDS
    ) {
        throw invalid(
            "INVALID_AUDIT_EXECUTION_LEASE",
            "Invalid execution lease duration."
        );
    }

    return value;
}

// ==================================================
// 6. SAFE ERROR CODES
// ==================================================

function normalizeAuditErrorCode(
    value,
    fallback = "ADMIN_AUDIT_OPERATION_FAILED"
) {
    const valid = code => (
        typeof code === "string" &&
        !/[\r\n]/.test(code) &&
        /^[A-Z][A-Z0-9_]{0,99}$/.test(code)
    );

    if (valid(value)) {
        return value;
    }

    if (!valid(fallback)) {
        throw invalid(
            "INVALID_AUDIT_ERROR_CODE",
            "Invalid audit error code."
        );
    }

    return fallback;
}

// ==================================================
// 7. SAFE REQUEST METADATA
// ==================================================

function normalizeAuditMetadata({
    ipAddress = null,
    userAgent = null
} = {}) {
    const { isIP } = require("node:net");

    const safeIp = (
        typeof ipAddress === "string" &&
        isIP(ipAddress) !== 0
    ) ? ipAddress : null;

    const safeUserAgent = (
        typeof userAgent === "string"
    )
        ? Array.from(
            userAgent.replace(/[\u0000-\u001f\u007f]/g, "")
        ).slice(0, 512).join("")
        : null;

    return Object.freeze({
        ipAddress: safeIp,
        userAgent: safeUserAgent
    });
}

// ==================================================
// 8. OPERATION IDENTITY
// ==================================================

function validateOperationIdentity(input) {
    if (!isPlainObject(input)) {
        throw invalid(
            "INVALID_AUDIT_OPERATION",
            "Invalid administrative operation."
        );
    }

    return Object.freeze({
        operationId: validateOperationId(
            input.operationId
        ),

        adminId: validateAdminId(
            input.adminId
        ),

        attemptId: validateAuditAttemptId(
            input.attemptId
        ),

        orderId: validateAuditOrderId(
            input.orderId
        ),

        operationType:
            OPERATION_TYPES.PAYMENT_RECONCILIATION
    });
}

// ==================================================
// 9. VERIFIED OUTCOME EVIDENCE
// ==================================================

function validateOutcomeEvidence(input) {
    if (!isPlainObject(input)) {
        throw invalid(
            "INVALID_AUDIT_EVIDENCE",
            "Invalid reconciliation evidence."
        );
    }

    const outcome = validateReconciliationOutcome(
        input.outcome
    );

    const paymentState = input.paymentState ?? null;
    const providerOrderId = input.providerOrderId ?? null;

    if (
        paymentState !== null &&
        !PAYMENT_STATES.includes(paymentState)
    ) {
        throw invalid(
            "INVALID_AUDIT_PAYMENT_STATE",
            "Invalid payment state."
        );
    }

    if (
        providerOrderId !== null &&
        (
            typeof providerOrderId !== "string" ||
            providerOrderId.length > 100 ||
            /[\r\n]/.test(providerOrderId) ||
            !/^order_[A-Za-z0-9]+$/.test(providerOrderId)
        )
    ) {
        throw invalid(
            "INVALID_AUDIT_PROVIDER_ORDER",
            "Invalid provider order identifier."
        );
    }

    if (
        typeof input.financialMutation !== "boolean" ||
        typeof input.requiresReview !== "boolean"
    ) {
        throw invalid(
            "INVALID_AUDIT_EVIDENCE_FLAGS",
            "Invalid reconciliation evidence flags."
        );
    }

    if (
        outcome === RECONCILIATION_OUTCOMES.LINKED &&
        (
            providerOrderId === null ||
            ![
                "awaiting_payment",
                "review_required"
            ].includes(paymentState)
        )
    ) {
        throw invalid(
            "INVALID_AUDIT_LINK_EVIDENCE",
            "Incomplete provider linking evidence."
        );
    }

    if (
        input.financialMutation &&
        outcome !== RECONCILIATION_OUTCOMES.LINKED
    ) {
        throw invalid(
            "INVALID_AUDIT_MUTATION_EVIDENCE",
            "Invalid financial mutation evidence."
        );
    }

    const mandatoryReview = (
        outcome === RECONCILIATION_OUTCOMES.AMBIGUOUS ||
        outcome === RECONCILIATION_OUTCOMES.CONFLICT ||
        paymentState === "review_required"
    );

    if (mandatoryReview && !input.requiresReview) {
        throw invalid(
            "INVALID_AUDIT_REVIEW_EVIDENCE",
            "Required review cannot be omitted."
        );
    }

    // Explicit allowlist: never persist arbitrary
    // provider responses or request payloads.

    return Object.freeze({
        outcome,
        paymentState,
        providerOrderId,
        financialMutation: input.financialMutation,
        requiresReview: input.requiresReview
    });
}

// ==================================================
// 10. TERMINAL AUDIT ACTION
// ==================================================

function getTerminalAuditAction(operationState) {
    switch (operationState) {

        case OPERATION_STATES.OUTCOME_RECORDED:
            return AUDIT_ACTIONS.RESULT;

        case OPERATION_STATES.OUTCOME_UNKNOWN:
            return AUDIT_ACTIONS.OUTCOME_UNKNOWN;

        case OPERATION_STATES.FAILED:
            return AUDIT_ACTIONS.ERROR;

        default:
            throw invalid(
                "AUDIT_OPERATION_NOT_TERMINAL",
                "Administrative operation is not terminal."
            );
    }
}

// ==================================================
// 11. PUBLIC EXPORTS
// ==================================================

module.exports = Object.freeze({
    OPERATION_TYPES,
    OPERATION_STATES,
    AUDIT_STATES,
    RECONCILIATION_OUTCOMES,
    AUDIT_PHASES,
    AUDIT_ACTIONS,
    PAYMENT_STATES,
    TERMINAL_OPERATION_STATES,

    DEFAULT_EXECUTION_LEASE_SECONDS,
    MIN_EXECUTION_LEASE_SECONDS,
    MAX_EXECUTION_LEASE_SECONDS,

    isPlainObject,
    validateAdminId,
    validateAuditAttemptId,
    validateAuditOrderId,
    validateOperationId,
    validateExecutionToken,
    validateAuditClaimToken,
    validateOperationState,
    validateAuditState,
    validateReconciliationOutcome,
    isTerminalOperationState,
    validateExecutionLeaseSeconds,
    normalizeAuditErrorCode,
    normalizeAuditMetadata,
    validateOperationIdentity,
    validateOutcomeEvidence,
    getTerminalAuditAction
});
