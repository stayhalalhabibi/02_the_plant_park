
// ==================================================
// THE PLANT PARK
// Payment Recovery State Utility
// ==================================================

"use strict";

const { randomInt } = require("node:crypto");

const {
    PaymentError
} = require("./paymentValidation");


// ==================================================
// 1. RECOVERY STATES
// ==================================================

const RECOVERY_STATES = Object.freeze({

    PENDING: "pending",

    PROCESSING: "processing",

    RETRY_REQUIRED: "retry_required",

    COMPLETED: "completed",

    REVIEW_REQUIRED: "review_required",

    CLOSED: "closed"

});


// ==================================================
// 2. RECOVERY OUTCOMES
// ==================================================

const RECOVERY_OUTCOMES = Object.freeze({

    PAYMENT_PENDING: "payment_pending",

    FULFILLED: "fulfilled",

    ALREADY_FULFILLED: "already_fulfilled",

    RETRY_REQUIRED: "retry_required",

    REVIEW_REQUIRED: "review_required",

    CLOSED: "closed",

    CLAIM_LOST: "claim_lost"

});


// ==================================================
// 3. RECOVERY CONFIGURATION
// ==================================================

const RECOVERY_DEFAULTS = Object.freeze({

    BATCH_SIZE: 10,

    LEASE_SECONDS: 120,

    MAX_CONSECUTIVE_FAILURES: 10,

    BASE_RETRY_SECONDS: 30,

    MAX_RETRY_SECONDS: 3600,

    PENDING_POLL_SECONDS: 300,

    MINIMUM_ATTEMPT_AGE_SECONDS: 120,

    WORKER_INTERVAL_MS: 10000

});

const MAX_BIGINT_ID = 9223372036854775807n;

const MAX_INTEGER = 2147483647;

const UUID_V4_PATTERN =
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const REASON_PATTERN =
    /^[A-Z][A-Z0-9_]{0,99}$/;


// ==================================================
// 4. VALID AUTOMATIC STATE TRANSITIONS
// ==================================================

const ALLOWED_TRANSITIONS = Object.freeze({

    pending: Object.freeze([
        "processing"
    ]),

    processing: Object.freeze([
        "pending",
        "processing",
        "retry_required",
        "completed",
        "review_required",
        "closed"
    ]),

    retry_required: Object.freeze([
        "processing"
    ]),

    completed: Object.freeze([]),

    review_required: Object.freeze([]),

    closed: Object.freeze([])

});


// ==================================================
// 5. BASIC VALIDATION
// ==================================================

function reject(code, message, status = 400) {

    throw new PaymentError(
        code,
        message,
        status
    );

}


function isPlainObject(value) {

    if (
        value === null ||
        typeof value !== "object"
    ) {
        return false;
    }

    const prototype = Object.getPrototypeOf(value);

    return (
        prototype === Object.prototype ||
        prototype === null
    );

}


function validateInteger(
    value,
    name,
    minimum,
    maximum
) {

    if (
        !Number.isSafeInteger(value) ||
        value < minimum ||
        value > maximum
    ) {

        reject(
            "INVALID_RECOVERY_CONFIGURATION",
            `Invalid recovery value: ${name}.`
        );

    }

    return value;

}


// ==================================================
// 6. PAYMENT ATTEMPT ID VALIDATION
// ==================================================

function validateRecoveryAttemptId(value) {

    if (
        typeof value !== "string" ||
        !/^[1-9][0-9]{0,18}$/.test(value)
    ) {

        reject(
            "INVALID_RECOVERY_ATTEMPT_ID",
            "Invalid recovery payment attempt ID."
        );

    }

    if (BigInt(value) > MAX_BIGINT_ID) {

        reject(
            "INVALID_RECOVERY_ATTEMPT_ID",
            "Recovery payment attempt ID is out of range."
        );

    }

    return value;

}


// ==================================================
// 7. CLAIM TOKEN VALIDATION
// ==================================================

function validateRecoveryClaimToken(value) {

    if (
        typeof value !== "string" ||
        !UUID_V4_PATTERN.test(value)
    ) {

        reject(
            "INVALID_RECOVERY_CLAIM_TOKEN",
            "Invalid payment recovery claim token."
        );

    }

    return value.toLowerCase();

}


// ==================================================
// 8. RECOVERY CLAIM REFERENCE
// ==================================================

