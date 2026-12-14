
"use strict";

const { PaymentError } = require("./paymentValidation");

const {
    AUDIT_STATES,
    OPERATION_STATES,
    isPlainObject,
    validateOperationId,
    validateAuditClaimToken,
    isTerminalOperationState,
    normalizeAuditErrorCode
} = require("./adminAuditOperationState");

// ==================================================
// 1. RECOVERY DEFAULTS
// ==================================================

const DEFAULT_RECOVERY_OPTIONS = Object.freeze({
    batchSize: 10,
    leaseSeconds: 120,
    maxAttempts: 10,
    baseRetrySeconds: 30,
    maxRetrySeconds: 3600,
    workerIntervalMs: 10000,
    interruptionBatchSize: 20,
    requestAgeSeconds: 300
});

const RECOVERY_LIMITS = Object.freeze({
    batchSize: Object.freeze([1, 100]),
    leaseSeconds: Object.freeze([30, 900]),
    maxAttempts: Object.freeze([1, 100]),
    baseRetrySeconds: Object.freeze([1, 3600]),
    maxRetrySeconds: Object.freeze([1, 86400]),
    workerIntervalMs: Object.freeze([1000, 3600000]),
    interruptionBatchSize: Object.freeze([1, 100]),
    requestAgeSeconds: Object.freeze([60, 86400])
});

// ==================================================
// 2. RECOVERY OUTCOMES
// ==================================================

const RECOVERY_OUTCOMES = Object.freeze({
    RECORDED: "recorded",
    ALREADY_RECORDED: "already_recorded",
    RETRY_REQUIRED: "retry_required",
    REVIEW_REQUIRED: "review_required",
    CLAIM_LOST: "claim_lost"
});

const RECOVERY_ERROR_CODES = Object.freeze({
    DELIVERY_FAILED:
        "ADMIN_AUDIT_DELIVERY_FAILED",

    CLAIM_LOST:
        "ADMIN_AUDIT_RECOVERY_CLAIM_LOST",

    ATTEMPTS_EXHAUSTED:
        "ADMIN_AUDIT_RECOVERY_ATTEMPTS_EXHAUSTED",

    EVIDENCE_INCONSISTENT:
        "ADMIN_AUDIT_EVIDENCE_INCONSISTENT",

    INTENT_MISSING:
        "ADMIN_AUDIT_INTENT_MISSING",

    TERMINAL_CONFLICT:
        "ADMIN_AUDIT_TERMINAL_CONFLICT",

    COMMIT_UNCERTAIN:
        "DATABASE_COMMIT_UNCERTAIN"
});

const MAX_BIGINT = 9223372036854775807n;

// ==================================================
// 3. CONFIGURATION VALIDATION
// ==================================================

function validateRecoveryOptions(options = {}) {
    if (!isPlainObject(options)) {
        throw new TypeError(
            "Invalid administrative audit recovery options."
        );
    }

    const config = {};

    for (const key of Object.keys(options)) {
        if (!Object.hasOwn(DEFAULT_RECOVERY_OPTIONS, key)) {
            throw new TypeError(
                `Unknown administrative audit recovery option: ${key}`
            );
        }
    }

    for (const [key, defaultValue] of
        Object.entries(DEFAULT_RECOVERY_OPTIONS)) {

        const value = options[key] === undefined
            ? defaultValue
            : options[key];

        const [minimum, maximum] =
            RECOVERY_LIMITS[key];

        if (
            !Number.isSafeInteger(value) ||
            value < minimum ||
            value > maximum
        ) {
            throw new RangeError(
                `Invalid administrative audit recovery option: ${key}`
            );
        }

        config[key] = value;
    }

    if (
        config.baseRetrySeconds >
        config.maxRetrySeconds
    ) {
        throw new RangeError(
            "Base retry delay cannot exceed maximum retry delay."
        );
    }

    return Object.freeze(config);
}

// ==================================================
// 4. RECOVERY ATTEMPT COUNTER
// ==================================================

function validateRecoveryAttemptCount(value) {
    let count;

    if (typeof value === "bigint") {
        count = value;
    } else if (
        typeof value === "number" &&
        Number.isSafeInteger(value)
    ) {
        count = BigInt(value);
    } else if (
        typeof value === "string" &&
        value.length <= 19 &&
        /^(0|[1-9][0-9]*)$/.test(value) &&
        !/[\r\n]/.test(value)
    ) {
        count = BigInt(value);
    } else {
        throw new PaymentError(
            "INVALID_ADMIN_AUDIT_RECOVERY_COUNT",
            "Invalid audit recovery attempt count.",
            400
        );
    }

    if (count < 0n || count > MAX_BIGINT) {
        throw new PaymentError(
            "INVALID_ADMIN_AUDIT_RECOVERY_COUNT",
            "Audit recovery attempt count is outside the supported range.",
            400
        );
    }

    return count.toString();
}

// ==================================================
// 5. RECOVERY CLAIM VALIDATION
// ==================================================

