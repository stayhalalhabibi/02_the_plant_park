"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const {
    setTimeout: sleep
} = require("node:timers/promises");

const {
    createBoundaryPool
} = require("../utils/boundaryDbSafety");

const {
    preparePaymentAttempt
} = require("../utils/paymentAttempts");

const {
    expireOrder
} = require("../utils/orderCancellation");

const {
    assertReservationConsistency
} = require("../utils/inventoryReservation");

// ==================================================
// 1. CONFIGURATION
// ==================================================

const ORDER_ID = 392;
const PLANT_ID = 17;

const TABLES = [
    "users",
    "categories",
    "plants",
    "orders",
    "order_items",
    "cart_items",
    "favorites",
    "payment_attempts",
    "payment_transactions",
    "payment_webhook_events",
    "order_fulfillments",
    "admins",
    "admin_audit_logs",
    "admin_auth_verifications",
    "admin_invitations",
    "admin_permission_assignments",
    "admin_permissions",
    "auth_verifications"
];

// ==================================================
// 2. READ-ONLY SNAPSHOT
// ==================================================

async function snapshot(pool) {

    const client = await pool.connect();

    let discard = false;

    try {

        await client.query(`
            BEGIN ISOLATION LEVEL
            REPEATABLE READ READ ONLY
        `);

        const data = {};

        for (const table of TABLES) {

            const result = await client.query(`
                SELECT to_jsonb(t)::text AS record
                FROM public.${table} t
                ORDER BY to_jsonb(t)::text
            `);

            data[table] = result.rows.map(
                row => row.record
            );
        }

        await client.query("ROLLBACK");

        return {

            data,

            hash: crypto
                .createHash("sha256")
                .update(JSON.stringify(data))
                .digest("hex")

        };

    } catch (error) {

        try {
            await client.query("ROLLBACK");
        } catch {
            discard = true;
        }

        throw error;

    } finally {

        client.release(discard);
    }
}

// ==================================================
// 3. FIXTURE PREFLIGHT
// ==================================================

async function preflight(pool) {

    const client = await pool.connect();

    try {

        const order = await client.query(`
            SELECT o.*
            FROM public.orders o
            JOIN public.users u
                ON u.id = o.user_id
            WHERE o.id = $1
              AND u.email =
                  'boundary-customer@example.test'
        `, [ORDER_ID]);

        assert.equal(order.rowCount, 1);

        const row = order.rows[0];

        assert.equal(row.status, "pending");
        assert.equal(row.payment_status, "pending");
        assert.equal(row.reservation_status, "active");
        assert.equal(row.inventory_deducted, false);
        assert.equal(row.total_amount, "998.00");

        const plant = await client.query(`
            SELECT stock, reserved_stock, is_active
            FROM public.plants
            WHERE id = $1
        `, [PLANT_ID]);

        assert.deepEqual(plant.rows, [{

            stock: 10,
            reserved_stock: 2,
            is_active: true

        }]);

        const items = await client.query(`
            SELECT plant_id, quantity
            FROM public.order_items
            WHERE order_id = $1
        `, [ORDER_ID]);

        assert.deepEqual(items.rows, [{

            plant_id: PLANT_ID,
            quantity: 2

        }]);

        const attempts = await client.query(`
            SELECT id
            FROM public.payment_attempts
            WHERE order_id = $1
        `, [ORDER_ID]);

        assert.equal(attempts.rowCount, 0);

        const preserved = await client.query(`
            SELECT id
            FROM public.payment_attempts
            WHERE id = 142
              AND order_id = 391
              AND state = 'creating'
              AND razorpay_order_id IS NULL
        `);

        assert.equal(preserved.rowCount, 1);

        await assertReservationConsistency(client);

        return row.user_id;

    } finally {

        client.release();
    }
}

// ==================================================
// 4. ESTABLISH CONTROLLED DEADLINE
// ==================================================

async function establishDeadline(pool, customerId) {

    const result = await pool.query(`
        UPDATE public.orders

        SET reserved_at =
                clock_timestamp() - interval '1 second',

            reservation_expires_at =
                clock_timestamp() + interval '3 seconds'

        WHERE id = $1
          AND user_id = $2
          AND status = 'pending'
          AND payment_status = 'pending'
          AND reservation_status = 'active'
          AND inventory_deducted = FALSE

          AND NOT EXISTS (
              SELECT 1
              FROM public.payment_attempts a
              WHERE a.order_id = $1
          )

        RETURNING reservation_expires_at
    `, [ORDER_ID, customerId]);

    assert.equal(result.rowCount, 1);

    console.log(
        "Controlled deadline:",
        result.rows[0].reservation_expires_at
    );
}

// ==================================================
// 5. REAL POSTGRESQL LOCK CONTENTION
// ==================================================

