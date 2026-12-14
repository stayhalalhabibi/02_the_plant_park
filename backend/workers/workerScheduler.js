"use strict";

// ==================================================
// THE PLANT PARK
// REUSABLE BACKGROUND WORKER SCHEDULER
// ==================================================

const DEFAULT_INTERVAL_MS = 60000;

const MIN_INTERVAL_MS = 1000;

const MAX_INTERVAL_MS = 3600000;


// ==================================================
// 1. CREATE WORKER SCHEDULER
// ==================================================

function sanitizeCycleSummary(result) {

    if (!result || typeof result !== "object") {
        return null;
    }

    const summary = {};

    const countKeys = [
        "selected",
        "processed",
        "linked",
        "alreadyProcessed",
        "unresolved",
        "reviewRequired",
        "errors",
        "deferred",
        "scanned",
        "expired",
        "replayed",
        "skippedOrders",
        "failed"
    ];

    for (const key of countKeys) {

        if (
            Number.isSafeInteger(result[key]) &&
            result[key] >= 0
        ) {
            summary[key] = result[key];
        }

    }

    if (typeof result.skipped === "boolean") {
        summary.skipped = result.skipped;
    }

    return Object.freeze(summary);
}


function createWorkerScheduler({

    name,

    operation,

    intervalMs = DEFAULT_INTERVAL_MS,

    logger = console

} = {}) {

    // ==============================================
    // A. VALIDATE CONFIGURATION
    // ==============================================

    if (
        typeof name !== "string" ||
        !/^[a-z][a-z0-9_-]{0,63}$/.test(name)
    ) {

        throw new TypeError(
            "Invalid worker name."
        );

    }


    if (typeof operation !== "function") {

        throw new TypeError(
            "Invalid worker operation."
        );

    }


    if (
        !Number.isSafeInteger(intervalMs) ||
        intervalMs < MIN_INTERVAL_MS ||
        intervalMs > MAX_INTERVAL_MS
    ) {

        throw new RangeError(
            "Invalid worker interval."
        );

    }


    // ==============================================
    // B. INTERNAL WORKER STATE
    // ==============================================

    let started = false;

    let stopping = false;

    let timer = null;

    let inFlight = null;

    let stopPromise = null;

    let completedCycles = 0;

    let failedCycles = 0;

    let skippedCycles = 0;

    let lastStartedAt = null;

    let lastCompletedAt = null;

    let lastFailedAt = null;

    let lastSummary = null;


    // ==============================================
    // C. SANITIZED ERROR REPORTING
    // ==============================================

    function reportError() {

        try {

            logger?.error?.(
                `[${name}] Worker cycle failed.`
            );

        } catch {

            // Logging failures must not stop
            // background scheduling.

        }

    }


    // ==============================================
    // D. EXECUTE ONE CYCLE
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


        if (inFlight !== null) {

            return Promise.resolve(

                Object.freeze({

                    skipped: true,

                    reason: "WORKER_ALREADY_RUNNING"

                })

            );

        }


        const execution = Promise.resolve()

            .then(async () => {

                lastStartedAt =
                    new Date().toISOString();

                try {

                    const result = await operation({

                        isStopping: () => stopping

                    });


                    if (result?.skipped === true) {

                        skippedCycles++;

                    } else {

                        completedCycles++;

                    }


                    lastSummary = sanitizeCycleSummary(result);

                    lastCompletedAt =
                        new Date().toISOString();

                    return result;

                } catch (error) {

                    failedCycles++;

                    lastFailedAt =
                        new Date().toISOString();

                    reportError();

                    throw error;

                }

            })

            .finally(() => {

                inFlight = null;

            });


        inFlight = execution;

        return execution;

    }


    // ==============================================
    // E. SCHEDULE NEXT CYCLE
    // ==============================================

    function scheduleNext(delayMs) {

        if (
            !started ||
            stopping ||
            timer !== null
        ) {

            return;

        }


        timer = setTimeout(async () => {

            timer = null;


            if (!started || stopping) {

                return;

            }


            try {

                await runOnce();

            } catch {

                // Failure was already recorded.
                // Continue scheduling future cycles.

            } finally {

                if (started && !stopping) {

                    scheduleNext(intervalMs);

                }

            }

        }, delayMs);


        timer.unref?.();

    }


    // ==============================================
    // F. START WORKER
    // ==============================================

    function start() {

        if (stopping) {

            throw new Error(
                "Worker is stopping."
            );

        }


        if (started) {

            return false;

        }


        started = true;

        scheduleNext(0);

        return true;

    }


    // ==============================================
    // G. GRACEFUL SHUTDOWN
    // ==============================================

    function stop() {

        if (stopPromise !== null) {

            return stopPromise;

        }


        started = false;

        stopping = true;


        if (timer !== null) {

            clearTimeout(timer);

            timer = null;

        }


        stopPromise = Promise.resolve()

            .then(async () => {

                if (inFlight !== null) {

                    await inFlight;

                }

            })

            .finally(() => {

                stopping = false;

                stopPromise = null;

            });


        return stopPromise;

    }


    // ==============================================
    // H. WORKER STATUS
    // ==============================================

    function getStatus() {

        return Object.freeze({

            name,

            started,

            stopping,

            running: inFlight !== null,

            intervalMs,

            completedCycles,

            failedCycles,

            skippedCycles,

            lastStartedAt,

            lastCompletedAt,

            lastFailedAt,

            lastSummary

        });

    }


    // ==============================================
    // I. PUBLIC WORKER INTERFACE
    // ==============================================

    return Object.freeze({

        start,

        stop,

        runOnce,

        getStatus,

        isRunning: () => inFlight !== null

    });

}


// ==================================================
// 2. PUBLIC EXPORTS
// ==================================================

module.exports = Object.freeze({

    DEFAULT_INTERVAL_MS,

    MIN_INTERVAL_MS,

    MAX_INTERVAL_MS,

    createWorkerScheduler

});