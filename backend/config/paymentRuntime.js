
"use strict";

// ==================================================
// THE PLANT PARK
// PAYMENT RUNTIME CONFIGURATION
// ==================================================

const {
    validateSeparateSecrets
} = require("../utils/paymentSignature");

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
// 3. BUILD RUNTIME CONFIGURATION
// ==================================================

function loadPaymentRuntimeConfig(
    env = process.env
) {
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

    const reconciliationWorker = Object.freeze({

        enabled: readBoolean(
            env,
            "PAYMENT_RECONCILIATION_WORKER_ENABLED"
        ),

        intervalMs: readInteger(
            env,
            "PAYMENT_RECONCILIATION_INTERVAL_MS",
            60_000,
            1_000,
            3_600_000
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
            86_400
        )

    });

    const reservationExpiryWorker = Object.freeze({

        enabled: readBoolean(
            env,
            "RESERVATION_EXPIRY_WORKER_ENABLED"
        ),

        intervalMs: readInteger(
            env,
            "RESERVATION_EXPIRY_INTERVAL_MS",
            60_000,
            1_000,
            3_600_000
        ),

        batchSize: readInteger(
            env,
            "RESERVATION_EXPIRY_BATCH_SIZE",
            50,
            1,
            100
        )

    });

    // ==============================================
    // 4. VALIDATE FEATURE DEPENDENCIES
    // ==============================================

    if (
        !paymentV2Enabled &&
        (
            webhookEnabled ||
            reconciliationWorker.enabled ||
            reservationExpiryWorker.enabled ||
            adminPaymentApiEnabled
        )
    ) {
        throw new Error(
            "Payment runtime components require PAYMENT_V2_ENABLED=true."
        );
    }

    // ==============================================
    // 5. VALIDATE WEBHOOK SECRETS
    // ==============================================

    if (webhookEnabled) {
        validateSeparateSecrets(
            env.RAZORPAY_KEY_SECRET,
            env.RAZORPAY_WEBHOOK_SECRET
        );
    }

    // ==============================================
    // 6. RETURN IMMUTABLE CONFIGURATION
    // ==============================================

    return Object.freeze({

        paymentV2Enabled,

        webhookEnabled,

        adminPaymentApiEnabled,

        reconciliationWorker,

        reservationExpiryWorker

    });
}

// ==================================================
// 7. PUBLIC EXPORTS
// ==================================================

module.exports = {
    loadPaymentRuntimeConfig
};
