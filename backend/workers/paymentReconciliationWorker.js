
"use strict";

// ==================================================
// THE PLANT PARK
// PAYMENT RECONCILIATION WORKER
// ==================================================


// ==================================================
// 1. WORKER CONFIGURATION
// ==================================================

const DEFAULT_BATCH_SIZE = 10;

const DEFAULT_MINIMUM_AGE_SECONDS = 120;

const MAX_BATCH_SIZE = 50;


// ==================================================
// 2. CREATE PAYMENT RECONCILIATION WORKER
// ==================================================

function createPaymentReconciliationWorker({

    pool,

    paymentService,

    batchSize = DEFAULT_BATCH_SIZE,

    minimumAgeSeconds =
        DEFAULT_MINIMUM_AGE_SECONDS

} = {}) {

    // ==============================================
    // A. VALIDATE DEPENDENCIES
    // ==============================================

    if (
        !pool ||
        typeof pool.query !== "function"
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

        !Number.isInteger(batchSize) ||

        batchSize < 1 ||

        batchSize > MAX_BATCH_SIZE

    ) {

        throw new RangeError(
            "Invalid reconciliation batch size."
        );

    }

    if (

        !Number.isInteger(minimumAgeSeconds) ||

        minimumAgeSeconds < 120 ||

        minimumAgeSeconds > 86400

    ) {

        throw new RangeError(
            "Invalid reconciliation minimum age."
        );

    }


    // ==============================================
    // B. LOCAL WORKER STATE
    // ==============================================

    let running = false;


    // ==============================================
    // C. FIND UNRESOLVED PAYMENT ATTEMPTS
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
    // D. EXECUTE ONE RECOVERY BATCH
    // ==============================================

    async function runOnce() {

        // Prevent overlapping batches within
        // this worker instance.

        if (running) {

            return {

                skipped: true,

                reason: "WORKER_ALREADY_RUNNING"

            };

        }

        running = true;

        const summary = {

            skipped: false,

            selected: 0,

            linked: 0,

            alreadyProcessed: 0,

            unresolved: 0,

            reviewRequired: 0,

            errors: 0

        };

        try {

            const attempts =
                await findPendingAttempts();

            summary.selected = attempts.length;


            // Process sequentially to limit
            // concurrent provider requests.

            for (const attempt of attempts) {

                try {

                    const result =
                        await paymentService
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

                    // Never log raw provider payloads,
                    // credentials or customer details.

                    console.error(
                        "Payment recovery attempt failed."
                    );

                }

            }

            return Object.freeze(summary);

        } finally {

            running = false;

        }

    }


    // ==============================================
    // E. PUBLIC WORKER INTERFACE
    // ==============================================

    return Object.freeze({

        runOnce,

        isRunning: () => running

    });

}


// ==================================================
// 3. PUBLIC EXPORTS
// ==================================================

module.exports = {

    createPaymentReconciliationWorker

};