async function testBoundary(pool, customerId) {

    let holder;
    let monitor;
    let paymentPromise;

    let transactionOpen = false;
    let discard = false;

    let paymentPid = null;

    try {

        holder = await pool.connect();
        monitor = await pool.connect();

        const holderIdentity = await holder.query(`
            SELECT pg_backend_pid() AS pid
        `);

        const holderPid = holderIdentity.rows[0].pid;

        // Instrument only connection acquisition.
        // The real payment service remains unchanged.

        const paymentPool = {

            async connect() {

                const client = await pool.connect();

                try {

                    const identity = await client.query(`
                        SELECT pg_backend_pid() AS pid
                    `);

                    paymentPid = identity.rows[0].pid;

                    return client;

                } catch (error) {

                    client.release(true);
                    throw error;
                }
            }
        };

        await establishDeadline(pool, customerId);

        await holder.query("BEGIN");

        transactionOpen = true;

        const locked = await holder.query(`
            SELECT id
            FROM public.orders
            WHERE id = $1
            FOR UPDATE
        `, [ORDER_ID]);

        assert.equal(locked.rowCount, 1);

        console.log("Order row lock: ACQUIRED");

        const timing = await monitor.query(`
            SELECT
                reservation_expires_at >
                    clock_timestamp() AS live
            FROM public.orders
            WHERE id = $1
        `, [ORDER_ID]);

        assert.equal(timing.rows[0].live, true);

        // Attach rejection handler immediately.

        paymentPromise = preparePaymentAttempt(
            paymentPool,
            customerId,
            ORDER_ID
        ).then(

            value => ({
                success: true,
                value
            }),

            error => ({
                success: false,
                error
            })
        );

        // Verify actual blocking using PostgreSQL,
        // rather than assuming a JavaScript delay.

        let blocked = false;

        for (let i = 0; i < 60; i++) {

            if (paymentPid !== null) {

                const state = await monitor.query(`
                    SELECT
                        $1::integer = ANY(
                            pg_blocking_pids($2::integer)
                        ) AS blocked,

                        reservation_expires_at >
                            clock_timestamp() AS live

                    FROM public.orders
                    WHERE id = $3
                `, [
                    holderPid,
                    paymentPid,
                    ORDER_ID
                ]);

                if (
                    state.rows[0].blocked &&
                    state.rows[0].live
                ) {

                    blocked = true;
                    break;
                }

                if (!state.rows[0].live) {
                    break;
                }
            }

            await sleep(20);
        }

        assert.equal(
            blocked,
            true,
            "Payment was not observed waiting before expiry."
        );

        console.log("Lock holder PID:", holderPid);
        console.log("Payment connection PID:", paymentPid);

        console.log(
            "Actual pre-expiry lock contention: VERIFIED"
        );

        // Wait until PostgreSQL's clock confirms
        // that the reservation deadline has passed.

        let expired = false;

        for (let i = 0; i < 200; i++) {

            const result = await monitor.query(`
                SELECT
                    reservation_expires_at <=
                        clock_timestamp() AS expired
                FROM public.orders
                WHERE id = $1
            `, [ORDER_ID]);

            if (result.rows[0].expired) {

                expired = true;
                break;
            }

            await sleep(20);
        }

        assert.equal(expired, true);

        const stillBlocked = await monitor.query(`
            SELECT
                $1::integer = ANY(
                    pg_blocking_pids($2::integer)
                ) AS blocked
        `, [holderPid, paymentPid]);

        assert.equal(
            stillBlocked.rows[0].blocked,
            true
        );

        console.log(
            "Deadline crossed while payment blocked: VERIFIED"
        );

        await holder.query("COMMIT");

        transactionOpen = false;

        console.log("Order row lock: RELEASED");

        const outcome = await paymentPromise;

        assert.equal(outcome.success, false);

        assert.equal(
            outcome.error.code,
            "RESERVATION_EXPIRED"
        );

        console.log(
            "Payment rejected:",
            outcome.error.code
        );

        const attempts = await monitor.query(`
            SELECT id
            FROM public.payment_attempts
            WHERE order_id = $1
        `, [ORDER_ID]);

        assert.equal(attempts.rowCount, 0);

        console.log("New payment attempts: 0");

    } finally {

        if (holder && transactionOpen) {

            try {

                await holder.query("ROLLBACK");

            } catch {

                discard = true;
            }
        }

        if (holder) {
            holder.release(discard);
        }

        if (monitor) {
            monitor.release();
        }

        if (paymentPromise) {
            await paymentPromise;
        }
    }
}

// ==================================================
// 6. ATOMIC INVENTORY RELEASE
// ==================================================

