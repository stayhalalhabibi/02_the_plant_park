"use strict";

// ==================================================
// THE PLANT PARK
// PAYMENT RUNTIME CONFIGURATION REGRESSION
// ==================================================

const test = require("node:test");

const assert = require("node:assert/strict");

const {
    loadPaymentRuntimeConfig
} = require("../config/paymentRuntime");


// ==================================================
// 1. TEST CONFIGURATION
// ==================================================

const WORKER_FLAGS = Object.freeze({

    PAYMENT_WEBHOOK_WORKER_ENABLED:
        "webhookWorker",

    PAYMENT_RECOVERY_WORKER_ENABLED:
        "recoveryWorker",

    PAYMENT_RECONCILIATION_WORKER_ENABLED:
        "reconciliationWorker",

    RESERVATION_EXPIRY_WORKER_ENABLED:
        "reservationExpiryWorker",

    ADMIN_AUDIT_RECOVERY_WORKER_ENABLED:
        "adminAuditRecoveryWorker"

});


const DEPENDENT_FLAGS = Object.freeze([

    "PAYMENT_WEBHOOK_ENABLED",

    "ADMIN_PAYMENT_API_ENABLED",

    ...Object.keys(WORKER_FLAGS)

]);


const ALL_FLAGS = Object.freeze([

    "PAYMENT_V2_ENABLED",

    ...DEPENDENT_FLAGS

]);


// ==================================================
// 2. DEFAULT CONFIGURATION
// ==================================================

test("RT01: Payment V2 is disabled by default", () => {

    const config = loadPaymentRuntimeConfig({});

    assert.equal(
        config.paymentV2Enabled,
        false
    );

});


test("RT02: Optional payment endpoints are disabled", () => {

    const config = loadPaymentRuntimeConfig({});

    assert.equal(config.webhookEnabled, false);

    assert.equal(config.adminPaymentApiEnabled, false);

});


test("RT03: All five workers are disabled by default", () => {

    const config = loadPaymentRuntimeConfig({});

    for (const name of Object.values(WORKER_FLAGS)) {

        assert.equal(
            config[name].enabled,
            false
        );

    }

});


// ==================================================
// 3. FEATURE FLAG VALIDATION
// ==================================================

test("RT04: Payment V2 can be explicitly enabled", () => {

    const config = loadPaymentRuntimeConfig({

        PAYMENT_V2_ENABLED: "true"

    });

    assert.equal(
        config.paymentV2Enabled,
        true
    );

});


test("RT05: Explicit false disables Payment V2", () => {

    const config = loadPaymentRuntimeConfig({

        PAYMENT_V2_ENABLED: "false"

    });

    assert.equal(
        config.paymentV2Enabled,
        false
    );

});


test("RT06: Invalid boolean values are rejected", () => {

    const invalidValues = [

        "yes",

        "no",

        "1",

        "0",

        "TRUE",

        "False",

        "invalid"

    ];

    for (const flag of ALL_FLAGS) {

        for (const value of invalidValues) {

            assert.throws(() => {

                loadPaymentRuntimeConfig({

                    PAYMENT_V2_ENABLED: "true",

                    [flag]: value

                });

            }, `${flag} must reject ${value}`);

        }

    }

});


// ==================================================
// 4. PAYMENT V2 DEPENDENCY PROTECTION
// ==================================================

test("RT07: Dependent features require Payment V2", () => {

    for (const flag of DEPENDENT_FLAGS) {

        assert.throws(() => {

            loadPaymentRuntimeConfig({

                PAYMENT_V2_ENABLED: "false",

                [flag]: "true",

                RAZORPAY_KEY_SECRET:
                    "test-payment-secret-123456789",

                RAZORPAY_WEBHOOK_SECRET:
                    "test-webhook-secret-987654321"

            });

        }, `${flag} must require Payment V2`);

    }

});


test("RT08: Payment V2 alone does not enable workers", () => {

    const config = loadPaymentRuntimeConfig({

        PAYMENT_V2_ENABLED: "true"

    });

    for (const name of Object.values(WORKER_FLAGS)) {

        assert.equal(
            config[name].enabled,
            false
        );

    }

    assert.equal(config.webhookEnabled, false);

    assert.equal(config.adminPaymentApiEnabled, false);

});


// ==================================================
// 5. INDEPENDENT WORKER CONFIGURATION
// ==================================================

test("RT09: Each worker can be enabled independently", () => {

    for (const [flag, name] of Object.entries(WORKER_FLAGS)) {

        const config = loadPaymentRuntimeConfig({

            PAYMENT_V2_ENABLED: "true",

            [flag]: "true"

        });

        assert.equal(
            config[name].enabled,
            true
        );

        for (const otherName of Object.values(WORKER_FLAGS)) {

            if (otherName !== name) {

                assert.equal(
                    config[otherName].enabled,
                    false
                );

            }

        }

    }

});


test("RT10: All five workers can be configured together", () => {

    const env = {

        PAYMENT_V2_ENABLED: "true"

    };

    for (const flag of Object.keys(WORKER_FLAGS)) {

        env[flag] = "true";

    }

    const config = loadPaymentRuntimeConfig(env);

    for (const name of Object.values(WORKER_FLAGS)) {

        assert.equal(
            config[name].enabled,
            true
        );

    }

});


// ==================================================
// 6. ADMIN PAYMENT API CONFIGURATION
// ==================================================

test("RT11: Admin payment API is independently configurable", () => {

    const config = loadPaymentRuntimeConfig({

        PAYMENT_V2_ENABLED: "true",

        ADMIN_PAYMENT_API_ENABLED: "true"

    });

    assert.equal(
        config.adminPaymentApiEnabled,
        true
    );

    assert.equal(
        config.webhookEnabled,
        false
    );

    for (const name of Object.values(WORKER_FLAGS)) {

        assert.equal(
            config[name].enabled,
            false
        );

    }

});


