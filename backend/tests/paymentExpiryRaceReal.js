"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const {
    createFulfillmentPool
} = require("../utils/fulfillmentDbSafety");

const {
    preparePaymentAttempt
} = require("../utils/paymentAttempts");

const {
    expireOrder,
    cancelOrder
} = require("../utils/orderCancellation");

const {
    reserveInventory,
    assertReservationConsistency
} = require("../utils/inventoryReservation");

const ORDER_ID = 391;
const CUSTOMER_ID = 1;
const PLANT_ID = 1;

const EXPECTED_HASH =
    "fcb9bad2204c6efe0a971f65e38b49919dd88f6b86e8cc4b34375364ffd72479";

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
// 2. TRANSACTION HELPER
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
// 3. DATABASE SNAPSHOT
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
// 4. INVENTORY AUDIT
// ==================================================

async function verifyInventory(client, reserved) {

    const result = await client.query(`
        SELECT
            stock,
            reserved_stock,
            stock - reserved_stock AS available_stock
        FROM public.plants
        WHERE id = $1
    `, [PLANT_ID]);

    assert.deepEqual(result.rows[0], {
        stock: 1,
        reserved_stock: reserved,
        available_stock: 1 - reserved
    });

    await assertReservationConsistency(client);
}

// ==================================================
// 5. READ-ONLY BASELINE
// ==================================================

async function readBaseline(pool) {

    return transaction(pool, async client => {

        const before = await snapshot(client);

        assert.equal(before.hash, EXPECTED_HASH);

        await verifyInventory(client, 0);

        assert.equal(
            before.data.order_fulfillments.length,
            6
        );

        const order = await client.query(`
            SELECT *
            FROM public.orders
            WHERE id = $1
              AND user_id = $2
        `, [ORDER_ID, CUSTOMER_ID]);

        assert.equal(order.rowCount, 1);

        assert.ok(
            ["cancelled", "expired"].includes(
                order.rows[0].status
            )
        );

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

        return before;

    }, true);
}

// ==================================================
// 6. PREPARE SYNTHETIC RESERVATION
// ==================================================

async function prepareFixture(pool, expired) {

    return transaction(pool, async client => {

        await client.query(`
            SELECT pg_advisory_xact_lock(90211, $1)
        `, [CUSTOMER_ID]);

        const order = await client.query(`
            SELECT *
            FROM public.orders
            WHERE id = $1
              AND user_id = $2
            FOR UPDATE
        `, [ORDER_ID, CUSTOMER_ID]);

        assert.equal(order.rowCount, 1);

        assert.ok(
            ["cancelled", "expired"].includes(
                order.rows[0].status
            )
        );

        assert.equal(
            order.rows[0].reservation_status,
            "released"
        );

        const attempts = await client.query(`
            SELECT id
            FROM public.payment_attempts
            WHERE order_id = $1
        `, [ORDER_ID]);

        assert.equal(attempts.rowCount, 0);

        await verifyInventory(client, 0);

        const items = await client.query(`
            SELECT plant_id, quantity
            FROM public.order_items
            WHERE order_id = $1
        `, [ORDER_ID]);

        assert.deepEqual(items.rows, [{
            plant_id: PLANT_ID,
            quantity: 1
        }]);

        await reserveInventory(client, items.rows);

        const result = await client.query(`
            UPDATE public.orders
            SET
                status = 'pending',
                reservation_status = 'active',
                reserved_at =
                    CASE WHEN $2::boolean
                        THEN clock_timestamp()
                            - INTERVAL '16 minutes'
                        ELSE clock_timestamp()
                    END,
                reservation_expires_at =
                    CASE WHEN $2::boolean
                        THEN clock_timestamp()
                            - INTERVAL '1 minute'
                        ELSE clock_timestamp()
                            + INTERVAL '15 minutes'
                    END,
                reservation_released_at = NULL
            WHERE id = $1
              AND reservation_status = 'released'
              AND status IN ('cancelled', 'expired')
              AND payment_status = 'pending'
              AND inventory_deducted = FALSE
            RETURNING id
        `, [ORDER_ID, expired]);

        assert.equal(result.rowCount, 1);

        await verifyInventory(client, 1);
    });
}

// ==================================================
// 7. EXPIRE SYNTHETIC DEADLINE
// ==================================================

async function moveDeadline(pool) {

    await transaction(pool, async client => {

        const result = await client.query(`
            UPDATE public.orders
            SET
                reserved_at =
                    clock_timestamp()
                    - INTERVAL '16 minutes',
                reservation_expires_at =
                    clock_timestamp()
                    - INTERVAL '1 minute'
            WHERE id = $1
              AND user_id = $2
              AND status = 'pending'
              AND reservation_status = 'active'
              AND inventory_deducted = FALSE
            RETURNING id
        `, [ORDER_ID, CUSTOMER_ID]);

        assert.equal(result.rowCount, 1);

        await verifyInventory(client, 1);
    });
}

// ==================================================
// 8. PAYMENT EVIDENCE AUDIT
// ==================================================

