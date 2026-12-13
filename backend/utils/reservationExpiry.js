"use strict";

// ==================================================
// THE PLANT PARK
// AUTOMATIC RESERVATION EXPIRY WORKER
// ==================================================

const {
    expireOrder
} = require("./orderCancellation");

const DEFAULT_INTERVAL_MS = 60_000;
const DEFAULT_BATCH_SIZE = 50;

const MAX_BATCH_SIZE = 100;

// ==================================================
// 1. VALIDATE CONFIGURATION
// ==================================================

function validateBatchSize(batchSize) {

    if (
        !Number.isSafeInteger(batchSize) ||
        batchSize < 1 ||
        batchSize > MAX_BATCH_SIZE
    ) {
        throw new Error("Invalid expiry batch size.");
    }
}

// ==================================================
// 2. FIND ELIGIBLE EXPIRED ORDERS
// ==================================================

async function findExpiredOrders(
    pool,
    batchSize = DEFAULT_BATCH_SIZE
) {

    validateBatchSize(batchSize);

    const result = await pool.query(`
        SELECT
            o.id,
            o.user_id
        FROM public.orders o
        WHERE o.status = 'pending'
          AND o.payment_status = 'pending'
          AND o.reservation_status = 'active'
          AND o.inventory_deducted = FALSE
          AND o.reservation_released_at IS NULL
          AND o.reservation_expires_at <= clock_timestamp()
          AND o.razorpay_order_id IS NULL
          AND o.razorpay_payment_id IS NULL
          AND NOT EXISTS (
              SELECT 1
              FROM public.payment_attempts pa
              WHERE pa.order_id = o.id
          )
          AND NOT EXISTS (
              SELECT 1
              FROM public.order_fulfillments f
              WHERE f.order_id = o.id
          )
        ORDER BY
            o.reservation_expires_at ASC,
            o.id ASC
        LIMIT $1
    `, [batchSize]);

    return result.rows;
}

// ==================================================
// 3. PROCESS ONE EXPIRY BATCH
// ==================================================

async function expireReservations(
    pool,
    batchSize = DEFAULT_BATCH_SIZE
) {

    const candidates = await findExpiredOrders(
        pool,
        batchSize
    );

    const summary = {
        scanned: candidates.length,
        expired: 0,
        replayed: 0,
        skipped: 0,
        failed: 0,
        errors: []
    };

    const expectedConflicts = new Set([
        "ORDER_NOT_FOUND",
        "ORDER_NOT_CANCELLABLE",
        "ORDER_ALREADY_FULFILLED",
        "RESERVATION_NOT_EXPIRED",
        "PAYMENT_RECONCILIATION_REQUIRED"
    ]);

    for (const candidate of candidates) {

        try {

            const result = await expireOrder(
                pool,
                candidate.user_id,
                candidate.id
            );

            if (
                result.expired === true &&
                result.replayed === true
            ) {

                summary.replayed++;

            } else if (result.expired === true) {

                summary.expired++;

            } else {

                throw new Error(
                    "Unexpected expiry result."
                );
            }

        } catch (error) {

            if (expectedConflicts.has(error.code)) {

                summary.skipped++;

            } else {

                summary.failed++;

                summary.errors.push({
                    orderId: candidate.id,
                    code: error.code || error.name || "UNKNOWN"
                });
            }
        }
    }

    return summary;
}

// ==================================================
// 4. START BACKGROUND WORKER
// ==================================================

function startReservationExpiryWorker(
    pool,
    options = {}
) {

    const intervalMs =
        options.intervalMs ?? DEFAULT_INTERVAL_MS;

    const batchSize =
        options.batchSize ?? DEFAULT_BATCH_SIZE;

    validateBatchSize(batchSize);

    if (
        !Number.isSafeInteger(intervalMs) ||
        intervalMs < 1000 ||
        intervalMs > 3_600_000
    ) {

        throw new Error("Invalid expiry worker interval.");
    }

    let stopped = false;
    let timer = null;
    let inFlight = null;

    // Schedule the next execution only after
    // the previous execution has finished.

    function schedule() {

        if (stopped) {
            return;
        }

        timer = setTimeout(() => {

            timer = null;

            if (!stopped) {
                run();
            }

        }, intervalMs);

        timer.unref();
    }

    function run() {

        if (stopped || inFlight) {
            return;
        }

        inFlight = Promise.resolve()

            .then(() => expireReservations(
                pool,
                batchSize
            ))

            .then(summary => {

                if (
                    summary.scanned > 0 ||
                    summary.failed > 0
                ) {

                    console.log(
                        "[Reservation Expiry]",
                        JSON.stringify(summary)
                    );
                }
            })

            .catch(error => {

                console.error(
                    "[Reservation Expiry] Batch failed:",
                    error.code || error.name
                );
            })

            .finally(() => {

                inFlight = null;

                if (!stopped) {
                    schedule();
                }
            });
    }

    // Process existing expired reservations
    // when the worker starts.

    run();

    // ==================================================
    // 5. GRACEFUL WORKER SHUTDOWN
    // ==================================================

    return {

        async stop() {

            stopped = true;

            if (timer !== null) {

                clearTimeout(timer);
                timer = null;
            }

            if (inFlight) {

                await inFlight;
            }
        },

        getStatus() {

            return {
                running: !stopped,
                processing: inFlight !== null,
                intervalMs,
                batchSize
            };
        }
    };
}

// ==================================================
// 6. EXPORTS
// ==================================================

module.exports = {
    DEFAULT_INTERVAL_MS,
    DEFAULT_BATCH_SIZE,
    MAX_BATCH_SIZE,
    findExpiredOrders,
    expireReservations,
    startReservationExpiryWorker
};