// ==================================================
// 7. WEBHOOK SECRET SAFETY
// ==================================================

test("RT12: Enabled webhook rejects missing secrets", () => {

    assert.throws(() => {

        loadPaymentRuntimeConfig({

            PAYMENT_V2_ENABLED: "true",

            PAYMENT_WEBHOOK_ENABLED: "true"

        });

    });

});


test("RT13: Enabled webhook rejects identical secrets", () => {

    assert.throws(() => {

        loadPaymentRuntimeConfig({

            PAYMENT_V2_ENABLED: "true",

            PAYMENT_WEBHOOK_ENABLED: "true",

            RAZORPAY_KEY_SECRET:
                "identical-test-secret-123456789",

            RAZORPAY_WEBHOOK_SECRET:
                "identical-test-secret-123456789"

        });

    });

});


test("RT14: Enabled webhook accepts separate secrets", () => {

    const config = loadPaymentRuntimeConfig({

        PAYMENT_V2_ENABLED: "true",

        PAYMENT_WEBHOOK_ENABLED: "true",

        RAZORPAY_KEY_SECRET:
            "test-payment-secret-123456789",

        RAZORPAY_WEBHOOK_SECRET:
            "test-webhook-secret-987654321"

    });

    assert.equal(
        config.webhookEnabled,
        true
    );

});


// ==================================================
// 8. DEFAULT WORKER SETTINGS
// ==================================================

test("RT15: Webhook worker defaults are correct", () => {

    const { webhookWorker } =
        loadPaymentRuntimeConfig({});

    assert.equal(webhookWorker.intervalMs, 5000);

    assert.equal(webhookWorker.maxEventsPerCycle, 10);

    assert.equal(webhookWorker.leaseSeconds, 120);

    assert.equal(webhookWorker.maxAttempts, 10);

    assert.equal(webhookWorker.baseDelaySeconds, 30);

    assert.equal(webhookWorker.maxDelaySeconds, 3600);

});


test("RT16: Reconciliation worker defaults are correct", () => {

    const { reconciliationWorker } =
        loadPaymentRuntimeConfig({});

    assert.equal(
        reconciliationWorker.intervalMs,
        60000
    );

    assert.equal(
        reconciliationWorker.batchSize,
        10
    );

    assert.equal(
        reconciliationWorker.minimumAgeSeconds,
        120
    );

});


test("RT17: Reservation expiry defaults are correct", () => {

    const { reservationExpiryWorker } =
        loadPaymentRuntimeConfig({});

    assert.equal(
        reservationExpiryWorker.intervalMs,
        60000
    );

    assert.equal(
        reservationExpiryWorker.batchSize,
        50
    );

});


test("RT18: Payment recovery defaults are correct", () => {

    const { recoveryWorker } =
        loadPaymentRuntimeConfig({});

    assert.equal(
        recoveryWorker.maxJobsPerCycle,
        10
    );

    assert.equal(
        recoveryWorker.options.batchSize,
        1
    );

    assert.equal(
        recoveryWorker.options.workerIntervalMs,
        10000
    );

    assert.equal(
        recoveryWorker.options.leaseSeconds,
        120
    );

});


test("RT19: Admin audit recovery defaults are correct", () => {

    const { adminAuditRecoveryWorker } =
        loadPaymentRuntimeConfig({});

    assert.equal(
        adminAuditRecoveryWorker.options.batchSize,
        1
    );

    assert.equal(
        adminAuditRecoveryWorker.options.workerIntervalMs,
        10000
    );

    assert.equal(
        adminAuditRecoveryWorker.options.maxAttempts,
        10
    );

});


// ==================================================
// 9. CONFIGURATION IMMUTABILITY
// ==================================================

test("RT20: Runtime configuration is immutable", () => {

    const config = loadPaymentRuntimeConfig({});

    assert.equal(
        Object.isFrozen(config),
        true
    );

    assert.throws(() => {

        config.paymentV2Enabled = true;

    }, TypeError);

});


test("RT21: Worker configurations are immutable", () => {

    const config = loadPaymentRuntimeConfig({});

    for (const name of Object.values(WORKER_FLAGS)) {

        assert.equal(
            Object.isFrozen(config[name]),
            true
        );

        assert.throws(() => {

            config[name].enabled = true;

        }, TypeError);

    }

});


// ==================================================
// 10. CONFIGURATION ISOLATION
// ==================================================

test("RT22: Runtime loading does not mutate input environment", () => {

    const env = Object.freeze({

        PAYMENT_V2_ENABLED: "true",

        PAYMENT_RECOVERY_WORKER_ENABLED: "true"

    });

    const config = loadPaymentRuntimeConfig(env);

    assert.equal(
        config.recoveryWorker.enabled,
        true
    );

    assert.deepEqual(env, {

        PAYMENT_V2_ENABLED: "true",

        PAYMENT_RECOVERY_WORKER_ENABLED: "true"

    });

});


test("RT23: Independent runtime configurations remain isolated", () => {

    const enabled = loadPaymentRuntimeConfig({

        PAYMENT_V2_ENABLED: "true",

        PAYMENT_RECOVERY_WORKER_ENABLED: "true"

    });

    const disabled = loadPaymentRuntimeConfig({});

    assert.notStrictEqual(enabled, disabled);

    assert.equal(
        enabled.recoveryWorker.enabled,
        true
    );

    assert.equal(
        disabled.recoveryWorker.enabled,
        false
    );

});


// ==================================================
// END OF PAYMENT RUNTIME CONFIGURATION REGRESSION
// ==================================================