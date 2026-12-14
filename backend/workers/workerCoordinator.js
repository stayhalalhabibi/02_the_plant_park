"use strict";

// ==================================================
// THE PLANT PARK
// CENTRAL BACKGROUND WORKER COORDINATOR
// ==================================================

const {
    createPaymentWebhookWorker
} = require("./paymentWebhookWorker");

const {
    createRuntimePaymentRecoveryWorker
} = require("./paymentRecoveryWorker");

const {
    createPaymentReconciliationWorker
} = require("./paymentReconciliationWorker");

const {
    expireReservations
} = require("./reservationExpiryWorker");

const {
    createWorkerScheduler
} = require("./workerScheduler");

const {
    createAdminAuditRecoveryWorker
} = require("./adminAuditRecoveryWorker");

const {
    WORKER_LOCK_KEYS,
    withWorkerExecutionLock
} = require("../utils/workerExecutionLock");


// ==================================================
// 1. COORDINATOR CONSTANTS
// ==================================================

const COORDINATOR_STATES = Object.freeze({

    INITIALIZED: "initialized",

    STARTING: "starting",

    RUNNING: "running",

    STOPPING: "stopping",

    STOPPED: "stopped",

    FAILED: "failed"

});


const WORKER_NAMES = Object.freeze({

    WEBHOOK: "webhookWorker",

    RECOVERY: "recoveryWorker",

    RECONCILIATION: "reconciliationWorker",

    RESERVATION_EXPIRY: "reservationExpiryWorker",

    ADMIN_AUDIT_RECOVERY: "adminAuditRecoveryWorker"

});


// ==================================================
// 2. SAFE LOGGING
// ==================================================

function safeLog(logger, level, message) {

    try {

        logger?.[level]?.(message);

    } catch {

        // Logging failures must not interrupt
        // worker lifecycle management.

    }

}


// ==================================================
// 3. VALIDATE RUNTIME CONFIGURATION
// ==================================================

function validateRuntimeConfig(config) {

    if (
        !config ||
        typeof config !== "object" ||
        typeof config.paymentV2Enabled !== "boolean"
    ) {

        throw new TypeError(
            "Invalid payment runtime configuration."
        );

    }


    for (const name of Object.values(WORKER_NAMES)) {

        if (
            !config[name] ||
            typeof config[name].enabled !== "boolean"
        ) {

            throw new TypeError(
                `Invalid worker configuration: ${name}`
            );

        }


        if (
            config[name].enabled &&
            !config.paymentV2Enabled
        ) {

            throw new Error(
                "Background payment workers require Payment V2."
            );

        }

    }

}


// ==================================================
// 4. VALIDATE WORKER INTERFACE
// ==================================================

function validateWorkerInterface(name, worker) {

    if (!worker || typeof worker !== "object") {

        throw new TypeError(
            `Invalid worker instance: ${name}`
        );

    }


    for (const method of [

        "start",

        "stop",

        "runOnce",

        "getStatus"

    ]) {

        if (typeof worker[method] !== "function") {

            throw new TypeError(
                `Worker ${name} is missing ${method}().`
            );

        }

    }


    return worker;

}


// ==================================================
// 5. RESERVATION EXPIRY RUNTIME ADAPTER
// ==================================================

