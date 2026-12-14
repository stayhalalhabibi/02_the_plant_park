
"use strict";

// ==================================================
// THE PLANT PARK
// ADMINISTRATIVE AUDIT RECOVERY WORKER
// ==================================================

const {
    validateRecoveryOptions
} = require("../utils/adminAuditRecoveryState");

const {
    createAdminAuditRecoveryService
} = require("../services/adminAuditRecoveryService");

const {
    createWorkerScheduler
} = require("./workerScheduler");


// ==================================================
// 1. WORKER CONSTANTS
// ==================================================

const WORKER_NAME = "admin-audit-recovery";

const SUMMARY_FIELDS = Object.freeze([

    "selected",

    "processed",

    "recorded",

    "alreadyRecorded",

    "retryRequired",

    "reviewRequired",

    "claimLost",

    "abandonedRequests",

    "interruptedExecutions",

    "errors",

    "deferred",

    "inspectionRequired",

    "skipped",

    "interruptedSelected",

    "interruptedProcessed"

]);


// ==================================================
// 2. VALIDATE DATABASE DEPENDENCY
// ==================================================

function validatePool(pool) {

    if (

        !pool ||

        typeof pool.query !== "function" ||

        typeof pool.connect !== "function"

    ) {

        throw new TypeError(

            "Invalid administrative audit recovery database pool."

        );
    }

    return pool;
}


// ==================================================
// 3. VALIDATE RECOVERY SERVICE
// ==================================================

function validateRecoveryService(service) {

    if (

        !service ||

        typeof service !== "object"

    ) {

        throw new TypeError(

            "Invalid administrative audit recovery service."

        );
    }

    for (const method of [

        "runOnce",

        "drain",

        "getStatus",

        "getConfiguration"

    ]) {

        if (typeof service[method] !== "function") {

            throw new TypeError(

                `Audit recovery service is missing ${method}().`

            );
        }
    }

    return service;
}


// ==================================================
// 4. CREATE SAFE CYCLE SUMMARY
// ==================================================

function createWorkerSummary() {

    const summary = {};

    for (const field of SUMMARY_FIELDS) {

        summary[field] = 0;
    }

    return summary;
}


// ==================================================
// 5. VALIDATE AND SANITIZE RECOVERY SUMMARY
// ==================================================

function sanitizeRecoverySummary(result) {

    if (

        !result ||

        typeof result !== "object" ||

        Array.isArray(result)

    ) {

        throw new TypeError(

            "Invalid administrative audit recovery summary."

        );
    }

    const summary = createWorkerSummary();

    for (const field of SUMMARY_FIELDS) {

        const value = result[field];

        if (

            !Number.isSafeInteger(value) ||

            value < 0

        ) {

            throw new TypeError(

                `Invalid audit recovery summary field: ${field}`

            );
        }

        summary[field] = value;
    }

    // The runtime worker must acquire
    // at most one audit delivery claim.

    if (summary.selected > 1) {

        throw new Error(

            "ADMIN_AUDIT_WORKER_INVALID_CLAIM_BATCH"

        );
    }

    return Object.freeze(summary);
}


// ==================================================
// 6. CREATE ADMINISTRATIVE AUDIT RECOVERY WORKER
// ==================================================