async function verifyPaymentProtection(pool) {

    return transaction(pool, async client => {

        await verifyInventory(client, 1);

        const result = await client.query(`
            SELECT
                id,
                state,
                amount_paise,
                currency,
                razorpay_order_id
            FROM public.payment_attempts
            WHERE order_id = $1
        `, [ORDER_ID]);

        assert.equal(result.rowCount, 1);

        const attempt = result.rows[0];

        assert.equal(attempt.state, "creating");
        assert.equal(Number(attempt.amount_paise), 54800);
        assert.equal(attempt.currency, "INR");
        assert.equal(attempt.razorpay_order_id, null);

        const order = await client.query(`
            SELECT
                status,
                payment_status,
                reservation_status,
                inventory_deducted
            FROM public.orders
            WHERE id = $1
        `, [ORDER_ID]);

        assert.deepEqual(order.rows[0], {
            status: "pending",
            payment_status: "pending",
            reservation_status: "active",
            inventory_deducted: false
        });

        return {
            attemptId: attempt.id,
            snapshot: await snapshot(client)
        };

    }, true);
}

// ==================================================
// 9. CLEAN UP SYNTHETIC ATTEMPT ONLY
// ==================================================

async function removeSyntheticAttempt(pool, attemptId) {

    await transaction(pool, async client => {

        await client.query(`
            SELECT pg_advisory_xact_lock(90211, $1)
        `, [CUSTOMER_ID]);

        const order = await client.query(`
            SELECT id
            FROM public.orders
            WHERE id = $1
              AND user_id = $2
              AND status = 'pending'
              AND reservation_status = 'active'
              AND payment_status = 'pending'
              AND inventory_deducted = FALSE
            FOR UPDATE
        `, [ORDER_ID, CUSTOMER_ID]);

        assert.equal(order.rowCount, 1);

        const result = await client.query(`
            DELETE FROM public.payment_attempts a
            WHERE a.id = $1
              AND a.order_id = $2
              AND a.state = 'creating'
              AND a.razorpay_order_id IS NULL
              AND a.provider_linked_at IS NULL
              AND NOT EXISTS (
                  SELECT 1
                  FROM public.payment_transactions t
                  WHERE t.payment_attempt_id = a.id
              )
              AND NOT EXISTS (
                  SELECT 1
                  FROM public.order_fulfillments f
                  WHERE f.payment_attempt_id = a.id
              )
            RETURNING a.id
        `, [attemptId, ORDER_ID]);

        assert.equal(result.rowCount, 1);

        await verifyInventory(client, 1);
    });
}

// ==================================================
// 10. PAYMENT-FIRST SCENARIO
// ==================================================

async function paymentFirst(pool) {

    console.log("\n===== P01: PAYMENT FIRST =====");

    await prepareFixture(pool, false);

    await preparePaymentAttempt(
        pool,
        CUSTOMER_ID,
        ORDER_ID
    );

    const prepared = await verifyPaymentProtection(pool);

    console.log("Payment attempt: COMMITTED");
    console.log("Provider order creation: NOT REQUESTED");

    await moveDeadline(pool);

    const before = await verifyPaymentProtection(pool);

    console.log("\n===== P02: PAYMENT PROTECTION =====");

    const results = await Promise.allSettled(
        Array.from({ length: 10 }, (_, index) =>
            index % 2 === 0
                ? expireOrder(pool, CUSTOMER_ID, ORDER_ID)
                : cancelOrder(pool, CUSTOMER_ID, ORDER_ID)
        )
    );

    for (const result of results) {

        assert.equal(result.status, "rejected");

        assert.equal(
            result.reason.code,
            "PAYMENT_RECONCILIATION_REQUIRED"
        );
    }

    const after = await verifyPaymentProtection(pool);

    assert.equal(
        after.snapshot.hash,
        before.snapshot.hash
    );

    assert.equal(
        after.attemptId,
        prepared.attemptId
    );

    console.log("Payment protection: 10/10");
    console.log("Inventory release: BLOCKED");
    console.log("All 18 table snapshots: UNCHANGED");

    // Test-only cleanup. No provider was contacted.

    await removeSyntheticAttempt(
        pool,
        prepared.attemptId
    );

    const released = await expireOrder(
        pool,
        CUSTOMER_ID,
        ORDER_ID
    );

    assert.equal(released.expired, true);
    assert.equal(released.replayed, false);

    console.log("Synthetic payment attempt: REMOVED");
    console.log("Synthetic reservation: RELEASED");
}

// ==================================================
// 11. EXPIRY-FIRST SCENARIO
// ==================================================