function validateRecoveryClaim(claim) {

    if (!isPlainObject(claim)) {

        reject(
            "INVALID_RECOVERY_CLAIM",
            "Invalid payment recovery claim."
        );

    }

    return Object.freeze({

        attemptId: validateRecoveryAttemptId(
            claim.attemptId
        ),

        claimToken: validateRecoveryClaimToken(
            claim.claimToken
        )

    });

}


// ==================================================
// 9. RECOVERY STATE VALIDATION
// ==================================================

function isValidRecoveryState(state) {

    return Object.values(
        RECOVERY_STATES
    ).includes(state);

}


function isValidRecoveryOutcome(outcome) {

    return Object.values(
        RECOVERY_OUTCOMES
    ).includes(outcome);

}


function isTerminalRecoveryState(state) {

    return (

        state === RECOVERY_STATES.COMPLETED ||

        state === RECOVERY_STATES.REVIEW_REQUIRED ||

        state === RECOVERY_STATES.CLOSED

    );

}


// ==================================================
// 10. STATE TRANSITION VALIDATION
// ==================================================

function canTransitionRecoveryState(
    currentState,
    nextState
) {

    if (
        !isValidRecoveryState(currentState) ||
        !isValidRecoveryState(nextState)
    ) {
        return false;
    }

    return ALLOWED_TRANSITIONS[
        currentState
    ].includes(nextState);

}


function assertRecoveryTransition(
    currentState,
    nextState
) {

    if (
        !canTransitionRecoveryState(
            currentState,
            nextState
        )
    ) {

        reject(
            "INVALID_RECOVERY_TRANSITION",
            "Invalid payment recovery state transition.",
            409
        );

    }

    return true;

}


// ==================================================
// 11. SAFE RECOVERY REASON
// ==================================================

function normalizeRecoveryReason(
    reason,
    fallback = "RECOVERY_RETRY_REQUIRED"
) {

    if (
        typeof fallback !== "string" ||
        !REASON_PATTERN.test(fallback)
    ) {

        reject(
            "INVALID_RECOVERY_REASON",
            "Invalid recovery fallback reason.",
            500
        );

    }

    if (
        typeof reason === "string" &&
        REASON_PATTERN.test(reason)
    ) {
        return reason;
    }

    return fallback;

}


// ==================================================
// 12. RECOVERY CONFIGURATION VALIDATION
// ==================================================

function validateRecoveryOptions(options = {}) {

    if (!isPlainObject(options)) {

        reject(
            "INVALID_RECOVERY_CONFIGURATION",
            "Invalid payment recovery options."
        );

    }

    const config = {

        batchSize: validateInteger(
            options.batchSize ??
                RECOVERY_DEFAULTS.BATCH_SIZE,
            "batchSize",
            1,
            50
        ),

        leaseSeconds: validateInteger(
            options.leaseSeconds ??
                RECOVERY_DEFAULTS.LEASE_SECONDS,
            "leaseSeconds",
            30,
            900
        ),

        maxConsecutiveFailures: validateInteger(
            options.maxConsecutiveFailures ??
                RECOVERY_DEFAULTS.MAX_CONSECUTIVE_FAILURES,
            "maxConsecutiveFailures",
            1,
            100
        ),

        baseRetrySeconds: validateInteger(
            options.baseRetrySeconds ??
                RECOVERY_DEFAULTS.BASE_RETRY_SECONDS,
            "baseRetrySeconds",
            5,
            3600
        ),

        maxRetrySeconds: validateInteger(
            options.maxRetrySeconds ??
                RECOVERY_DEFAULTS.MAX_RETRY_SECONDS,
            "maxRetrySeconds",
            5,
            86400
        ),

        pendingPollSeconds: validateInteger(
            options.pendingPollSeconds ??
                RECOVERY_DEFAULTS.PENDING_POLL_SECONDS,
            "pendingPollSeconds",
            30,
            86400
        ),

        minimumAttemptAgeSeconds: validateInteger(
            options.minimumAttemptAgeSeconds ??
                RECOVERY_DEFAULTS.MINIMUM_ATTEMPT_AGE_SECONDS,
            "minimumAttemptAgeSeconds",
            120,
            86400
        ),

        workerIntervalMs: validateInteger(
            options.workerIntervalMs ??
                RECOVERY_DEFAULTS.WORKER_INTERVAL_MS,
            "workerIntervalMs",
            1000,
            3600000
        )

    };

    if (
        config.baseRetrySeconds >
        config.maxRetrySeconds
    ) {

        reject(
            "INVALID_RECOVERY_CONFIGURATION",
            "Base retry delay exceeds maximum retry delay."
        );

    }

    return Object.freeze(config);

}


