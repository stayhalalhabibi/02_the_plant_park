"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const {
    setTimeout: delay
} = require("node:timers/promises");

const {
    createFulfillmentPool
} = require("../utils/fulfillmentDbSafety");

const {
    preparePaymentAttempt
} = require("../utils/paymentAttempts");

const {
    expireOrder
} = require("../utils/orderCancellation");

const {
    reserveInventory,
    assertReservationConsistency
} = require("../utils/inventoryReservation");

const ORDER_ID = 391;
const CUSTOMER_ID = 1;

const EXPECTED_HASH =
    "42b7e6c5efd040e7000f86021066ad352d07cb4387596c0c95d4360b9f81abe4";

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
// 1. DATABASE SAFETY
// ==================================================

async function verifyIdentity(client) {

    const result = await client.query(`
        SELECT
            current_database() AS database_name,
            host(inet_server_addr()) AS host,
            inet_server_port() AS port
    `);

    assert.deepEqual(result.rows[0], {
        database_name: "plant_park_fulfillment_test",
        host: "127.0.0.1",
        port: 5432
    });
}

// ==================================================
// 2. SNAPSHOT
// ==================================================

async function snapshot(client) {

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

    return {
        data,
        hash: crypto
            .createHash("sha256")
            .update(JSON.stringify(data))
            .digest("hex")
    };
}

// ==================================================
// 3. TRANSACTION HELPER
// ==================================================

