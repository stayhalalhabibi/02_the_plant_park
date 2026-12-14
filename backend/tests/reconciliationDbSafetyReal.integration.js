
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
    RECOVERY_DATABASE,
    validateReconciliationEnvironment,
    verifyReconciliationConnection,
    createReconciliationPool
} = require("../utils/reconciliationDbSafety");


// ==================================================
// 1. EXPLICIT INTEGRATION APPROVAL
// ==================================================

const ENABLED =
    process.env.RUN_RECONCILIATION_INTEGRATION === "yes";


// ==================================================
// 2. REAL DATABASE SAFETY TESTS
// ==================================================

test(
    "Real reconciliation database safety verification",
    { skip: !ENABLED },

    async t => {

        validateReconciliationEnvironment();

        const pool = createReconciliationPool();

        try {

            // ======================================
            // DR01: ACTUAL DATABASE IDENTITY
            // ======================================

            await t.test(
                "DR01: connects to exact recovery database",

                async () => {

                    const client = await pool.connect();

                    try {

                        const identity =
                            await verifyReconciliationConnection(
                                client
                            );

                        assert.equal(
                            identity.database,
                            RECOVERY_DATABASE.database
                        );

                        assert.equal(
                            identity.host,
                            "127.0.0.1"
                        );

                        assert.equal(
                            identity.port,
                            5432
                        );

                        assert.equal(
                            identity.user,
                            "postgres"
                        );

                        assert.equal(
                            Math.floor(
                                identity.serverVersion / 10000
                            ),
                            18
                        );

                    } finally {

                        client.release();
                    }
                }
            );


            // ======================================
            // DR02: VERIFY MULTIPLE CONNECTIONS
            // ======================================

            await t.test(
                "DR02: verifies multiple checked-out connections",

                async () => {

                    const clients = [];

                    try {

                        for (let i = 0; i < 3; i++) {

                            clients.push(
                                await pool.connect()
                            );
                        }

                        const backendIds = new Set();

                        for (const client of clients) {

                            const identity =
                                await verifyReconciliationConnection(
                                    client
                                );

                            assert.equal(
                                identity.database,
                                RECOVERY_DATABASE.database
                            );

                            const result = await client.query(
                                "SELECT pg_backend_pid() AS pid"
                            );

                            backendIds.add(
                                result.rows[0].pid
                            );
                        }

                        assert.equal(
                            backendIds.size,
                            3
                        );

                    } finally {

                        for (const client of clients) {

                            client.release();
                        }
                    }
                }
            );


            // ======================================
            // DR03: DIRECT POOL QUERY PROTECTION
            // ======================================

            await t.test(
                "DR03: prohibits unverified direct queries",

                async () => {

                    await assert.rejects(

                        () => pool.query("SELECT 1"),

                        {
                            code:
                                "DIRECT_POOL_QUERY_FORBIDDEN"
                        }
                    );
                }
            );


            // ======================================
            // DR04: ENVIRONMENT REVALIDATION
            // ======================================

            await t.test(
                "DR04: rejects revoked integration approval",

                async () => {

                    const previous =
                        process.env.RUN_RECONCILIATION_INTEGRATION;

                    try {

                        process.env.RUN_RECONCILIATION_INTEGRATION =
                            "no";

                        await assert.rejects(

                            () => pool.connect(),

                            {
                                code:
                                    "RECONCILIATION_NOT_ENABLED"
                            }
                        );

                    } finally {

                        process.env.RUN_RECONCILIATION_INTEGRATION =
                            previous;
                    }
                }
            );


            // ======================================
            // DR05: READ-ONLY BASELINE VERIFICATION
            // ======================================

            await t.test(
                "DR05: verifies historical recovery fixtures",

                async () => {

                    const client = await pool.connect();

                    let started = false;
                    let discard = false;

                    try {

                        await client.query(
                            `
                            BEGIN TRANSACTION
                            ISOLATION LEVEL REPEATABLE READ
                            READ ONLY
                            `
                        );

                        started = true;

                        const result = await client.query(
                            `
                            SELECT
                                (
                                    SELECT COUNT(*)
                                    FROM public.users
                                ) AS users,

                                (
                                    SELECT COUNT(*)
                                    FROM public.plants
                                ) AS plants,

                                (
                                    SELECT COUNT(*)
                                    FROM public.orders
                                ) AS orders,

                                (
                                    SELECT COUNT(*)
                                    FROM public.order_items
                                ) AS order_items,

                                (
                                    SELECT COUNT(*)
                                    FROM public.cart_items
                                ) AS cart_items,

                                (
                                    SELECT COUNT(*)
                                    FROM public.payment_attempts
                                ) AS payment_attempts,

                                (
                                    SELECT COUNT(*)
                                    FROM public.payment_transactions
                                ) AS payment_transactions,

                                (
                                    SELECT COUNT(*)
                                    FROM public.order_fulfillments
                                ) AS order_fulfillments,

                                (
                                    SELECT COUNT(*)
                                    FROM public.payment_webhook_events
                                ) AS payment_webhook_events,

                                (
                                    SELECT COALESCE(
                                        SUM(reserved_stock),
                                        0
                                    )
                                    FROM public.plants
                                ) AS reserved_stock
                            `
                        );

                        const row = result.rows[0];

                        const expected = {

                            users: 2,

                            plants: 3,

                            orders: 7,

                            order_items: 7,

                            cart_items: 2,

                            payment_attempts: 7,

                            payment_transactions: 6,

                            order_fulfillments: 6,

                            payment_webhook_events: 0,

                            reserved_stock: 1
                        };

                        for (
                            const [key, value]
                            of Object.entries(expected)
                        ) {

                            assert.equal(
                                Number(row[key]),
                                value,
                                `Unexpected baseline: ${key}`
                            );
                        }

                        await client.query("ROLLBACK");

                        started = false;

                    } finally {

                        if (started) {

                            try {

                                await client.query("ROLLBACK");

                            } catch {

                                discard = true;
                            }
                        }

                        client.release(discard);
                    }
                }
            );


            // ======================================
            // DR06: UNRESOLVED PAYMENT ATTEMPT
            // ======================================

            await t.test(
                "DR06: preserves historical unresolved attempt",

                async () => {

                    const client = await pool.connect();

                    try {

                        const result = await client.query(
                            `
                            SELECT
                                o.id AS order_id,

                                o.status AS order_status,

                                o.payment_status,

                                o.reservation_status,

                                o.inventory_deducted,

                                a.id AS attempt_id,

                                a.state AS attempt_state,

                                a.amount_paise,

                                a.currency,

                                a.razorpay_order_id,

                                a.provider_linked_at

                            FROM public.orders AS o

                            JOIN public.payment_attempts AS a
                                ON a.order_id = o.id

                            WHERE o.id = $1
                              AND a.id = $2
                            `,
                            [391, "142"]
                        );

                        assert.equal(
                            result.rows.length,
                            1
                        );

                        const row = result.rows[0];

                        assert.equal(
                            Number(row.order_id),
                            391
                        );

                        assert.equal(
                            String(row.attempt_id),
                            "142"
                        );

                        assert.equal(
                            row.order_status,
                            "pending"
                        );

                        assert.equal(
                            row.payment_status,
                            "pending"
                        );

                        assert.equal(
                            row.reservation_status,
                            "active"
                        );

                        assert.equal(
                            row.inventory_deducted,
                            false
                        );

                        assert.equal(
                            row.attempt_state,
                            "creating"
                        );

                        assert.equal(
                            Number(row.amount_paise),
                            54800
                        );

                        assert.equal(
                            row.currency,
                            "INR"
                        );

                        assert.equal(
                            row.razorpay_order_id,
                            null
                        );

                        assert.equal(
                            row.provider_linked_at,
                            null
                        );

                    } finally {

                        client.release();
                    }
                }
            );

        } finally {

            await pool.end();
        }
    }
);