async function releaseExpiredOrder(pool, customerId) {

    const result = await expireOrder(
        pool,
        customerId,
        ORDER_ID
    );

    assert.equal(result.expired, true);
    assert.equal(result.replayed, false);

    console.log("Original expiry: PASSED");

    const replays = await Promise.all(

        Array.from(
            { length: 10 },

            () => expireOrder(
                pool,
                customerId,
                ORDER_ID
            )
        )
    );

    assert.ok(

        replays.every(result =>

            result.expired === true &&
            result.replayed === true
        )
    );

    console.log("Expiry replays: 10/10");
}

// ==================================================
// 7. FINAL STATE AUDIT
// ==================================================

async function finalAudit(pool) {

    const client = await pool.connect();

    try {

        const order = await client.query(`
            SELECT
                status,
                payment_status,
                reservation_status,
                inventory_deducted,
                reservation_released_at IS NOT NULL
                    AS released
            FROM public.orders
            WHERE id = $1
        `, [ORDER_ID]);

        assert.deepEqual(order.rows, [{

            status: "expired",
            payment_status: "pending",
            reservation_status: "released",
            inventory_deducted: false,
            released: true

        }]);

        const plant = await client.query(`
            SELECT
                stock,
                reserved_stock,
                stock - reserved_stock AS available
            FROM public.plants
            WHERE id = $1
        `, [PLANT_ID]);

        assert.deepEqual(plant.rows, [{

            stock: 10,
            reserved_stock: 0,
            available: 10

        }]);

        const attempts = await client.query(`
            SELECT id
            FROM public.payment_attempts
            WHERE order_id = $1
        `, [ORDER_ID]);

        assert.equal(attempts.rowCount, 0);

        const finance = await client.query(`
            SELECT
                COUNT(*)::integer AS count,
                SUM(amount_paise)::text AS total
            FROM public.order_fulfillments
        `);

        assert.equal(finance.rows[0].count, 6);

        assert.equal(
            BigInt(finance.rows[0].total),
            513700n
        );

        await assertReservationConsistency(client);

    } finally {

        client.release();
    }
}

// ==================================================
// 8. VERIFY UNRELATED RECORDS
// ==================================================

function verifyIsolation(before, after) {

    for (const table of TABLES) {

        if (table === "orders" || table === "plants") {

            const targetId = table === "orders"
                ? ORDER_ID
                : PLANT_ID;

            const original = before.data[table].filter(
                record => JSON.parse(record).id !== targetId
            );

            const current = after.data[table].filter(
                record => JSON.parse(record).id !== targetId
            );

            assert.deepEqual(
                current,
                original,
                `Unrelated ${table} changed`
            );

            assert.equal(
                after.data[table].length,
                before.data[table].length
            );

        } else {

            assert.deepEqual(

                after.data[table],

                before.data[table],

                `Unexpected changes in ${table}`
            );
        }
    }
}

// ==================================================
// 9. MAIN
// ==================================================

async function main() {

    assert.equal(

        process.env.BOUNDARY_LOCK_APPROVAL,

        "TEST_INDEPENDENT_BOUNDARY_LOCK"
    );

    const pool = createBoundaryPool();

    try {

        console.log("\n===== BASELINE PREFLIGHT =====");

        const customerId = await preflight(pool);

        const before = await snapshot(pool);

        console.log("Customer ID:", customerId);
        console.log("Initial SHA256:", before.hash);

        console.log("\n===== ROW LOCK BOUNDARY TEST =====");

        await testBoundary(pool, customerId);

        console.log("\n===== ATOMIC EXPIRY =====");

        await releaseExpiredOrder(pool, customerId);

        console.log("\n===== FINAL AUDIT =====");

        await finalAudit(pool);

        const after = await snapshot(pool);

        verifyIsolation(before, after);

        console.log(
            "\n===== PHASE I.2.E.4.C.7.B PASSED ====="
        );

        console.log("Pre-expiry payment blocking: VERIFIED");

        console.log("Post-deadline rejection: PASSED");

        console.log("New payment attempts: 0");

        console.log("Original expiry: 1");

        console.log("Idempotent expiry replays: 10/10");

        console.log("Duplicate inventory release: NONE");

        console.log("Physical stock: 10");

        console.log("Reserved stock: 0");

        console.log("Available stock: 10");

        console.log("Existing order 391: UNCHANGED");

        console.log("Payment attempt 142: UNCHANGED");

        console.log("Other 16 tables: UNCHANGED");

        console.log("Unrelated orders and plants: UNCHANGED");

        console.log("Existing fulfillments: 6");

        console.log("Financial total: INR 5137");

        console.log(
            "FINAL_BASELINE_SHA256=" + after.hash
        );

        console.log("Actual Razorpay requests: NONE");

        console.log("Production changes: NONE");

    } finally {

        await pool.end();
    }
}

main().catch(error => {

    console.error(

        "Boundary concurrency test stopped:",

        error.code || error.name,

        error.message
    );

    console.error(
        "Inspect committed synthetic state before retrying."
    );

    process.exitCode = 1;
});