async function transaction(pool, operation, readOnly = false) {

    const client = await pool.connect();

    let discard = false;

    try {

        await verifyIdentity(client);

        await client.query(
            readOnly
                ? "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"
                : "BEGIN"
        );

        await client.query(
            "SET LOCAL lock_timeout = '5s'"
        );

        await client.query(
            "SET LOCAL statement_timeout = '15s'"
        );

        const result = await operation(client);

        await client.query("COMMIT");

        return result;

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
// 4. INVENTORY VALIDATION
// ==================================================

async function verifyInventory(client, reserved) {

    const result = await client.query(`
        SELECT
            stock,
            reserved_stock,
            stock - reserved_stock AS available_stock
        FROM public.plants
        WHERE id = 1
    `);

    assert.deepEqual(result.rows[0], {
        stock: 1,
        reserved_stock: reserved,
        available_stock: 1 - reserved
    });

    await assertReservationConsistency(client);
}

// ==================================================
// 5. PREPARE SYNTHETIC FIXTURE
// ==================================================

async function prepareFixture(pool) {

    return transaction(pool, async client => {

        await client.query(`
            SELECT pg_advisory_xact_lock(90211, $1)
        `, [CUSTOMER_ID]);

        const before = await snapshot(client);

        assert.equal(before.hash, EXPECTED_HASH);

        await verifyInventory(client, 0);

        const order = await client.query(`
            SELECT *
            FROM public.orders
            WHERE id = $1
              AND user_id = $2
            FOR UPDATE
        `, [ORDER_ID, CUSTOMER_ID]);

        assert.equal(order.rowCount, 1);

        assert.equal(order.rows[0].status, "expired");

        assert.equal(
            order.rows[0].reservation_status,
            "released"
        );

        assert.equal(
            order.rows[0].payment_status,
            "pending"
        );

        assert.equal(
            order.rows[0].inventory_deducted,
            false
        );

        assert.equal(
            order.rows[0].idempotency_key,
            "tpp_last_plant_customer_A"
        );

        const attempts = await client.query(`
            SELECT id
            FROM public.payment_attempts
            WHERE order_id = $1
        `, [ORDER_ID]);

        assert.equal(attempts.rowCount, 0);

        const items = await client.query(`
            SELECT plant_id, quantity
            FROM public.order_items
            WHERE order_id = $1
        `, [ORDER_ID]);

        assert.deepEqual(items.rows, [{
            plant_id: 1,
            quantity: 1
        }]);

        await reserveInventory(client, items.rows);

        const updated = await client.query(`
            UPDATE public.orders
            SET
                status = 'pending',
                reservation_status = 'active',
                reserved_at = clock_timestamp(),
                reservation_expires_at =
                    clock_timestamp() + INTERVAL '15 minutes',
                reservation_released_at = NULL
            WHERE id = $1
              AND status = 'expired'
              AND reservation_status = 'released'
            RETURNING id
        `, [ORDER_ID]);

        assert.equal(updated.rowCount, 1);

        await verifyInventory(client, 1);

        return before;
    });
}

// ==================================================
// 6. OBSERVE ACTUAL DATABASE LOCK CONTENTION
// ==================================================

async function waitForBlockedPayment(
    blocker,
    blockerPid
) {

    const deadline = performance.now() + 2000;

    while (performance.now() < deadline) {

        const result = await blocker.query(`
            SELECT pid
            FROM pg_stat_activity
            WHERE datname = current_database()
              AND pid <> $1
              AND $1::integer = ANY(
                  pg_blocking_pids(pid)
              )
        `, [blockerPid]);

        if (result.rowCount > 0) {

            return result.rows[0].pid;
        }

        await delay(25);
    }

    throw new Error(
        "Payment transaction was not observed waiting for the lock."
    );
}

// ==================================================
// 7. EXPIRATION BOUNDARY TEST
// ==================================================

async function testBoundary(pool) {

    const blocker = await pool.connect();

    let pendingPayment;
    let transactionOpen = false;
    let discard = false;

    try {

        await verifyIdentity(blocker);

        await blocker.query("BEGIN");

        transactionOpen = true;

        await blocker.query(
            "SET LOCAL statement_timeout = '10s'"
        );

        const pid = await blocker.query(`
            SELECT pg_backend_pid() AS pid
        `);

        const blockerPid = pid.rows[0].pid;

        // Hold the order lock and establish a short
        // synthetic expiration deadline.

        const locked = await blocker.query(`
            UPDATE public.orders
            SET reservation_expires_at =
                clock_timestamp() + INTERVAL '3 seconds'
            WHERE id = $1
              AND user_id = $2
              AND status = 'pending'
              AND reservation_status = 'active'
            RETURNING id
        `, [ORDER_ID, CUSTOMER_ID]);

        assert.equal(locked.rowCount, 1);

        const validity = await blocker.query(`
            SELECT
                reservation_expires_at >
                    clock_timestamp() AS valid
            FROM public.orders
            WHERE id = $1
        `, [ORDER_ID]);

        assert.equal(validity.rows[0].valid, true);

        console.log(
            "Reservation valid before payment request: YES"
        );

        // Attach rejection handling immediately.

        pendingPayment = preparePaymentAttempt(
            pool,
            CUSTOMER_ID,
            ORDER_ID
        ).then(
            value => ({
                status: "fulfilled",
                value
            }),
            reason => ({
                status: "rejected",
                reason
            })
        );

        const waitingPid = await waitForBlockedPayment(
            blocker,
            blockerPid
        );

        assert.notEqual(waitingPid, blockerPid);

        console.log(
            "Actual PostgreSQL lock contention: VERIFIED"
        );

        console.log("Blocking backend PID:", blockerPid);
        console.log("Waiting backend PID:", waitingPid);

        // Keep the lock until the database clock
        // confirms that the deadline has passed.

        const wait = await blocker.query(`
            SELECT pg_sleep(
                GREATEST(
                    0,
                    EXTRACT(
                        EPOCH FROM (
                            reservation_expires_at
                            - clock_timestamp()
                        )
                    )
                )::double precision + 0.1
            )
            FROM public.orders
            WHERE id = $1
        `, [ORDER_ID]);

        assert.equal(wait.rowCount, 1);

        const expired = await blocker.query(`
            SELECT
                reservation_expires_at <=
                    clock_timestamp() AS expired
            FROM public.orders
            WHERE id = $1
        `, [ORDER_ID]);

        assert.equal(expired.rows[0].expired, true);

        console.log(
            "Deadline passed while payment was blocked: YES"
        );

        await blocker.query("COMMIT");

        transactionOpen = false;

        const result = await pendingPayment;

        assert.equal(result.status, "rejected");

        assert.equal(
            result.reason.code,
            "RESERVATION_EXPIRED"
        );

        console.log(
            "Payment eligibility revalidated: PASSED"
        );

        console.log(
            "Payment rejection: RESERVATION_EXPIRED"
        );

    } finally {

        if (transactionOpen) {

            try {
                await blocker.query("ROLLBACK");
            } catch {
                discard = true;
            }
        }

        blocker.release(discard);

        if (pendingPayment) {
            await pendingPayment;
        }
    }
}

// ==================================================
// 8. VERIFY NO PAYMENT ATTEMPT WAS CREATED
// ==================================================

async function verifyRejectedPayment(pool) {

    await transaction(pool, async client => {

        const attempts = await client.query(`
            SELECT id
            FROM public.payment_attempts
            WHERE order_id = $1
        `, [ORDER_ID]);

        assert.equal(attempts.rowCount, 0);

        await verifyInventory(client, 1);

        const order = await client.query(`
            SELECT
                status,
                reservation_status,
                payment_status,
                inventory_deducted
            FROM public.orders
            WHERE id = $1
        `, [ORDER_ID]);

        assert.deepEqual(order.rows[0], {
            status: "pending",
            reservation_status: "active",
            payment_status: "pending",
            inventory_deducted: false
        });

    }, true);
}

// ==================================================
// 9. FINAL DATABASE AUDIT
// ==================================================

async function finalAudit(pool, before) {

    return transaction(pool, async client => {

        await verifyInventory(client, 0);

        const order = await client.query(`
            SELECT
                status,
                reservation_status,
                payment_status,
                inventory_deducted
            FROM public.orders
            WHERE id = $1
        `, [ORDER_ID]);

        assert.deepEqual(order.rows[0], {
            status: "expired",
            reservation_status: "released",
            payment_status: "pending",
            inventory_deducted: false
        });

        const after = await snapshot(client);

        for (const table of TABLES) {

            if (table === "orders") continue;

            assert.deepEqual(
                after.data[table],
                before.data[table],
                `Unexpected change in ${table}`
            );
        }

        const unrelated = data =>
            data.orders
                .map(JSON.parse)
                .filter(row => row.id !== ORDER_ID);

        assert.deepEqual(
            unrelated(after.data),
            unrelated(before.data)
        );

        assert.equal(
            after.data.orders.length,
            before.data.orders.length
        );

        assert.equal(
            after.data.order_fulfillments.length,
            6
        );

        const total = after.data.order_fulfillments
            .map(JSON.parse)
            .reduce(
                (sum, row) =>
                    sum + BigInt(row.amount_paise),
                0n
            );

        assert.equal(total, 513700n);

        return after;

    }, true);
}

// ==================================================
// 10. MAIN
// ==================================================

async function main() {

    assert.equal(
        process.env.FULFILLMENT_EXPIRY_APPROVAL,
        "TEST_PAYMENT_EXPIRY_BOUNDARY"
    );

    const pool = createFulfillmentPool();

    try {

        console.log("\n===== BASELINE PREFLIGHT =====");

        const before = await prepareFixture(pool);

        console.log("Synthetic fixture: COMMITTED");

        console.log("\n===== EXPIRATION BOUNDARY =====");

        await testBoundary(pool);

        console.log("\n===== PAYMENT EVIDENCE AUDIT =====");

        await verifyRejectedPayment(pool);

        console.log("New payment attempts: NONE");

        console.log("\n===== RELEASE EXPIRED RESERVATION =====");

        const release = await expireOrder(
            pool,
            CUSTOMER_ID,
            ORDER_ID
        );

        assert.equal(release.expired, true);
        assert.equal(release.replayed, false);

        const final = await finalAudit(pool, before);

        console.log("\n===== POST-RELEASE REPLAY =====");

        for (let i = 0; i < 10; i++) {

            const replay = await expireOrder(
                pool,
                CUSTOMER_ID,
                ORDER_ID
            );

            assert.equal(replay.expired, true);
            assert.equal(replay.replayed, true);

            await assert.rejects(
                () => preparePaymentAttempt(
                    pool,
                    CUSTOMER_ID,
                    ORDER_ID
                ),
                {
                    code: "ORDER_NOT_PAYABLE"
                }
            );
        }

        const replayAudit = await finalAudit(
            pool,
            before
        );

        assert.equal(replayAudit.hash, final.hash);

        console.log("\n===== PHASE I.2.E.4.C PASSED =====");

        console.log("Actual row-lock contention: VERIFIED");
        console.log("Deadline crossed while blocked: VERIFIED");
        console.log("Payment eligibility revalidation: PASSED");
        console.log("New payment attempts: 0");
        console.log("Original inventory release: 1");
        console.log("Expiry replays: 10/10");
        console.log("Post-release payment rejections: 10/10");
        console.log("Duplicate inventory release: NONE");
        console.log("Physical stock: 1");
        console.log("Reserved stock: 0");
        console.log("Available stock: 1");
        console.log("Existing fulfillments: 6");
        console.log("Financial total: INR 5137");
        console.log("Other 17 tables: UNCHANGED");
        console.log("Unrelated orders: UNCHANGED");

        console.log(
            "FINAL_BASELINE_SHA256=" + final.hash
        );

        console.log("Actual Razorpay requests: NONE");
        console.log("Production changes: NONE");

    } finally {

        await pool.end();
    }
}

main().catch(error => {

    console.error(
        "Boundary test stopped:",
        error.code || error.name,
        error.message
    );

    console.error(
        "Inspect synthetic database state before retrying."
    );

    process.exitCode = 1;
});