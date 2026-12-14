
"use strict";

// ==================================================
// THE PLANT PARK
// PAYMENT RUNTIME CONFIGURATION
// ==================================================

const {
    validateSeparateSecrets
} = require("../utils/paymentSignature");

const {
    validateRecoveryOptions
} = require("../utils/paymentRecoveryState");

const {
    validateRecoveryOptions: validateAuditRecoveryOptions
} = require("../utils/adminAuditRecoveryState");


// ==================================================
// 1. BOOLEAN CONFIGURATION
// ==================================================

function readBoolean(env, key, defaultValue = false) {

    const value = env[key];

    if (value === undefined) {
        return defaultValue;
    }

    if (value === "true") {
        return true;
    }

    if (value === "false") {
        return false;
    }

    throw new Error(
        `${key} must be true or false.`
    );
}


// ==================================================
// 2. INTEGER CONFIGURATION
// ==================================================

function readInteger(
    env,
    key,
    defaultValue,
    minimum,
    maximum
) {

    const raw = env[key];

    if (raw === undefined) {
        return defaultValue;
    }

    if (
        typeof raw !== "string" ||
        !/^\d+$/.test(raw)
    ) {
        throw new Error(
            `${key} must be an integer.`
        );
    }

    const value = Number(raw);

    if (
        !Number.isSafeInteger(value) ||
        value < minimum ||
        value > maximum
    ) {
        throw new Error(
            `${key} must be between ${minimum} and ${maximum}.`
        );
    }

    return value;
}


// ==================================================
// 3. WEBHOOK WORKER CONFIGURATION
// ==================================================

function loadWebhookWorkerConfig(env) {

    const config = {

        enabled: readBoolean(
            env,
            "PAYMENT_WEBHOOK_WORKER_ENABLED"
        ),

        intervalMs: readInteger(
            env,
            "PAYMENT_WEBHOOK_WORKER_INTERVAL_MS",
            5000,
            1000,
            3600000
        ),

        maxEventsPerCycle: readInteger(
            env,
            "PAYMENT_WEBHOOK_MAX_EVENTS_PER_CYCLE",
            10,
            1,
            50
        ),

        leaseSeconds: readInteger(
            env,
            "PAYMENT_WEBHOOK_LEASE_SECONDS",
            120,
            30,
            900
        ),

        maxAttempts: readInteger(
            env,
            "PAYMENT_WEBHOOK_MAX_ATTEMPTS",
            10,
            1,
            100
        ),

        baseDelaySeconds: readInteger(
            env,
            "PAYMENT_WEBHOOK_BASE_RETRY_SECONDS",
            30,
            5,
            3600
        ),

        maxDelaySeconds: readInteger(
            env,
            "PAYMENT_WEBHOOK_MAX_RETRY_SECONDS",
            3600,
            5,
            86400
        )

    };

    if (
        config.baseDelaySeconds >
        config.maxDelaySeconds
    ) {
        throw new Error(
            "Webhook base retry delay exceeds maximum retry delay."
        );
    }

    return Object.freeze(config);
}


// ==================================================
// 4. PAYMENT RECOVERY WORKER CONFIGURATION
// ==================================================

function loadRecoveryWorkerConfig(env) {

    const enabled = readBoolean(
        env,
        "PAYMENT_RECOVERY_WORKER_ENABLED"
    );

    const maxJobsPerCycle = readInteger(
        env,
        "PAYMENT_RECOVERY_MAX_JOBS_PER_CYCLE",
        10,
        1,
        50
    );

    const options = validateRecoveryOptions({

        batchSize: 1,

        workerIntervalMs: readInteger(
            env,
            "PAYMENT_RECOVERY_WORKER_INTERVAL_MS",
            10000,
            1000,
            3600000
        ),

        leaseSeconds: readInteger(
            env,
            "PAYMENT_RECOVERY_LEASE_SECONDS",
            120,
            30,
            900
        ),

        maxConsecutiveFailures: readInteger(
            env,
            "PAYMENT_RECOVERY_MAX_FAILURES",
            10,
            1,
            100
        ),

        baseRetrySeconds: readInteger(
            env,
            "PAYMENT_RECOVERY_BASE_RETRY_SECONDS",
            30,
            5,
            3600
        ),

        maxRetrySeconds: readInteger(
            env,
            "PAYMENT_RECOVERY_MAX_RETRY_SECONDS",
            3600,
            5,
            86400
        ),

        pendingPollSeconds: readInteger(
            env,
            "PAYMENT_RECOVERY_PENDING_POLL_SECONDS",
            300,
            30,
            86400
        ),

        minimumAttemptAgeSeconds: readInteger(
            env,
            "PAYMENT_RECOVERY_MIN_AGE_SECONDS",
            120,
            120,
            86400
        )

    });

    return Object.freeze({

        enabled,

        maxJobsPerCycle,

        options

    });
}


// ==================================================
// 5. PAYMENT RECONCILIATION CONFIGURATION
// ==================================================

function loadReconciliationWorkerConfig(env) {

    return Object.freeze({

        enabled: readBoolean(
            env,
            "PAYMENT_RECONCILIATION_WORKER_ENABLED"
        ),

        intervalMs: readInteger(
            env,
            "PAYMENT_RECONCILIATION_INTERVAL_MS",
            60000,
            1000,
            3600000
        ),

        batchSize: readInteger(
            env,
            "PAYMENT_RECONCILIATION_BATCH_SIZE",
            10,
            1,
            50
        ),

        minimumAgeSeconds: readInteger(
            env,
            "PAYMENT_RECONCILIATION_MIN_AGE_SECONDS",
            120,
            120,
            86400
        )

    });
}