async function expiryFirst(pool) {

    console.log("\n===== P03: EXPIRY FIRST =====");

    await prepareFixture(pool, true);

    await assert.rejects(
        () => preparePaymentAttempt(
            pool,
            CUSTOMER_ID,
            ORDER_ID
        ),
        {
            code: "RESERVATION_EXPIRED"
        }
    );

    console.log("Expired deadline rejection: PASSED");

    const released = await expireOrder(
        pool,
        CUSTOMER_ID,
        ORDER_ID
    );

    assert.equal(released.expired, true);
    assert.equal(released.replayed, false);

    const before = await transaction(
        pool,
        snapshot,
        true
    );

    console.log("\n===== P04: PAYMENT AFTER RELEASE =====");

    const results = await Promise.allSettled(
        Array.from({ length: 10 }, () =>
            preparePaymentAttempt(
                pool,
                CUSTOMER_ID,
                ORDER_ID
            )
        )
    );

    for (const result of results) {

        assert.equal(result.status, "rejected");

        assert.equal(
            result.reason.code,
            "ORDER_NOT_PAYABLE"
        );
    }

    const after = await transaction(
        pool,
        snapshot,
        true
    );

    assert.equal(after.hash, before.hash);

    console.log("Payment rejections: 10/10");
    console.log("New payment attempts: NONE");
    console.log("All 18 table snapshots: UNCHANGED");
}

// ==================================================
// 12. CONCURRENT EXPIRED CHECKOUT
// ==================================================

async function concurrentExpiredCheckout(pool) {

    console.log("\n===== P05: CONCURRENT EXPIRED CHECKOUT =====");

    await prepareFixture(pool, true);

    const operations = Array.from(
        { length: 10 },
        (_, index) => ({
            mode: index % 2 === 0
                ? "payment"
                : "expiry"
        })
    );

    const results = await Promise.allSettled(
        operations.map(operation =>
            operation.mode === "payment"
                ? preparePaymentAttempt(
                    pool,
                    CUSTOMER_ID,
                    ORDER_ID
                )
                : expireOrder(
                    pool,
                    CUSTOMER_ID,
                    ORDER_ID
                )
        )
    );

    let originals = 0;
    let replays = 0;
    let paymentRejections = 0;

    for (let i = 0; i < results.length; i++) {

        const result = results[i];

        if (operations[i].mode === "payment") {

            assert.equal(result.status, "rejected");

            assert.ok(
                [
                    "RESERVATION_EXPIRED",
                    "ORDER_NOT_PAYABLE"
                ].includes(result.reason.code)
            );

            paymentRejections++;

        } else {

            assert.equal(result.status, "fulfilled");
            assert.equal(result.value.expired, true);

            if (result.value.replayed === true) {
                replays++;
            } else {
                assert.equal(result.value.replayed, false);
                originals++;
            }
        }
    }

    assert.equal(originals, 1);
    assert.equal(replays, 4);
    assert.equal(paymentRejections, 5);

    console.log("Concurrent requests: 10/10");
    console.log("Original expiry: 1");
    console.log("Expiry replays: 4");
    console.log("Payment rejections: 5");
    console.log("Unexpected failures: 0");
}

// ==================================================
// 13. FINAL INDEPENDENT AUDIT
// ==================================================

async function finalAudit(pool, before) {

    return transaction(pool, async client => {

        await verifyInventory(client, 0);

        const result = await client.query(`
            SELECT
                status,
                payment_status,
                reservation_status,
                inventory_deducted
            FROM public.orders
            WHERE id = $1
        `, [ORDER_ID]);

        assert.deepEqual(result.rows[0], {
            status: "expired",
            payment_status: "pending",
            reservation_status: "released",
            inventory_deducted: false
        });

        const after = await snapshot(client);

        for (const table of TABLES) {

            if (table === "orders") continue;

            assert.deepEqual(
                after.data[table],
                before.data[table],
                `Unexpected changes in ${table}`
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
// 14. MAIN
// ==================================================

async function main() {

    assert.equal(
        process.env.FULFILLMENT_EXPIRY_APPROVAL,
        "TEST_PAYMENT_EXPIRY_RACE"
    );

    const pool = createFulfillmentPool();

    try {

        console.log("\n===== BASELINE PREFLIGHT =====");

        const before = await readBaseline(pool);

        console.log("Baseline SHA256:", before.hash);

        let first;
        let second;

        try {

            first = await pool.connect();
            second = await pool.connect();

            await verifyIdentity(first);
            await verifyIdentity(second);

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

            console.log("Independent connections: VERIFIED");

        } finally {

            if (second) second.release();
            if (first) first.release();
        }

        await paymentFirst(pool);

        await expiryFirst(pool);

        await concurrentExpiredCheckout(pool);

        console.log("\n===== P06: FINAL AUDIT =====");

        const final = await finalAudit(pool, before);

        console.log("\n===== PHASE I.2.E.4.B PASSED =====");

        console.log("Payment-first scenario: PASSED");
        console.log("Expiry-first scenario: PASSED");
        console.log("Payment protection: 10/10");
        console.log("Post-expiry payment rejections: 10/10");
        console.log("Concurrent expired checkout: 10/10");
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
        "Payment-expiry test stopped:",
        error.code || error.name,
        error.message
    );

    console.error(
        "Inspect committed synthetic state before retrying."
    );

    process.exitCode = 1;
});