// ==================================================
// 13. EXPONENTIAL RETRY BACKOFF
// ==================================================

function calculateRecoveryRetryDelay(
    consecutiveFailures,
    options = {}
) {

    const config =
        validateRecoveryOptions(options);

    validateInteger(
        consecutiveFailures,
        "consecutiveFailures",
        1,
        MAX_INTEGER
    );

    const exponent = Math.min(
        consecutiveFailures - 1,
        30
    );

    const maximumDelay = Math.min(

        config.maxRetrySeconds,

        config.baseRetrySeconds *
            Math.pow(2, exponent)

    );

    // Apply 75%-100% jitter to reduce
    // synchronized retries across workers.

    const minimumDelay = Math.max(

        1,

        Math.ceil(maximumDelay * 0.75)

    );

    return randomInt(
        minimumDelay,
        maximumDelay + 1
    );

}


// ==================================================
// 14. FAILURE COUNTER VALIDATION
// ==================================================

function validateFailureCount(value) {

    return validateInteger(

        value,

        "consecutiveFailures",

        0,

        MAX_INTEGER

    );

}


// ==================================================
// 15. RECOVERY RESULT CONSTRUCTION
// ==================================================

function buildRecoveryResult({

    claim,

    outcome,

    reason = null

} = {}) {

    const reference =
        validateRecoveryClaim(claim);

    if (!isValidRecoveryOutcome(outcome)) {

        reject(
            "INVALID_RECOVERY_OUTCOME",
            "Invalid payment recovery outcome.",
            500
        );

    }

    const defaultReasons = {

        payment_pending:
            "PAYMENT_PENDING",

        fulfilled:
            "ORDER_FULFILLED",

        already_fulfilled:
            "ALREADY_FULFILLED",

        retry_required:
            "RECOVERY_RETRY_REQUIRED",

        review_required:
            "RECOVERY_REVIEW_REQUIRED",

        closed:
            "RECOVERY_CLOSED",

        claim_lost:
            "RECOVERY_CLAIM_LOST"

    };

    return Object.freeze({

        attemptId: reference.attemptId,

        claimToken: reference.claimToken,

        outcome,

        reason: normalizeRecoveryReason(

            reason,

            defaultReasons[outcome]

        )

    });

}


// ==================================================
// 16. BUILD RECOVERY FINALIZATION DECISION
// ==================================================
//
// This function calculates a decision only.
//
// It does not update the database.
//
// The recovery queue must independently verify:
//
// - Current claim token.
// - Current processing status.
// - Active lease.
// - Current persisted failure counter.
//
// ==================================================

