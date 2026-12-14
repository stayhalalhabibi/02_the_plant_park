"use strict";

// ==================================================
// THE PLANT PARK
// Durable Payment Recovery Worker
// ==================================================

const {
    PaymentError
} = require("../utils/paymentValidation");

const {
    RECOVERY_OUTCOMES,
    validateRecoveryClaim,
    validateRecoveryOptions,
    buildRecoveryResult
} = require("../utils/paymentRecoveryState");

const {
    createPaymentRecoveryQueue
} = require("../utils/paymentRecoveryQueue");

const {
    createRuntimePaymentRecoveryService
} = require("../services/paymentRecoveryService");


// ==================================================
// 1. WORKER DEFAULTS
// ==================================================

const WORKER_DEFAULTS = Object.freeze({

    MAX_JOBS_PER_CYCLE: 10,

    MIN_JOBS_PER_CYCLE: 1,

    MAX_ALLOWED_JOBS_PER_CYCLE: 50

});


// ==================================================
// 2. VALIDATE WORKER DEPENDENCIES
// ==================================================

function validateWorkerDependencies({

    queue,
    recoveryService,
    logger

}) {

    const requiredQueueMethods = [

        "registerRecoveryJobs",
        "quarantineExhaustedJobs",
        "claimJobs",
        "hasActiveClaim",
        "renewClaim",
        "finalizeClaim"

    ];

    if (!queue) {

        throw new PaymentError(
            "INVALID_RECOVERY_QUEUE",
            "Recovery queue is unavailable.",
            500
        );

    }

    for (const method of requiredQueueMethods) {

        if (typeof queue[method] !== "function") {

            throw new PaymentError(
                "INVALID_RECOVERY_QUEUE",
                "Recovery queue interface is invalid.",
                500
            );

        }

    }

    if (
        !recoveryService ||
        typeof recoveryService.recoverPayment !==
            "function"
    ) {

        throw new PaymentError(
            "INVALID_RECOVERY_SERVICE",
            "Payment recovery service is unavailable.",
            500
        );

    }

    if (
        !logger ||
        typeof logger.error !== "function"
    ) {

        throw new PaymentError(
            "INVALID_RECOVERY_LOGGER",
            "Recovery worker logger is unavailable.",
            500
        );

    }

}


// ==================================================
// 3. VALIDATE CYCLE LIMIT
// ==================================================

function validateMaxJobsPerCycle(value) {

    if (
        !Number.isInteger(value) ||

        value <
            WORKER_DEFAULTS.MIN_JOBS_PER_CYCLE ||

        value >
            WORKER_DEFAULTS.MAX_ALLOWED_JOBS_PER_CYCLE
    ) {

        throw new PaymentError(
            "INVALID_RECOVERY_CYCLE_LIMIT",
            "Invalid recovery worker cycle limit.",
            500
        );

    }

    return value;

}


// ==================================================
// 4. SAFE LOGGING
// ==================================================

function safeLog(logger, level, message, details = {}) {

    try {

        if (typeof logger[level] === "function") {

            logger[level](message, details);

        }

    } catch {

        // Logging failures must not interrupt
        // payment recovery processing.

    }

}


// ==================================================
// 5. CREATE CYCLE SUMMARY
// ==================================================

function createCycleSummary() {

    return {

        registered: 0,

        quarantined: 0,

        recoveredCompletions: 0,

        claimed: 0,

        fulfilled: 0,

        alreadyFulfilled: 0,

        paymentPending: 0,

        retryRequired: 0,

        reviewRequired: 0,

        closed: 0,

        claimLost: 0,

        errors: 0

    };

}


// ==================================================
// 6. VALIDATE RECOVERY RESULT IDENTITY
// ==================================================