function createReservationExpiryRuntimeWorker({

    pool,

    intervalMs = 60000,

    batchSize = 50,

    logger = console

} = {}) {

    if (
        !pool ||
        typeof pool.query !== "function" ||
        typeof pool.connect !== "function"
    ) {

        throw new TypeError(
            "Invalid reservation expiry database pool."
        );

    }


    if (
        !Number.isSafeInteger(batchSize) ||
        batchSize < 1 ||
        batchSize > 100
    ) {

        throw new RangeError(
            "Invalid reservation expiry batch size."
        );

    }


    async function executeCycle({ isStopping }) {

        if (isStopping()) {

            return Object.freeze({

                skipped: true,

                reason: "WORKER_STOPPING"

            });

        }


        const execution =
            await withWorkerExecutionLock(

                pool,

                WORKER_LOCK_KEYS.RESERVATION_EXPIRY,

                async (assertLockConnection) => {

                    if (isStopping()) {

                        return Object.freeze({

                            skipped: true,

                            reason: "WORKER_STOPPING"

                        });

                    }


                    assertLockConnection();


                    const summary =
                        await expireReservations(

                            pool,

                            batchSize

                        );


                    assertLockConnection();


                    // Expose aggregate counts only.
                    // Do not expose customer or order IDs.

                    return Object.freeze({

                        skipped: false,

                        scanned: summary.scanned,

                        expired: summary.expired,

                        replayed: summary.replayed,

                        skippedOrders: summary.skipped,

                        failed: summary.failed

                    });

                }

            );


        if (!execution.acquired) {

            return Object.freeze({

                skipped: true,

                reason: execution.reason

            });

        }


        return execution.result;

    }


    const scheduler = createWorkerScheduler({

        name: "reservation-expiry",

        operation: executeCycle,

        intervalMs,

        logger

    });


    return Object.freeze({

        start: scheduler.start,

        stop: scheduler.stop,

        runOnce: scheduler.runOnce,

        getStatus() {

            return Object.freeze({

                ...scheduler.getStatus(),

                batchSize

            });

        }

    });

}


// ==================================================
// 6. CREATE CENTRAL WORKER COORDINATOR
// ==================================================

