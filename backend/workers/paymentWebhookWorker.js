
"use strict";

// ==================================================
// THE PLANT PARK
// DURABLE PAYMENT WEBHOOK BACKGROUND WORKER
// ==================================================

const {
    createPaymentWebhookQueue
} = require("../utils/paymentWebhookQueue");

const {
    createPaymentWebhookProcessor
} = require("../services/paymentWebhookProcessor");

const {
    createPaymentWebhookFinalization
} = require("../utils/paymentWebhookFinalization");

const {
    createRazorpayPaymentAdapter
} = require("../utils/razorpayPaymentAdapter");


// ==================================================
// 1. WORKER CONFIGURATION
// ==================================================

const DEFAULT_INTERVAL_MS = 5000;

const DEFAULT_MAX_EVENTS_PER_CYCLE = 10;

const DEFAULT_LEASE_SECONDS = 120;

const DEFAULT_MAX_ATTEMPTS = 10;

const DEFAULT_BASE_DELAY_SECONDS = 30;

const DEFAULT_MAX_DELAY_SECONDS = 3600;


// ==================================================
// 2. VALIDATE CONFIGURATION
// ==================================================

function validateInteger(
    value,
    minimum,
    maximum,
    name
) {

    if (
        !Number.isSafeInteger(value) ||
        value < minimum ||
        value > maximum
    ) {

        throw new Error(
            `Invalid webhook worker ${name}.`
        );

    }

    return value;

}


// ==================================================
// 3. SAFE ERROR REPORTING
// ==================================================

function safeErrorCode(error) {

    if (
        typeof error?.code === "string" &&
        /^[A-Za-z0-9_]{1,100}$/.test(error.code)
    ) {

        return error.code;

    }

    return "WEBHOOK_WORKER_ERROR";

}


function reportError(logger, error) {

    try {

        logger.error(
            "[PaymentWebhookWorker]",
            safeErrorCode(error)
        );

    } catch {

        // Logging failures must not terminate
        // the background worker.

    }

}


// ==================================================
// 4. CREATE CYCLE SUMMARY
// ==================================================

function createSummary() {

    return {

        claimed: 0,

        processed: 0,

        retryScheduled: 0,

        reviewRequired: 0,

        claimLost: 0,

        quarantined: 0,

        recoveredCompletions: 0,

        recoveredDuringFinalization: 0,

        errors: 0

    };

}


// ==================================================
// 5. CREATE WEBHOOK WORKER
// ==================================================