function validateRecoveryResult(claim, result) {

    const reference =
        validateRecoveryClaim(claim);

    if (
        !result ||

        result.attemptId !==
            reference.attemptId ||

        result.claimToken !==
            reference.claimToken ||

        !Object.values(RECOVERY_OUTCOMES)
            .includes(result.outcome)
    ) {

        throw new PaymentError(
            "INVALID_RECOVERY_WORKER_RESULT",
            "Recovery result identity is invalid.",
            500
        );

    }

    return result;

}


// ==================================================
// 7. CREATE PAYMENT RECOVERY WORKER
// ==================================================

function createPaymentRecoveryWorker({

    queue,

    recoveryService,

    options = {},

    maxJobsPerCycle =
        WORKER_DEFAULTS.MAX_JOBS_PER_CYCLE,

    logger = console

} = {}) {

    validateWorkerDependencies({

        queue,

        recoveryService,

        logger

    });

    const config =
        validateRecoveryOptions(options);

    const cycleLimit =
        validateMaxJobsPerCycle(maxJobsPerCycle);


    // ==============================================
    // 8. WORKER LIFECYCLE STATE
    // ==============================================

    let running = false;

    let stopping = false;

    let timer = null;

    let inFlight = null;

    let stopPromise = null;

    let lastCycleStartedAt = null;

    let lastCycleFinishedAt = null;

    let lastSummary = null;

    let completedCycles = 0;


    // ==============================================
    // 9. PROCESS ONE RECOVERY CLAIM
    // ==============================================

    async function processClaim(claim, summary) {

        let reference;

        try {

            reference =
                validateRecoveryClaim(claim);

            const result =
                validateRecoveryResult(

                    reference,

                    await recoveryService.recoverPayment(
                        reference
                    )

                );


            // --------------------------------------
            // A. LOST CLAIM
            // --------------------------------------

            if (
                result.outcome ===
                    RECOVERY_OUTCOMES.CLAIM_LOST
            ) {

                summary.claimLost += 1;

                return;

            }


            // --------------------------------------
            // B. DURABLE FINALIZATION
            // --------------------------------------

            const finalized =
                await queue.finalizeClaim(

                    reference,

                    result

                );

            if (!finalized) {

                throw new PaymentError(
                    "INVALID_RECOVERY_FINALIZATION",
                    "Recovery finalization is invalid.",
                    500
                );

            }

            if (
                finalized.attemptId !==
                    reference.attemptId
            ) {

                throw new PaymentError(
                    "RECOVERY_FINALIZATION_MISMATCH",
                    "Recovery finalization identity mismatch.",
                    500
                );

            }

            if (finalized.updated === false) {

                if (
                    finalized.outcome !==
                        RECOVERY_OUTCOMES.CLAIM_LOST
                ) {

                    throw new PaymentError(
                        "INVALID_RECOVERY_FINALIZATION",
                        "Unexpected recovery finalization.",
                        500
                    );

                }

                summary.claimLost += 1;

                return;

            }

            if (finalized.updated !== true) {

                throw new PaymentError(
                    "INVALID_RECOVERY_FINALIZATION",
                    "Recovery finalization was not confirmed.",
                    500
                );

            }


            // --------------------------------------
            // C. COUNT DURABLE REVIEW DECISIONS
            // --------------------------------------
            //
            // Retry exhaustion can convert a retry
            // outcome into a durable review state.

            if (
                finalized.recoveryStatus ===
                    "review_required"
            ) {

                summary.reviewRequired += 1;

                return;

            }


            // --------------------------------------
            // D. COUNT FINALIZED OUTCOMES
            // --------------------------------------

            switch (finalized.outcome) {

                case RECOVERY_OUTCOMES.FULFILLED:

                    summary.fulfilled += 1;

                    break;

                case RECOVERY_OUTCOMES.ALREADY_FULFILLED:

                    summary.alreadyFulfilled += 1;

                    break;

                case RECOVERY_OUTCOMES.PAYMENT_PENDING:

                    summary.paymentPending += 1;

                    break;

                case RECOVERY_OUTCOMES.RETRY_REQUIRED:

                    summary.retryRequired += 1;

                    break;

                case RECOVERY_OUTCOMES.REVIEW_REQUIRED:

                    summary.reviewRequired += 1;

                    break;

                case RECOVERY_OUTCOMES.CLOSED:

                    summary.closed += 1;

                    break;

                default:

                    summary.errors += 1;

            }

        } catch {

            summary.errors += 1;

            safeLog(

                logger,

                "error",

                "Payment recovery claim processing failed.",

                {

                    attemptId:
                        reference?.attemptId ?? null,

                    code:
                        "RECOVERY_WORKER_PROCESSING_FAILED"

                }

            );

            // Do not blindly repeat a financial
            // operation after an uncertain failure.
            //
            // Leave the durable claim for lease-based
            // recovery if finalization was interrupted.

        }

    }


    // ==============================================
    // 10. EXECUTE ONE RECOVERY CYCLE
    // ==============================================

    async function executeCycle() {

        const summary =
            createCycleSummary();

        lastCycleStartedAt =
            new Date().toISOString();

        try {

            if (stopping) {

                return Object.freeze({
                    ...summary
                });

            }


            // --------------------------------------
            // A. REGISTER ELIGIBLE PAYMENT ATTEMPTS
            // --------------------------------------

            const registration =
                await queue.registerRecoveryJobs();

            summary.registered =
                registration.registered;


            // --------------------------------------
            // B. QUARANTINE EXHAUSTED JOBS
            // --------------------------------------

            if (stopping) {

                return Object.freeze({
                    ...summary
                });

            }

            const quarantine =
                await queue.quarantineExhaustedJobs();

            summary.quarantined =
                quarantine.quarantined;

            summary.recoveredCompletions =
                quarantine.completed ?? 0;


            // --------------------------------------
            // C. CLAIM AND PROCESS RECOVERY JOBS
            // --------------------------------------

            for (
                let index = 0;
                index < cycleLimit;
                index += 1
            ) {

                if (stopping) {

                    break;

                }

                const claims =
                    await queue.claimJobs();

                if (!Array.isArray(claims)) {

                    throw new PaymentError(
                        "INVALID_RECOVERY_CLAIMS",
                        "Recovery claim collection is invalid.",
                        500
                    );

                }

                if (claims.length === 0) {

                    break;

                }

                // The runtime queue must claim
                // only one job at a time.

                if (claims.length !== 1) {

                    throw new PaymentError(
                        "INVALID_RECOVERY_CLAIM_BATCH",
                        "Recovery worker requires single-job claims.",
                        500
                    );

                }

                summary.claimed += 1;

                // Finish an acquired claim even if
                // shutdown was requested while claiming.

                await processClaim(

                    claims[0],

                    summary

                );

            }

        } catch {

            summary.errors += 1;

            safeLog(

                logger,

                "error",

                "Payment recovery cycle failed.",

                {

                    code:
                        "RECOVERY_WORKER_CYCLE_FAILED"

                }

            );

        } finally {

            lastCycleFinishedAt =
                new Date().toISOString();

            completedCycles += 1;

            lastSummary =
                Object.freeze({
                    ...summary
                });

        }

        return lastSummary;

    }


    // ==============================================
    // 11. PREVENT OVERLAPPING LOCAL CYCLES
    // ==============================================

    function runOnce() {

        if (stopping) {

            return Promise.reject(

                new PaymentError(
                    "RECOVERY_WORKER_STOPPING",
                    "Recovery worker is stopping.",
                    503
                )

            );

        }

        if (inFlight) {

            return inFlight;

        }

        const operation =
            Promise.resolve()
                .then(executeCycle);

        inFlight =
            operation.finally(() => {

                inFlight = null;

            });

        return inFlight;

    }


    // ==============================================
    // 12. SCHEDULE NEXT CYCLE
    // ==============================================

    function scheduleNextCycle(delay) {

        if (
            !running ||
            stopping ||
            timer !== null
        ) {

            return;

        }

        timer = setTimeout(

            async () => {

                timer = null;

                if (!running || stopping) {

                    return;

                }

                try {

                    await runOnce();

                } catch {

                    safeLog(

                        logger,

                        "error",

                        "Scheduled recovery cycle failed.",

                        {

                            code:
                                "RECOVERY_WORKER_SCHEDULE_FAILED"

                        }

                    );

                } finally {

                    if (running && !stopping) {

                        scheduleNextCycle(
                            config.workerIntervalMs
                        );

                    }

                }

            },

            delay

        );

        if (typeof timer.unref === "function") {

            timer.unref();

        }

    }


    // ==============================================
    // 13. START WORKER
    // ==============================================

    function start() {

        if (stopping) {

            throw new PaymentError(
                "RECOVERY_WORKER_STOPPING",
                "Recovery worker is stopping.",
                503
            );

        }

        if (running) {

            return false;

        }

        running = true;

        scheduleNextCycle(0);

        safeLog(

            logger,

            "info",

            "Payment recovery worker started.",

            {

                intervalMs:
                    config.workerIntervalMs,

                maxJobsPerCycle:
                    cycleLimit

            }

        );

        return true;

    }


    // ==============================================
    // 14. GRACEFUL SHUTDOWN
    // ==============================================

    function stop() {

        if (stopPromise) {

            return stopPromise;

        }

        running = false;

        stopping = true;

        if (timer !== null) {

            clearTimeout(timer);

            timer = null;

        }

        stopPromise = Promise.resolve()

            .then(async () => {

                if (inFlight) {

                    await inFlight;

                }

            })

            .finally(() => {

                stopping = false;

                stopPromise = null;

                safeLog(

                    logger,

                    "info",

                    "Payment recovery worker stopped."

                );

            });

        return stopPromise;

    }


    // ==============================================
    // 15. WORKER STATUS
    // ==============================================

    function getStatus() {

        return Object.freeze({

            running,

            stopping,

            processing:
                inFlight !== null,

            scheduled:
                timer !== null,

            intervalMs:
                config.workerIntervalMs,

            maxJobsPerCycle:
                cycleLimit,

            completedCycles,

            lastCycleStartedAt,

            lastCycleFinishedAt,

            lastSummary

        });

    }


    // ==============================================
    // 16. PUBLIC WORKER INTERFACE
    // ==============================================

    return Object.freeze({

        start,

        stop,

        runOnce,

        getStatus

    });

}