function createWorkerCoordinator({

    config,

    pool,

    providerClient,

    paymentService,

    logger = console

} = {}) {

    validateRuntimeConfig(config);

    const enabledNames = Object.values(WORKER_NAMES)
        .filter(name => config[name].enabled);

    if (enabledNames.length > 0) {

        if (
            !pool ||
            typeof pool.query !== "function" ||
            typeof pool.connect !== "function"
        ) {
            throw new TypeError(
                "Enabled workers require a valid database pool."
            );
        }

    }

    if (
        config.webhookWorker.enabled ||
        config.recoveryWorker.enabled
    ) {

        if (
            !providerClient ||
            typeof providerClient.payments?.fetch !== "function"
        ) {
            throw new TypeError(
                "Enabled payment workers require a provider client."
            );
        }

    }

    if (
        config.reconciliationWorker.enabled &&
        (
            !paymentService ||
            typeof paymentService.reconcileAttempt !== "function"
        )
    ) {
        throw new TypeError(
            "Reconciliation worker requires a payment service."
        );
    }


    // ==============================================
    // A. INTERNAL LIFECYCLE STATE
    // ==============================================

    let state = COORDINATOR_STATES.INITIALIZED;

    let startPromise = null;

    let stopPromise = null;

    let stopRequested = false;

    let startedAt = null;

    let stoppedAt = null;

    let lastErrorCode = null;


    const workers = new Map();

    const activeWorkers = new Set();


    // ==============================================
    // B. REGISTER ENABLED WORKERS
    // ==============================================

    function registerWorker(name, factory) {

        if (!config[name].enabled) {

            return;

        }


        const worker = validateWorkerInterface(

            name,

            factory()

        );


        workers.set(name, worker);

    }


    // ==============================================
    // C. INITIALIZE WEBHOOK WORKER
    // ==============================================

    registerWorker(

        WORKER_NAMES.WEBHOOK,

        () => createPaymentWebhookWorker({

            pool,

            providerClient,

            intervalMs:
                config.webhookWorker.intervalMs,

            maxEventsPerCycle:
                config.webhookWorker.maxEventsPerCycle,

            leaseSeconds:
                config.webhookWorker.leaseSeconds,

            maxAttempts:
                config.webhookWorker.maxAttempts,

            baseDelaySeconds:
                config.webhookWorker.baseDelaySeconds,

            maxDelaySeconds:
                config.webhookWorker.maxDelaySeconds,

            logger

        })

    );


    // ==============================================
    // D. INITIALIZE PAYMENT RECOVERY WORKER
    // ==============================================

    registerWorker(

        WORKER_NAMES.RECOVERY,

        () => createRuntimePaymentRecoveryWorker({

            pool,

            providerClient,

            options:
                config.recoveryWorker.options,

            maxJobsPerCycle:
                config.recoveryWorker.maxJobsPerCycle,

            logger

        })

    );


    // ==============================================
    // E. INITIALIZE RECONCILIATION WORKER
    // ==============================================

    registerWorker(

        WORKER_NAMES.RECONCILIATION,

        () => createPaymentReconciliationWorker({

            pool,

            paymentService,

            intervalMs:
                config.reconciliationWorker.intervalMs,

            batchSize:
                config.reconciliationWorker.batchSize,

            minimumAgeSeconds:
                config.reconciliationWorker.minimumAgeSeconds,

            logger

        })

    );


    // ==============================================
    // F. INITIALIZE RESERVATION EXPIRY WORKER
    // ==============================================

    registerWorker(

        WORKER_NAMES.RESERVATION_EXPIRY,

        () => createReservationExpiryRuntimeWorker({

            pool,

            intervalMs:
                config.reservationExpiryWorker.intervalMs,

            batchSize:
                config.reservationExpiryWorker.batchSize,

            logger

        })

    );


    // ==============================================
    // G. STOP ACTIVE WORKERS INDEPENDENTLY
    // ==============================================

    // ==============================================
    // INITIALIZE ADMINISTRATIVE AUDIT RECOVERY WORKER
    // ==============================================

    registerWorker(

        WORKER_NAMES.ADMIN_AUDIT_RECOVERY,

        () => createAdminAuditRecoveryWorker({

            pool,

            options:
                config.adminAuditRecoveryWorker.options,

            logger

        })

    );


    // ==============================================
    // DRAIN ACTIVE WORKERS
    // ==============================================

    async function drainActiveWorkers() {

        const names = [...activeWorkers].reverse();


        const results = await Promise.allSettled(

            names.map(async (name) => {

                const worker = workers.get(name);

                await worker.stop();

                activeWorkers.delete(name);

                safeLog(

                    logger,

                    "info",

                    `[${name}] Worker stopped.`

                );

            })

        );


        const failedWorkers = [];


        results.forEach((result, index) => {

            if (result.status === "rejected") {

                failedWorkers.push(names[index]);

                safeLog(

                    logger,

                    "error",

                    `[${names[index]}] Worker shutdown failed.`

                );

            }

        });


        return Object.freeze({

            stopped:
                failedWorkers.length === 0,

            failedWorkers:
                Object.freeze(failedWorkers)

        });

    }


    // ==============================================
    // H. START ENABLED WORKERS
    // ==============================================

    function start() {

        if (stopPromise !== null) {

            return Promise.reject(

                new Error(
                    "Worker coordinator is stopping."
                )

            );

        }


        if (startPromise !== null) {

            return startPromise;

        }


        if (state === COORDINATOR_STATES.RUNNING) {

            return Promise.resolve(false);

        }


        if (state === COORDINATOR_STATES.FAILED) {

            return Promise.reject(

                new Error(
                    "Failed coordinator must be stopped before restart."
                )

            );

        }


        stopRequested = false;

        state = COORDINATOR_STATES.STARTING;

        lastErrorCode = null;


        startPromise = Promise.resolve()

            .then(async () => {

                try {

                    for (const [name, worker] of workers) {

                        if (stopRequested) {

                            break;

                        }


                        // Register before starting so
                        // partially started workers
                        // are included in cleanup.

                        activeWorkers.add(name);


                        const started = await worker.start();


                        if (started !== true) {

                            throw new Error(
                                `Worker startup failed: ${name}`
                            );

                        }


                        safeLog(

                            logger,

                            "info",

                            `[${name}] Worker started.`

                        );

                    }


                    if (stopRequested) {

                        return false;

                    }


                    state = COORDINATOR_STATES.RUNNING;

                    startedAt = new Date().toISOString();

                    stoppedAt = null;


                    safeLog(

                        logger,

                        "info",

                        "Worker coordinator started."

                    );


                    return true;

                } catch {

                    lastErrorCode =
                        "WORKER_STARTUP_FAILED";


                    const cleanup =
                        await drainActiveWorkers();


                    if (!cleanup.stopped) {

                        lastErrorCode =
                            "WORKER_STARTUP_CLEANUP_FAILED";

                    }


                    state = COORDINATOR_STATES.FAILED;


                    throw new Error(lastErrorCode);

                }

            })

            .finally(() => {

                startPromise = null;

            });


        return startPromise;

    }


    // ==============================================
    // I. STOP ALL WORKERS
    // ==============================================

    function stop() {

        if (stopPromise !== null) {

            return stopPromise;

        }


        stopRequested = true;

        state = COORDINATOR_STATES.STOPPING;


        stopPromise = Promise.resolve()

            .then(async () => {

                // Wait for any startup operation
                // to finish before draining.

                if (startPromise !== null) {

                    try {

                        await startPromise;

                    } catch {

                        // Startup cleanup is followed
                        // by another shutdown attempt.

                    }

                }


                const result =
                    await drainActiveWorkers();


                if (!result.stopped) {

                    state = COORDINATOR_STATES.FAILED;

                    lastErrorCode =
                        "WORKER_SHUTDOWN_FAILED";


                    throw new Error(lastErrorCode);

                }


                state = COORDINATOR_STATES.STOPPED;

                stoppedAt = new Date().toISOString();


                safeLog(

                    logger,

                    "info",

                    "Worker coordinator stopped."

                );


                return result;

            })

            .finally(() => {

                stopPromise = null;

            });


        return stopPromise;

    }


    // ==============================================
    // J. GET SANITIZED WORKER STATUS
    // ==============================================

    function getStatus() {

        const statuses = {};


        for (const name of Object.values(WORKER_NAMES)) {

            const worker = workers.get(name);


            if (!worker) {

                statuses[name] = Object.freeze({

                    enabled: false,

                    initialized: false,

                    active: false

                });

                continue;

            }


            try {

                const status = worker.getStatus();


                statuses[name] = Object.freeze({

                    enabled: true,

                    initialized: true,

                    active: activeWorkers.has(name),

                    stopping: status.stopping === true,

                    processing:

                        typeof status.processing === "boolean"

                            ? status.processing

                            : status.running === true,

                    intervalMs:
                        status.intervalMs ?? null,

                    completedCycles:
                        status.completedCycles ?? null,

                    failedCycles:
                        status.failedCycles ?? null,

                    lastStartedAt:

                        status.lastStartedAt ??

                        status.lastCycleStartedAt ??

                        null,

                    lastCompletedAt:

                        status.lastCompletedAt ??

                        status.lastCycleFinishedAt ??

                        null

                });

            } catch {

                statuses[name] = Object.freeze({

                    enabled: true,

                    initialized: true,

                    active: activeWorkers.has(name),

                    statusUnavailable: true

                });

            }

        }


        return Object.freeze({

            state,

            startedAt,

            stoppedAt,

            lastErrorCode,

            enabledWorkers: workers.size,

            activeWorkers: activeWorkers.size,

            workers: Object.freeze(statuses)

        });

    }


    // ==============================================
    // K. PUBLIC COORDINATOR INTERFACE
    // ==============================================

    return Object.freeze({

        start,

        stop,

        getStatus

    });

}


// ==================================================
// 7. PUBLIC EXPORTS
// ==================================================

module.exports = Object.freeze({

    COORDINATOR_STATES,

    WORKER_NAMES,

    validateRuntimeConfig,

    validateWorkerInterface,

    createReservationExpiryRuntimeWorker,

    createWorkerCoordinator

});


// ==================================================
// END OF CENTRAL WORKER COORDINATOR
// ==================================================