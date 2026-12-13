"use strict";

const assert = require("node:assert/strict");

const {
    createBoundaryPool,
    verifyBoundaryDatabase
} = require("../utils/boundaryDbSafety");

let passed = 0;

function pass(message) {

    passed++;

    console.log(`PASS ${passed}: ${message}`);
}

async function main() {

    const pool = createBoundaryPool();

    let first;
    let second;

    let transactionOpen = false;
    let discard = false;

    try {

        // ==========================================
        // B31: DATABASE IDENTITY
        // ==========================================

        first = await pool.connect();

        const identity =
            await verifyBoundaryDatabase(first);

        assert.equal(
            identity.database_name,
            "plant_park_boundary_test"
        );

        pass("Actual database identity");

        // ==========================================
        // B32: HOST AND PORT
        // ==========================================

        assert.equal(identity.host, "127.0.0.1");
        assert.equal(identity.port, 5432);

        pass("Local host and port");

        // ==========================================
        // B33: USER IDENTITY
        // ==========================================

        assert.equal(
            identity.session_user,
            "postgres"
        );

        assert.equal(
            identity.current_user,
            "postgres"
        );

        pass("PostgreSQL user identity");

        // ==========================================
        // B34: INDEPENDENT CONNECTIONS
        // ==========================================

        second = await pool.connect();

        await verifyBoundaryDatabase(second);

        const a = await first.query(
            "SELECT pg_backend_pid() AS pid"
        );

        const b = await second.query(
            "SELECT pg_backend_pid() AS pid"
        );

        assert.notEqual(
            a.rows[0].pid,
            b.rows[0].pid
        );

        console.log(
            "Connection A PID:",
            a.rows[0].pid
        );

        console.log(
            "Connection B PID:",
            b.rows[0].pid
        );

        pass("Independent PostgreSQL connections");

        second.release();
        second = null;

        // ==========================================
        // B35: READ-ONLY TRANSACTION
        // ==========================================

        await first.query(`
            BEGIN ISOLATION LEVEL
            REPEATABLE READ READ ONLY
        `);

        transactionOpen = true;

        const mode = await first.query(`
            SHOW transaction_read_only
        `);

        assert.equal(
            mode.rows[0].transaction_read_only,
            "on"
        );

        pass("Read-only transaction");

        // ==========================================
        // B36: TABLE COUNT
        // ==========================================

        const tables = await first.query(`
            SELECT COUNT(*)::integer AS count
            FROM information_schema.tables
            WHERE table_schema = 'public'
              AND table_type = 'BASE TABLE'
        `);

        assert.equal(tables.rows[0].count, 18);

        pass("All 18 restored tables");

        // ==========================================
        // B37: PAYMENT EVIDENCE
        // ==========================================

        const attempt = await first.query(`
            SELECT
                id::text AS id,
                order_id,
                state,
                amount_paise::text AS amount,
                currency,
                razorpay_order_id,
                provider_linked_at
            FROM public.payment_attempts
            WHERE id = 142
        `);

        assert.equal(attempt.rowCount, 1);

        assert.deepEqual(attempt.rows[0], {

            id: "142",

            order_id: 391,

            state: "creating",

            amount: "54800",

            currency: "INR",

            razorpay_order_id: null,

            provider_linked_at: null

        });

        const evidence = await first.query(`
            SELECT
                (
                    SELECT COUNT(*)::integer
                    FROM public.payment_transactions
                    WHERE payment_attempt_id = 142
                ) AS transactions,

                (
                    SELECT COUNT(*)::integer
                    FROM public.order_fulfillments
                    WHERE order_id = 391
                ) AS fulfillments
        `);

        assert.deepEqual(evidence.rows[0], {

            transactions: 0,

            fulfillments: 0

        });

        pass("Payment attempt 142 preserved");

        // ==========================================
        // B38: INVENTORY CONSISTENCY
        // ==========================================

        const inventory = await first.query(`
            WITH expected AS (

                SELECT
                    oi.plant_id,
                    SUM(oi.quantity) AS reserved

                FROM public.order_items oi

                JOIN public.orders o
                    ON o.id = oi.order_id

                WHERE o.reservation_status = 'active'

                GROUP BY oi.plant_id
            )

            SELECT
                p.id,
                p.stock,
                p.reserved_stock,
                p.stock - p.reserved_stock
                    AS available_stock,

                (
                    p.reserved_stock =
                    COALESCE(e.reserved, 0)

                    AND p.reserved_stock >= 0

                    AND p.stock >= p.reserved_stock
                ) AS consistent

            FROM public.plants p

            LEFT JOIN expected e
                ON e.plant_id = p.id

            ORDER BY p.id
        `);

        assert.equal(inventory.rowCount, 3);

        assert.ok(
            inventory.rows.every(
                row => row.consistent === true
            )
        );

        assert.deepEqual(inventory.rows[0], {

            id: 1,

            stock: 1,

            reserved_stock: 1,

            available_stock: 0,

            consistent: true

        });

        console.table(inventory.rows);

        pass("Inventory consistency");

        // ==========================================
        // B39: FINANCIAL CONSISTENCY
        // ==========================================

        const finance = await first.query(`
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

        pass("Financial consistency: INR 5137");

        await first.query("ROLLBACK");

        transactionOpen = false;

        first.release();
        first = null;

        // ==========================================
        // B40: RUNTIME ENVIRONMENT PROTECTION
        // ==========================================

        const previous = process.env.NODE_ENV;

        try {

            process.env.NODE_ENV = "production";

            await assert.rejects(

                () => pool.connect(),

                {
                    code: "UNSAFE_NODE_ENV"
                }
            );

            await assert.rejects(

                () => pool.query("SELECT 1"),

                {
                    code: "UNSAFE_NODE_ENV"
                }
            );

        } finally {

            process.env.NODE_ENV = previous;
        }

        // Verify recovery after restoring test mode.

        const recovery = await pool.query(`
            SELECT current_database() AS database_name
        `);

        assert.equal(

            recovery.rows[0].database_name,

            "plant_park_boundary_test"
        );

        pass("Runtime environment protection");

        assert.equal(passed, 10);

        console.log(
            "\n===== PHASE I.2.E.4.C.5.B PASSED ====="
        );

        console.log("Real database tests: 10/10");
        console.log("Independent connections: VERIFIED");
        console.log("Database identity: VERIFIED");
        console.log("Runtime safety guard: VERIFIED");
        console.log("Restored tables: 18");
        console.log("Payment attempt 142: PRESERVED");
        console.log("Inventory consistency: PASSED");
        console.log("Financial total: INR 5137");
        console.log("Database mutations: NONE");
        console.log("Actual Razorpay requests: NONE");
        console.log("Production changes: NONE");

    } finally {

        if (second) {

            second.release();
        }

        if (first) {

            if (transactionOpen) {

                try {

                    await first.query("ROLLBACK");

                } catch {

                    discard = true;
                }
            }

            first.release(discard);
        }

        await pool.end();
    }
}

main().catch(error => {

    console.error(

        "Boundary database verification failed:",

        error.code || error.name,

        error.message
    );

    process.exitCode = 1;
});