// ==================================================
// 17. CREATE RUNTIME RECOVERY WORKER
// ==================================================

function createRuntimePaymentRecoveryWorker({

    pool,

    providerClient,

    options = {},

    discoveryOptions = {},

    maxJobsPerCycle =
        WORKER_DEFAULTS.MAX_JOBS_PER_CYCLE,

    logger = console

} = {}) {

    const config =
        validateRecoveryOptions(options);


    // ==============================================
    // A. CREATE SINGLE-CLAIM DURABLE QUEUE
    // ==============================================

    const queue =
        createPaymentRecoveryQueue({

            pool,

            options: {

                ...config,

                batchSize: 1

            }

        });


    // ==============================================
    // B. CREATE RUNTIME RECOVERY SERVICE
    // ==============================================

    const recoveryService =
        createRuntimePaymentRecoveryService({

            pool,

            providerClient,

            queue,

            discoveryOptions

        });


    // ==============================================
    // C. CREATE WORKER
    // ==============================================

    return createPaymentRecoveryWorker({

        queue,

        recoveryService,

        options: config,

        maxJobsPerCycle,

        logger

    });

}


// ==================================================
// 18. MODULE EXPORTS
// ==================================================

module.exports = Object.freeze({

    WORKER_DEFAULTS,

    validateWorkerDependencies,

    validateMaxJobsPerCycle,

    createCycleSummary,

    validateRecoveryResult,

    createPaymentRecoveryWorker,

    createRuntimePaymentRecoveryWorker

});


// ==================================================
// END OF PAYMENT RECOVERY WORKER
// ==================================================