function validateRecoveryClaim(input) {
    if (!isPlainObject(input)) {
        throw new PaymentError(
            "INVALID_ADMIN_AUDIT_RECOVERY_CLAIM",
            "Invalid administrative audit recovery claim.",
            400
        );
    }

    return Object.freeze({
        operationId:
            validateOperationId(input.operationId),

        claimToken:
            validateAuditClaimToken(input.claimToken)
    });
}

// ==================================================
// 6. TERMINAL OPERATION VALIDATION
// ==================================================

function assertTerminalOperationState(value) {
    if (!isTerminalOperationState(value)) {
        throw new PaymentError(
            "ADMIN_AUDIT_OPERATION_NOT_TERMINAL",
            "Administrative operation is not ready for terminal audit delivery.",
            409
        );
    }

    return value;
}

// ==================================================
// 7. RETRY EXHAUSTION
// ==================================================

function hasExhaustedRecoveryAttempts(
    attempts,
    options = {}
) {
    const config = validateRecoveryOptions(options);

    const count = BigInt(
        validateRecoveryAttemptCount(attempts)
    );

    return count >= BigInt(config.maxAttempts);
}

// ==================================================
// 8. BOUNDED EXPONENTIAL BACKOFF
// ==================================================
//
// Attempt 1: base delay
// Attempt 2: base delay * 2
// Attempt 3: base delay * 4
//
// Random jitter reduces synchronized worker retries.
// The final delay never exceeds the configured cap.
//
// ==================================================

function calculateRecoveryRetryDelay(
    attempts,
    options = {},
    random = Math.random
) {
    const config = validateRecoveryOptions(options);

    const count = BigInt(
        validateRecoveryAttemptCount(attempts)
    );

    if (count < 1n) {
        throw new RangeError(
            "Retry delay requires at least one recovery attempt."
        );
    }

    if (typeof random !== "function") {
        throw new TypeError(
            "A valid random function is required."
        );
    }

    const sample = random();

    if (
        !Number.isFinite(sample) ||
        sample < 0 ||
        sample >= 1
    ) {
        throw new RangeError(
            "Invalid retry jitter value."
        );
    }

    const exponent = Number(
        count > 32n ? 31n : count - 1n
    );

    const boundedDelay = Math.min(
        config.maxRetrySeconds,
        config.baseRetrySeconds * (2 ** exponent)
    );

    const jitterRange = Math.floor(
        boundedDelay * 0.2
    );

    const jitter = Math.floor(
        sample * (jitterRange + 1)
    );

    return Math.min(
        config.maxRetrySeconds,
        boundedDelay + jitter
    );
}

// ==================================================
// 9. SAFE RECOVERY ERROR CLASSIFICATION
// ==================================================
//
// Unknown errors remain retryable until exhaustion.
// Evidence conflicts require manual review.
//
// An uncertain commit must be inspected using
// durable database evidence before finalization.
//
// ==================================================

function classifyRecoveryError(error) {
    const code = normalizeAuditErrorCode(
        error?.code,
        RECOVERY_ERROR_CODES.DELIVERY_FAILED
    );

    if (code === RECOVERY_ERROR_CODES.CLAIM_LOST) {
        return Object.freeze({
            outcome: RECOVERY_OUTCOMES.CLAIM_LOST,
            errorCode: code,
            requiresInspection: false
        });
    }

    if (code === RECOVERY_ERROR_CODES.COMMIT_UNCERTAIN) {
        return Object.freeze({
            outcome: RECOVERY_OUTCOMES.RETRY_REQUIRED,
            errorCode: code,
            requiresInspection: true
        });
    }

    const permanentErrors = [
        RECOVERY_ERROR_CODES.EVIDENCE_INCONSISTENT,
        RECOVERY_ERROR_CODES.INTENT_MISSING,
        RECOVERY_ERROR_CODES.TERMINAL_CONFLICT
    ];

    if (permanentErrors.includes(code)) {
        return Object.freeze({
            outcome: RECOVERY_OUTCOMES.REVIEW_REQUIRED,
            errorCode: code,
            requiresInspection: false
        });
    }

    return Object.freeze({
        outcome: RECOVERY_OUTCOMES.RETRY_REQUIRED,
        errorCode: code,
        requiresInspection: false
    });
}

// ==================================================
// 10. RECOVERY SUMMARY
// ==================================================

function createAuditRecoverySummary() {
    return {
        selected: 0,
        processed: 0,
        recorded: 0,
        alreadyRecorded: 0,
        retryRequired: 0,
        reviewRequired: 0,
        claimLost: 0,
        abandonedRequests: 0,
        interruptedExecutions: 0,
        errors: 0
    };
}

// ==================================================
// 11. PUBLIC EXPORTS
// ==================================================

module.exports = Object.freeze({
    AUDIT_STATES,
    OPERATION_STATES,

    DEFAULT_RECOVERY_OPTIONS,
    RECOVERY_LIMITS,

    RECOVERY_OUTCOMES,
    RECOVERY_ERROR_CODES,

    validateRecoveryOptions,
    validateRecoveryAttemptCount,
    validateRecoveryClaim,
    assertTerminalOperationState,

    hasExhaustedRecoveryAttempts,
    calculateRecoveryRetryDelay,
    classifyRecoveryError,

    createAuditRecoverySummary
});
