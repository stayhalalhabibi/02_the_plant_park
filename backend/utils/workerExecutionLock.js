"use strict";

// ==================================================
// THE PLANT PARK
// DISTRIBUTED WORKER EXECUTION LOCK
// ==================================================

const WORKER_LOCK_NAMESPACE = 20261214;

const WORKER_LOCK_KEYS = Object.freeze({

    PAYMENT_RECONCILIATION: 1,

    RESERVATION_EXPIRY: 2

});


// ==================================================
// 1. VALIDATE LOCK DEPENDENCIES
// ==================================================

function validateDependencies(pool, lockKey, operation) {

    if (!pool || typeof pool.connect !== "function") {

        throw new TypeError(
            "A valid PostgreSQL pool is required."
        );

    }

    if (!Object.values(WORKER_LOCK_KEYS).includes(lockKey)) {

        throw new RangeError(
            "Unknown worker execution lock."
        );

    }

    if (typeof operation !== "function") {

        throw new TypeError(
            "A valid worker operation is required."
        );

    }

}


// ==================================================
// 2. EXECUTE WITH DISTRIBUTED LOCK
// ==================================================

async function withWorkerExecutionLock(
    pool,
    lockKey,
    operation
) {

    validateDependencies(pool, lockKey, operation);

    const client = await pool.connect();

    let acquired = false;

    let discardConnection = false;

    let connectionLost = false;

    let operationError = null;

    let cleanupError = null;

    let result;


    function onConnectionError() {

        connectionLost = true;

        discardConnection = true;

    }


    client.on("error", onConnectionError);


    try {

        // ==========================================
        // A. NON-BLOCKING LOCK ACQUISITION
        // ==========================================

        const response = await client.query(

            `
            SELECT pg_try_advisory_lock(
                $1::integer,
                $2::integer
            ) AS acquired
            `,

            [
                WORKER_LOCK_NAMESPACE,
                lockKey
            ]

        );


        if (
            response.rows.length !== 1 ||
            typeof response.rows[0].acquired !== "boolean"
        ) {

            discardConnection = true;

            throw new Error(
                "Invalid worker lock response."
            );

        }


        acquired = response.rows[0].acquired;


        if (!acquired) {

            result = Object.freeze({

                acquired: false,

                skipped: true,

                reason: "WORKER_LOCK_UNAVAILABLE"

            });

        } else {

            // ======================================
            // B. EXECUTE PROTECTED OPERATION
            // ======================================

            function assertLockConnection() {

                if (connectionLost) {

                    throw new Error(
                        "Worker lock connection lost."
                    );

                }

            }


            assertLockConnection();

            const value = await operation(
                assertLockConnection
            );

            assertLockConnection();


            result = Object.freeze({

                acquired: true,

                skipped: false,

                result: value

            });

        }

    } catch (error) {

        operationError = error;

        // Lock ownership may be uncertain.
        // Do not return this connection to the pool.

        discardConnection = true;

    } finally {

        // ==========================================
        // C. RELEASE SESSION-LEVEL LOCK
        // ==========================================

        if (acquired && !connectionLost) {

            try {

                const response = await client.query(

                    `
                    SELECT pg_advisory_unlock(
                        $1::integer,
                        $2::integer
                    ) AS released
                    `,

                    [
                        WORKER_LOCK_NAMESPACE,
                        lockKey
                    ]

                );


                if (response.rows[0]?.released !== true) {

                    throw new Error(
                        "Worker lock release could not be confirmed."
                    );

                }

            } catch (error) {

                cleanupError = error;

                discardConnection = true;

            }

        }


        client.removeListener(
            "error",
            onConnectionError
        );


        // Passing true destroys an unsafe connection.

        client.release(discardConnection);

    }


    if (operationError) {

        throw operationError;

    }

    if (connectionLost) {

        throw new Error(
            "Worker execution lock connection was lost."
        );

    }


    if (cleanupError) {

        throw cleanupError;

    }


    return result;

}


// ==================================================
// 3. PUBLIC EXPORTS
// ==================================================

module.exports = Object.freeze({

    WORKER_LOCK_NAMESPACE,

    WORKER_LOCK_KEYS,

    withWorkerExecutionLock

});