function createAdminAuditRecoveryWorker({

    pool,

    options = {},

    logger = console

} = {}) {

    validatePool(pool);


    // ==============================================
    // A. VALIDATE RECOVERY CONFIGURATION
    // ==============================================

    const validatedOptions =

        validateRecoveryOptions(options);


    // Single-operation claims prevent a batch
    // of acquired operations from waiting
    // unnecessarily for sequential processing.

    const config = validateRecoveryOptions({

        ...validatedOptions,

        batchSize: 1

    });


    // ==============================================
    // B. CREATE DURABLE RECOVERY SERVICE
    // ==============================================

    const recoveryService =

        validateRecoveryService(

            createAdminAuditRecoveryService({

                pool,

                options: config,

                logger

            })

        );


    // ==============================================
    // C. INTERNAL WORKER STATE
    // ==============================================

    let lastRecoverySummary = null;

    let stopPromise = null;

    let stopping = false;


    // ==============================================
    // D. EXECUTE ONE RECOVERY CYCLE
    // ==============================================

    async function executeCycle({

        isStopping

    }) {

        if (isStopping() || stopping) {

            return Object.freeze({

                skipped: true,

                reason: "WORKER_STOPPING"

            });
        }


        // The service is responsible for:
        //
        // 1. Interrupted operation recovery.
        // 2. Durable audit claim acquisition.
        // 3. Terminal audit delivery.
        // 4. Retry and manual review decisions.
        //
        // No financial reconciliation is repeated
        // by this worker.

        const result =

            await recoveryService.runOnce({

                isStopping: () =>

                    stopping || isStopping()

            });


        const summary =

            sanitizeRecoverySummary(result);


        lastRecoverySummary = summary;


        // Return aggregate counts only.
        //
        // The service does not expose raw provider
        // payloads, claim tokens or administrator
        // metadata in its cycle summary.

        return summary;
    }


    // ==============================================
    // E. REUSE CENTRAL WORKER SCHEDULER
    // ==============================================

    const scheduler = createWorkerScheduler({

        name: WORKER_NAME,

        operation: executeCycle,

        intervalMs:

            config.workerIntervalMs,

        logger

    });


    // ==============================================
    // F. START WORKER
    // ==============================================

    function start() {

        if (stopping) {

            throw new Error(

                "ADMIN_AUDIT_WORKER_STOPPING"

            );
        }

        return scheduler.start();
    }


    // ==============================================
    // G. MANUAL RECOVERY CYCLE
    // ==============================================

    function runOnce() {

        if (stopping) {

            return Promise.resolve(

                Object.freeze({

                    skipped: true,

                    reason: "WORKER_STOPPING"

                })

            );
        }

        return scheduler.runOnce();
    }


    // ==============================================
    // H. GRACEFUL SHUTDOWN
    // ==============================================

    function stop() {

        if (stopPromise !== null) {

            return stopPromise;
        }

        stopping = true;


        stopPromise = Promise.resolve()

            .then(async () => {

                // Stop scheduling new work first.
                //
                // Always attempt to drain the service,
                // even if scheduler shutdown rejects.

                try {

                    await scheduler.stop();

                } finally {

                    await recoveryService.drain();

                }

            })

            .finally(() => {

                stopping = false;

                stopPromise = null;

            });


        return stopPromise;
    }


    // ==============================================
    // I. SAFE WORKER STATUS
    // ==============================================

    function getStatus() {

        const schedulerStatus =

            scheduler.getStatus();

        const recoveryStatus =

            recoveryService.getStatus();


        return Object.freeze({

            name: WORKER_NAME,

            started:

                schedulerStatus.started,

            stopping:

                stopping ||

                schedulerStatus.stopping,

            running:

                schedulerStatus.running,

            processing:

                recoveryStatus.running === true,

            intervalMs:

                config.workerIntervalMs,

            batchSize:

                config.batchSize,

            leaseSeconds:

                config.leaseSeconds,

            maxAttempts:

                config.maxAttempts,

            completedCycles:

                schedulerStatus.completedCycles,

            failedCycles:

                schedulerStatus.failedCycles,

            skippedCycles:

                schedulerStatus.skippedCycles,

            lastStartedAt:

                schedulerStatus.lastStartedAt,

            lastCompletedAt:

                schedulerStatus.lastCompletedAt,

            lastFailedAt:

                schedulerStatus.lastFailedAt,

            lastSummary:

                lastRecoverySummary

        });
    }


    // ==============================================
    // J. PUBLIC WORKER INTERFACE
    // ==============================================

    return Object.freeze({

        start,

        stop,

        runOnce,

        getStatus,

        getConfiguration: () => config,

        isRunning: () =>

            scheduler.isRunning() ||

            recoveryService.getStatus().running

    });
}


// ==================================================
// 7. PUBLIC EXPORTS
// ==================================================

module.exports = Object.freeze({

    WORKER_NAME,

    SUMMARY_FIELDS,

    validatePool,

    validateRecoveryService,

    createWorkerSummary,

    sanitizeRecoverySummary,

    createAdminAuditRecoveryWorker

});


// ==================================================
// END OF ADMINISTRATIVE AUDIT RECOVERY WORKER
// ==================================================
