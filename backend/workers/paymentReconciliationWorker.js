"use strict";

// ==================================================
// THE PLANT PARK
// PAYMENT RECONCILIATION WORKER
// ==================================================

const {

    WORKER_LOCK_KEYS,

    withWorkerExecutionLock

} = require("../utils/workerExecutionLock");


const {

    createWorkerScheduler

} = require("./workerScheduler");


// ==================================================
// 1. WORKER CONFIGURATION
// ==================================================

const DEFAULT_BATCH_SIZE = 10;

const DEFAULT_MINIMUM_AGE_SECONDS = 120;

const DEFAULT_INTERVAL_MS = 60000;

const MAX_BATCH_SIZE = 50;


// ==================================================
// 2. CREATE PAYMENT RECONCILIATION WORKER
// ==================================================

function createPaymentReconciliationWorker({

    pool,

    paymentService,

    batchSize = DEFAULT_BATCH_SIZE,

    minimumAgeSeconds =
        DEFAULT_MINIMUM_AGE_SECONDS,

    intervalMs = DEFAULT_INTERVAL_MS,

    logger = console

} = {}) {

    // ==============================================
    // A. VALIDATE DEPENDENCIES
    // ==============================================

    if (
        !pool ||
        typeof pool.query !== "function" ||
        typeof pool.connect !== "function"
    ) {

        throw new TypeError(
            "A valid database pool is required."
        );

    }


    if (
        !paymentService ||
        typeof paymentService.reconcileAttempt
            !== "function"
    ) {

        throw new TypeError(
            "A valid payment service is required."
        );

    }


    if (
        !Number.isSafeInteger(batchSize) ||
        batchSize < 1 ||
        batchSize > MAX_BATCH_SIZE
    ) {

        throw new RangeError(
            "Invalid reconciliation batch size."
        );

    }


    if (
        !Number.isSafeInteger(minimumAgeSeconds) ||
        minimumAgeSeconds < 120 ||
        minimumAgeSeconds > 86400
    ) {

        throw new RangeError(
            "Invalid reconciliation minimum age."
        );

    }


    // ==============================================
    // B. FIND UNRESOLVED PAYMENT ATTEMPTS
    // ==============================================

    async function findPendingAttempts() {

        const result = await pool.query(

            `
            SELECT

                pa.id::text AS attempt_id,

                pa.order_id,

                o.user_id AS customer_id

            FROM public.payment_attempts pa

            INNER JOIN public.orders o
                ON o.id = pa.order_id

            WHERE pa.state IN (

                'creating',

                'creation_unknown'

            )

            AND pa.razorpay_order_id IS NULL

            AND pa.updated_at <=

                statement_timestamp()

                - ($1::integer * INTERVAL '1 second')

            ORDER BY

                pa.updated_at ASC,

                pa.id ASC

            LIMIT $2
            `,

            [
                minimumAgeSeconds,
                batchSize
            ]

        );

        return result.rows;

    }


    // ==============================================
    // C. EXECUTE ONE RECONCILIATION BATCH
    // ==============================================

    async function executeBatch({

        isStopping,

        assertLockConnection

    }) {

        const summary = {

            skipped: false,

            selected: 0,

            processed: 0,

            linked: 0,

            alreadyProcessed: 0,

            unresolved: 0,

            reviewRequired: 0,

            errors: 0,

            deferred: 0

        };


        if (isStopping()) {

            return Object.freeze({

                skipped: true,

                reason: "WORKER_STOPPING"

            });

        }


        assertLockConnection();


        const attempts =
            await findPendingAttempts();


        summary.selected = attempts.length;


        // Process sequentially to limit
        // concurrent provider requests.

        for (const attempt of attempts) {

            if (isStopping()) {

                break;

            }


            assertLockConnection();

            summary.processed++;


            try {

                const result = await paymentService
                    .reconcileAttempt(

                        attempt.customer_id,

                        attempt.order_id,

                        attempt.attempt_id

                    );


                switch (result.outcome) {

                    case "linked":

                        summary.linked++;

                        if (result.requiresReview) {

                            summary.reviewRequired++;

                        }

                        break;


                    case "already_processed":

                        summary.alreadyProcessed++;

                        break;


                    case "ambiguous":

                    case "conflict":

                        summary.reviewRequired++;

                        break;


                    case "not_found":

                    case "search_incomplete":

                        summary.unresolved++;

                        break;


                    default:

                        summary.errors++;

                }

            } catch {

                summary.errors++;


                try {

                    logger?.error?.(

                        "Payment reconciliation attempt failed."

                    );

                } catch {

                    // Ignore logging failures.

                }

            }


            assertLockConnection();

        }


        summary.deferred =

            summary.selected -

            summary.processed;


        return Object.freeze(summary);

    }


    // ==============================================
    // D. DISTRIBUTED EXECUTION
    // ==============================================

    async function executeCycle({

        isStopping

    }) {

        if (isStopping()) {

            return Object.freeze({

                skipped: true,

                reason: "WORKER_STOPPING"

            });

        }


        const execution =
            await withWorkerExecutionLock(

                pool,

                WORKER_LOCK_KEYS
                    .PAYMENT_RECONCILIATION,

                async (assertLockConnection) => {

                    return executeBatch({

                        isStopping,

                        assertLockConnection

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


    // ==============================================
    // E. REUSABLE WORKER SCHEDULER
    // ==============================================

    const scheduler = createWorkerScheduler({

        name: "payment-reconciliation",

        intervalMs,

        operation: executeCycle,

        logger

    });


    // ==============================================
    // F. WORKER STATUS
    // ==============================================

    function getStatus() {

        return Object.freeze({

            ...scheduler.getStatus(),

            batchSize,

            minimumAgeSeconds

        });

    }


    // ==============================================
    // G. PUBLIC WORKER INTERFACE
    // ==============================================

    return Object.freeze({

        start: scheduler.start,

        stop: scheduler.stop,

        runOnce: scheduler.runOnce,

        isRunning: scheduler.isRunning,

        getStatus

    });

}


// ==================================================
// 3. PUBLIC EXPORTS
// ==================================================

module.exports = Object.freeze({

    DEFAULT_BATCH_SIZE,

    DEFAULT_MINIMUM_AGE_SECONDS,

    DEFAULT_INTERVAL_MS,

    MAX_BATCH_SIZE,

    createPaymentReconciliationWorker

});