// ==================================================
// 6. RESERVATION EXPIRY CONFIGURATION
// ==================================================

function loadReservationExpiryWorkerConfig(env) {

    return Object.freeze({

        enabled: readBoolean(
            env,
            "RESERVATION_EXPIRY_WORKER_ENABLED"
        ),

        intervalMs: readInteger(
            env,
            "RESERVATION_EXPIRY_INTERVAL_MS",
            60000,
            1000,
            3600000
        ),

        batchSize: readInteger(
            env,
            "RESERVATION_EXPIRY_BATCH_SIZE",
            50,
            1,
            100
        )

    });
}


// ==================================================
// 7. ADMINISTRATIVE AUDIT RECOVERY CONFIGURATION
// ==================================================

function loadAdminAuditRecoveryWorkerConfig(env) {

    const enabled = readBoolean(

        env,

        "ADMIN_AUDIT_RECOVERY_WORKER_ENABLED"

    );

    const options = validateAuditRecoveryOptions({

        // Runtime claims must be processed individually.

        batchSize: 1,

        workerIntervalMs: readInteger(

            env,

            "ADMIN_AUDIT_RECOVERY_WORKER_INTERVAL_MS",

            10000,

            1000,

            3600000

        ),

        leaseSeconds: readInteger(

            env,

            "ADMIN_AUDIT_RECOVERY_LEASE_SECONDS",

            120,

            30,

            900

        ),

        maxAttempts: readInteger(

            env,

            "ADMIN_AUDIT_RECOVERY_MAX_ATTEMPTS",

            10,

            1,

            100

        ),

        baseRetrySeconds: readInteger(

            env,

            "ADMIN_AUDIT_RECOVERY_BASE_RETRY_SECONDS",

            30,

            1,

            3600

        ),

        maxRetrySeconds: readInteger(

            env,

            "ADMIN_AUDIT_RECOVERY_MAX_RETRY_SECONDS",

            3600,

            1,

            86400

        ),

        interruptionBatchSize: readInteger(

            env,

            "ADMIN_AUDIT_RECOVERY_INTERRUPTION_BATCH_SIZE",

            20,

            1,

            100

        ),

        requestAgeSeconds: readInteger(

            env,

            "ADMIN_AUDIT_RECOVERY_REQUEST_AGE_SECONDS",

            300,

            60,

            86400

        )

    });

    return Object.freeze({

        enabled,

        options

    });
}


// ==================================================
// 8. BUILD COMPLETE RUNTIME CONFIGURATION
// ==================================================

function loadPaymentRuntimeConfig(
    env = process.env
) {

    if (
        !env ||
        typeof env !== "object" ||
        Array.isArray(env)
    ) {
        throw new TypeError(
            "Invalid runtime environment."
        );
    }


    // ==============================================
    // A. PAYMENT FEATURE FLAGS
    // ==============================================

    const paymentV2Enabled = readBoolean(

        env,

        "PAYMENT_V2_ENABLED"

    );

    const webhookEnabled = readBoolean(

        env,

        "PAYMENT_WEBHOOK_ENABLED"

    );

    const adminPaymentApiEnabled = readBoolean(

        env,

        "ADMIN_PAYMENT_API_ENABLED"

    );


    // ==============================================
    // B. LOAD ALL WORKER CONFIGURATIONS
    // ==============================================

    const webhookWorker =

        loadWebhookWorkerConfig(env);

    const recoveryWorker =

        loadRecoveryWorkerConfig(env);

    const reconciliationWorker =

        loadReconciliationWorkerConfig(env);

    const reservationExpiryWorker =

        loadReservationExpiryWorkerConfig(env);

    const adminAuditRecoveryWorker =

        loadAdminAuditRecoveryWorkerConfig(env);


    // ==============================================
    // C. VALIDATE PAYMENT V2 DEPENDENCIES
    // ==============================================

    if (

        !paymentV2Enabled &&

        (

            webhookEnabled ||

            adminPaymentApiEnabled ||

            webhookWorker.enabled ||

            recoveryWorker.enabled ||

            reconciliationWorker.enabled ||

            reservationExpiryWorker.enabled ||

            adminAuditRecoveryWorker.enabled

        )

    ) {

        throw new Error(

            "Payment runtime components require PAYMENT_V2_ENABLED=true."

        );
    }


    // ==============================================
    // D. VALIDATE WEBHOOK SECRETS
    // ==============================================

    if (webhookEnabled) {

        validateSeparateSecrets(

            env.RAZORPAY_KEY_SECRET,

            env.RAZORPAY_WEBHOOK_SECRET

        );
    }


    // ==============================================
    // E. RETURN IMMUTABLE RUNTIME CONFIGURATION
    // ==============================================

    return Object.freeze({

        paymentV2Enabled,

        webhookEnabled,

        adminPaymentApiEnabled,

        webhookWorker,

        recoveryWorker,

        reconciliationWorker,

        reservationExpiryWorker,

        adminAuditRecoveryWorker

    });
}


// ==================================================
// 9. PUBLIC EXPORTS
// ==================================================

module.exports = {

    loadPaymentRuntimeConfig

};


// ==================================================
// END OF PAYMENT RUNTIME CONFIGURATION
// ==================================================