function buildRecoveryDecision({

    outcome,

    reason = null,

    consecutiveFailures = 0,

    options = {}

} = {}) {

    const config =
        validateRecoveryOptions(options);

    const failures =
        validateFailureCount(
            consecutiveFailures
        );

    if (!isValidRecoveryOutcome(outcome)) {

        reject(
            "INVALID_RECOVERY_OUTCOME",
            "Invalid payment recovery outcome.",
            500
        );

    }

    switch (outcome) {


        // ==========================================
        // CUSTOMER HAS NOT PAID
        // ==========================================

        case RECOVERY_OUTCOMES.PAYMENT_PENDING:

            return Object.freeze({

                shouldUpdate: true,

                recoveryStatus:
                    RECOVERY_STATES.PENDING,

                consecutiveFailures: 0,

                retryDelaySeconds:
                    config.pendingPollSeconds,

                lastErrorCode: null

            });


        // ==========================================
        // NEW OR EXISTING FULFILLMENT
        // ==========================================

        case RECOVERY_OUTCOMES.FULFILLED:

        case RECOVERY_OUTCOMES.ALREADY_FULFILLED:

            return Object.freeze({

                shouldUpdate: true,

                recoveryStatus:
                    RECOVERY_STATES.COMPLETED,

                consecutiveFailures: 0,

                retryDelaySeconds: null,

                lastErrorCode: null

            });


        // ==========================================
        // TEMPORARY OPERATIONAL FAILURE
        // ==========================================

        case RECOVERY_OUTCOMES.RETRY_REQUIRED: {

            const nextFailures = Math.min(

                failures + 1,

                MAX_INTEGER

            );

            if (
                nextFailures >=
                config.maxConsecutiveFailures
            ) {

                return Object.freeze({

                    shouldUpdate: true,

                    recoveryStatus:
                        RECOVERY_STATES.REVIEW_REQUIRED,

                    consecutiveFailures:
                        nextFailures,

                    retryDelaySeconds: null,

                    lastErrorCode:
                        "RECOVERY_ATTEMPTS_EXHAUSTED"

                });

            }

            return Object.freeze({

                shouldUpdate: true,

                recoveryStatus:
                    RECOVERY_STATES.RETRY_REQUIRED,

                consecutiveFailures:
                    nextFailures,

                retryDelaySeconds:
                    calculateRecoveryRetryDelay(
                        nextFailures,
                        config
                    ),

                lastErrorCode:
                    normalizeRecoveryReason(reason)

            });

        }


        // ==========================================
        // FINANCIAL CONFLICT
        // ==========================================

        case RECOVERY_OUTCOMES.REVIEW_REQUIRED:

            return Object.freeze({

                shouldUpdate: true,

                recoveryStatus:
                    RECOVERY_STATES.REVIEW_REQUIRED,

                consecutiveFailures:
                    failures,

                retryDelaySeconds: null,

                lastErrorCode:
                    normalizeRecoveryReason(

                        reason,

                        "RECOVERY_REVIEW_REQUIRED"

                    )

            });


        // ==========================================
        // EXPLICITLY RESOLVED RECOVERY JOB
        // ==========================================

        case RECOVERY_OUTCOMES.CLOSED:

            return Object.freeze({

                shouldUpdate: true,

                recoveryStatus:
                    RECOVERY_STATES.CLOSED,

                consecutiveFailures: 0,

                retryDelaySeconds: null,

                lastErrorCode: null

            });


        // ==========================================
        // WORKER NO LONGER OWNS CLAIM
        // ==========================================

        case RECOVERY_OUTCOMES.CLAIM_LOST:

            return Object.freeze({

                shouldUpdate: false,

                recoveryStatus: null,

                consecutiveFailures:
                    failures,

                retryDelaySeconds: null,

                lastErrorCode: null

            });


        default:

            reject(

                "INVALID_RECOVERY_OUTCOME",

                "Unsupported payment recovery outcome.",

                500

            );

    }

}


// ==================================================
// 17. MODULE EXPORTS
// ==================================================


// ==================================================
// EXHAUSTED RECOVERY TRANSITION VALIDATION
// ==================================================
//
// The caller must hold the recovery job row lock,
// verify exhaustion and inspect financial evidence.
//
// This does not authorize normal recovery transitions.
// ==================================================

function assertExhaustedRecoveryTransition(

    currentState,

    nextState,

    completion

) {

    const eligibleStates = [

        "pending",

        "processing",

        "retry_required"

    ];

    const validCompletion =

        completion &&

        completion.outcome === "completed" &&

        completion.completed === true &&

        completion.requiresReview === false;

    const validReview =

        completion &&

        completion.completed === false &&

        (

            (

                completion.outcome === "not_completed" &&

                completion.requiresReview === false

            ) ||

            (

                completion.outcome === "review_required" &&

                completion.requiresReview === true

            )

        );

    if (

        !eligibleStates.includes(currentState) ||

        !(

            (

                nextState === "completed" &&

                validCompletion

            ) ||

            (

                nextState === "review_required" &&

                validReview

            )

        )

    ) {

        throw new PaymentError(

            "INVALID_EXHAUSTED_RECOVERY_TRANSITION",

            "Invalid exhausted recovery transition.",

            409

        );

    }

    return true;

}


module.exports = Object.freeze({

    RECOVERY_STATES,

    RECOVERY_OUTCOMES,

    RECOVERY_DEFAULTS,

    ALLOWED_TRANSITIONS,

    validateRecoveryAttemptId,

    validateRecoveryClaimToken,

    validateRecoveryClaim,

    isValidRecoveryState,

    isValidRecoveryOutcome,

    isTerminalRecoveryState,

    canTransitionRecoveryState,

    assertRecoveryTransition,
    assertExhaustedRecoveryTransition,

    normalizeRecoveryReason,

    validateRecoveryOptions,

    calculateRecoveryRetryDelay,

    validateFailureCount,

    buildRecoveryResult,

    buildRecoveryDecision

});


// ==================================================
// END OF PAYMENT RECOVERY STATE UTILITY
// ==================================================