function createPaymentWebhookWorker({

    pool,

    providerClient,

    intervalMs =
        DEFAULT_INTERVAL_MS,

    maxEventsPerCycle =
        DEFAULT_MAX_EVENTS_PER_CYCLE,

    leaseSeconds =
        DEFAULT_LEASE_SECONDS,

    maxAttempts =
        DEFAULT_MAX_ATTEMPTS,

    baseDelaySeconds =
        DEFAULT_BASE_DELAY_SECONDS,

    maxDelaySeconds =
        DEFAULT_MAX_DELAY_SECONDS,

    adapterOptions = {},

    logger = console

} = {}) {

    validateInteger(
        intervalMs,
        1000,
        3600000,
        "interval"
    );

    validateInteger(
        maxEventsPerCycle,
        1,
        50,
        "maximum events per cycle"
    );

    validateInteger(
        leaseSeconds,
        30,
        900,
        "lease duration"
    );

    validateInteger(
        maxAttempts,
        1,
        100,
        "maximum attempts"
    );

    if (
        !logger ||
        typeof logger.error !== "function"
    ) {

        throw new Error(
            "Invalid webhook worker logger."
        );

    }


    // ==============================================
    // 6. INITIALIZE SHARED DEPENDENCIES
    // ==============================================

    // Claim one event at a time.
    // Do not leave a batch of claimed events
    // waiting while earlier events are processed.

    const queue =
        createPaymentWebhookQueue({

            pool,

            batchSize: 1,

            leaseSeconds,

            maxAttempts

        });


    const adapter =
        createRazorpayPaymentAdapter(

            providerClient,

            adapterOptions

        );


    const processor =
        createPaymentWebhookProcessor({

            pool,

            queue,

            adapter

        });


    const finalization =
        createPaymentWebhookFinalization({

            pool,

            baseDelaySeconds,

            maxDelaySeconds,

            maxAttempts

        });


    // ==============================================
    // 7. INTERNAL WORKER STATE
    // ==============================================

    let started = false;

    let stopping = false;

    let timer = null;

    let inFlight = null;

    let lastSummary = null;

    let lastStartedAt = null;

    let lastCompletedAt = null;

    let completedCycles = 0;

    let failedCycles = 0;


    // ==============================================
    // 8. PROCESS A SINGLE CLAIM
    // ==============================================

    async function processClaim(
        claim,
        summary
    ) {

        try {

            const result =
                await processor.processEvent({

                    eventId:
                        claim.eventId,

                    claimToken:
                        claim.claimToken

                });


            // Ensure the processor result belongs
            // to the exact event being handled.

            if (
                !result ||

                result.eventId !==
                    claim.eventId ||

                result.claimToken !==
                    claim.claimToken
            ) {

                throw new Error(
                    "Invalid webhook processor result."
                );

            }


            if (result.outcome === "claim_lost") {

                summary.claimLost += 1;

                return;

            }


            const finalized =
                await finalization.applyProcessingResult(
                    result
                );


            if (finalized.updated !== true) {

                summary.claimLost += 1;

                return;

            }


            switch (finalized.processingStatus) {

                case "processed":

                    summary.processed += 1;

                    if (result.outcome === "retry_required") {

                        summary.recoveredDuringFinalization += 1;

                    }

                    break;


                case "retry_required":

                    summary.retryScheduled += 1;

                    break;


                case "review_required":

                    summary.reviewRequired += 1;

                    break;


                default:

                    throw new Error(
                        "Unexpected webhook finalization state."
                    );

            }


        } catch (error) {

            summary.errors += 1;

            reportError(logger, error);

            // Do not assume finalization failed
            // before COMMIT.
            //
            // Its outcome may be uncertain.
            // Leave recovery to the persisted
            // event state and lease mechanism.

        }

    }


    // ==============================================
    // 9. EXECUTE ONE PROCESSING CYCLE
    // ==============================================

    async function executeCycle() {

        const summary = createSummary();

        lastStartedAt =
            new Date().toISOString();


        try {

            if (stopping) {

                return Object.freeze(summary);

            }


            // Move exhausted events to manual review.

            const exhausted =
                await queue.quarantineExhaustedEvents();

            summary.quarantined =
                exhausted.quarantined;

            summary.recoveredCompletions =
                exhausted.completed ?? 0;


            // Process events sequentially.
            // Every event receives its own lease.

            for (
                let index = 0;
                index < maxEventsPerCycle;
                index += 1
            ) {

                if (stopping) {

                    break;

                }


                const claims =
                    await queue.claimEvents();


                if (claims.length === 0) {

                    break;

                }


                if (claims.length !== 1) {

                    throw new Error(
                        "Unexpected webhook claim batch."
                    );

                }


                const claim = claims[0];

                summary.claimed += 1;


                // Finish an already claimed event
                // even if shutdown has been requested.

                await processClaim(

                    claim,

                    summary

                );

            }


            completedCycles += 1;


        } catch (error) {

            failedCycles += 1;

            summary.errors += 1;

            reportError(logger, error);


        } finally {

            lastCompletedAt =
                new Date().toISOString();

            lastSummary =
                Object.freeze({
                    ...summary
                });

        }


        return lastSummary;

    }


    // ==============================================
    // 10. PREVENT OVERLAPPING LOCAL CYCLES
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


        const execution =
            Promise.resolve()
                .then(executeCycle)
                .finally(() => {

                    inFlight = null;

                });


        inFlight = execution;

        return execution;

    }


    // ==============================================
    // 11. SCHEDULE THE NEXT CYCLE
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

            } catch (error) {

                reportError(logger, error);

            } finally {

                if (started && !stopping) {

                    scheduleNext(intervalMs);

                }

            }

        }, delayMs);


        // Allow the process to exit naturally
        // when no other active handles remain.

        timer.unref?.();

    }


    // ==============================================
    // 12. START BACKGROUND PROCESSING
    // ==============================================

    function start() {

        if (stopping) {

            throw new Error(
                "Webhook worker is stopping."
            );

        }


        if (started) {

            return false;

        }


        started = true;


        // Begin the first cycle immediately.

        scheduleNext(0);

        return true;

    }


    // ==============================================
    // 13. GRACEFUL SHUTDOWN
    // ==============================================

    async function stop() {

        started = false;

        stopping = true;


        if (timer !== null) {

            clearTimeout(timer);

            timer = null;

        }


        try {

            // Allow the current processing cycle
            // to finish without claiming new work.

            if (inFlight !== null) {

                await inFlight;

            }

        } finally {

            stopping = false;

        }

    }


    // ==============================================
    // 14. WORKER STATUS
    // ==============================================

    function getStatus() {

        return Object.freeze({

            started,

            stopping,

            running:
                inFlight !== null,

            intervalMs,

            maxEventsPerCycle,

            leaseSeconds,

            maxAttempts,

            completedCycles,

            failedCycles,

            lastStartedAt,

            lastCompletedAt,

            lastSummary

        });

    }


    // ==============================================
    // 15. PUBLIC WORKER INTERFACE
    // ==============================================

    return Object.freeze({

        start,

        stop,

        runOnce,

        getStatus

    });

}


// ==================================================
// 16. RUNTIME INITIALIZATION
// ==================================================

function createRuntimePaymentWebhookWorker(
    options = {}
) {

    const pool =
        require("../config/db");

    const providerClient =
        require("../config/razorpay");


    return createPaymentWebhookWorker({

        ...options,

        pool,

        providerClient

    });

}


// ==================================================
// 17. PUBLIC EXPORTS
// ==================================================

module.exports = {

    DEFAULT_INTERVAL_MS,

    DEFAULT_MAX_EVENTS_PER_CYCLE,

    DEFAULT_LEASE_SECONDS,

    DEFAULT_MAX_ATTEMPTS,

    DEFAULT_BASE_DELAY_SECONDS,

    DEFAULT_MAX_DELAY_SECONDS,

    createPaymentWebhookWorker,

    createRuntimePaymentWebhookWorker

};
