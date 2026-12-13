"use strict";

const assert = require("node:assert/strict");

const {
    createFulfillmentPool
} = require("../utils/fulfillmentDbSafety");

const {
    fulfillOrder
} = require("../utils/orderFulfillment");

const {
    assertReservationConsistency
} = require("../utils/inventoryReservation");

const CUSTOMER_ID = 2;

const REFERENCE = Object.freeze({
    orderId: 386,
    attemptId: "135",
    transactionId: "86",
    providerPaymentId: "pay_TPPRecovery002"
});

// ==================================================
// 1. READ-ONLY TRANSACTION
// ==================================================

async function readDatabase(pool, operation) {

    const client = await pool.connect();

    let started = false;
    let discard;

    try {

        await client.query(`
            BEGIN ISOLATION LEVEL
            REPEATABLE READ READ ONLY
        `);

        started = true;

        await client.query(`
            SET LOCAL statement_timeout = '15s'
        `);

        const identity = await client.query(`
            SELECT
                current_database() AS database_name,
                host(inet_server_addr()) AS host,
                inet_server_port() AS port
        `);

        assert.deepEqual(identity.rows[0], {
            database_name: "plant_park_fulfillment_test",
            host: "127.0.0.1",
            port: 5432
        });

        const result = await operation(client);

        await client.query("ROLLBACK");

        started = false;

        return result;

    } catch (error) {

        if (started) {

            try {

                await client.query("ROLLBACK");

            } catch (rollbackError) {

                discard = rollbackError;
            }
        }

        throw error;

    } finally {

        client.release(discard);
    }
}

// ==================================================
// 2. READ RECOVERY STATE
// ==================================================

async function readRecoveryState(client) {

    const result = await client.query(`
        SELECT
            o.id AS order_id,
            o.user_id,
            o.total_amount,
            o.status,
            o.payment_status,
            o.inventory_deducted,
            o.reservation_status,

            o.reservation_expires_at >
                clock_timestamp() AS reservation_live,

            FLOOR(
                EXTRACT(
                    EPOCH FROM
                    o.reservation_expires_at -
                    clock_timestamp()
                )
            )::integer AS remaining_seconds,

            o.razorpay_order_id,
            o.razorpay_payment_id,

            a.id AS attempt_id,
            a.state AS attempt_state,
            a.amount_paise AS attempt_amount,
            a.currency AS attempt_currency,

            t.id AS transaction_id,
            t.provider_status,
            t.processing_status,
            t.amount_paise AS payment_amount,
            t.currency AS payment_currency,
            t.amount_refunded_paise,

            t.razorpay_payment_id
                AS provider_payment_id,

            p.stock,
            p.reserved_stock,

            oi.quantity,
            oi.price,

            (
                SELECT count(*)::integer
                FROM public.order_fulfillments
                WHERE order_id = o.id
            ) AS fulfillment_count

        FROM public.orders o

        JOIN public.payment_attempts a
          ON a.order_id = o.id

        JOIN public.payment_transactions t
          ON t.payment_attempt_id = a.id

        JOIN public.order_items oi
          ON oi.order_id = o.id

        JOIN public.plants p
          ON p.id = oi.plant_id

        WHERE o.id = $1
          AND o.user_id = $2
          AND a.id = $3
          AND t.id = $4
          AND p.id = 1

    `, [
        REFERENCE.orderId,
        CUSTOMER_ID,
        REFERENCE.attemptId,
        REFERENCE.transactionId
    ]);

    assert.equal(result.rowCount, 1);

    return result.rows[0];
}

// ==================================================
// 3. ORIGINAL FULFILLMENT SNAPSHOT
// ==================================================

async function readOriginalFulfillment(client) {

    const result = await client.query(`
        SELECT
            to_jsonb(o)::text AS order_record,
            to_jsonb(a)::text AS attempt_record,
            to_jsonb(t)::text AS payment_record,
            to_jsonb(f)::text AS fulfillment_record

        FROM public.order_fulfillments f

        JOIN public.orders o
          ON o.id = f.order_id

        JOIN public.payment_attempts a
          ON a.id = f.payment_attempt_id

        JOIN public.payment_transactions t
          ON t.id = f.payment_transaction_id

        WHERE o.id = 385
          AND o.user_id = 1
          AND o.status = 'confirmed'
          AND o.payment_status = 'paid'
          AND o.inventory_deducted IS TRUE
          AND o.reservation_status = 'consumed'
    `);

    assert.equal(result.rowCount, 1);

    return result.rows[0];
}

// ==================================================
// 4. TABLE COUNTS
// ==================================================

async function readCounts(client) {

    const result = await client.query(`
        SELECT
            (SELECT count(*)::integer
             FROM public.orders) AS orders,

            (SELECT count(*)::integer
             FROM public.order_items) AS items,

            (SELECT count(*)::integer
             FROM public.payment_attempts) AS attempts,

            (SELECT count(*)::integer
             FROM public.payment_transactions) AS payments,

            (SELECT count(*)::integer
             FROM public.order_fulfillments) AS fulfillments,

            (SELECT count(*)::integer
             FROM public.payment_webhook_events) AS webhooks
    `);

    return result.rows[0];
}

// ==================================================
// 5. PAYMENT IDENTITY VALIDATION
// ==================================================

function validatePaymentIdentity(row) {

    assert.equal(row.order_id, 386);
    assert.equal(row.user_id, 2);
    assert.equal(row.total_amount, "998.00");

    assert.equal(String(row.attempt_id), "135");
    assert.equal(String(row.transaction_id), "86");

    assert.equal(String(row.attempt_amount), "99800");
    assert.equal(String(row.payment_amount), "99800");

    assert.equal(row.attempt_currency, "INR");
    assert.equal(row.payment_currency, "INR");

    assert.equal(row.provider_status, "captured");

    assert.equal(
        String(row.amount_refunded_paise),
        "0"
    );

    assert.equal(
        row.provider_payment_id,
        REFERENCE.providerPaymentId
    );

    assert.equal(row.quantity, 2);
    assert.equal(row.price, "499.00");
}

// ==================================================
// 6. PRE-COMMIT BASELINE
// ==================================================

async function validateBefore(client) {

    const row = await readRecoveryState(client);

    validatePaymentIdentity(row);

    assert.equal(row.status, "pending");
    assert.equal(row.payment_status, "pending");
    assert.equal(row.inventory_deducted, false);
    assert.equal(row.reservation_status, "active");

    assert.equal(row.attempt_state, "captured");
    assert.equal(row.processing_status, "observed");

    assert.equal(row.stock, 7);
    assert.equal(row.reserved_stock, 2);
    assert.equal(row.fulfillment_count, 0);

    assert.equal(
        row.reservation_live,
        true,
        "Recovery reservation has expired."
    );

    assert.ok(
        row.remaining_seconds >= 60,
        "Insufficient reservation time."
    );

    const users = await client.query(`
        SELECT id, email
        FROM public.users
        ORDER BY id
    `);

    assert.deepEqual(users.rows, [
        {
            id: 1,
            email: "customer-a@example.test"
        },
        {
            id: 2,
            email: "customer-b@example.test"
        }
    ]);

    const carts = await client.query(`
        SELECT user_id, plant_id, quantity
        FROM public.cart_items
        ORDER BY user_id, plant_id
    `);

    assert.deepEqual(carts.rows, [
        {
            user_id: 1,
            plant_id: 1,
            quantity: 2
        },
        {
            user_id: 2,
            plant_id: 1,
            quantity: 2
        }
    ]);

    assert.deepEqual(
        await readCounts(client),
        {
            orders: 2,
            items: 2,
            attempts: 2,
            payments: 2,
            fulfillments: 1,
            webhooks: 0
        }
    );

    await assertReservationConsistency(client);

    console.log(
        "Reservation remaining:",
        row.remaining_seconds,
        "seconds"
    );

    return readOriginalFulfillment(client);
}

// ==================================================
// 7. POST-COMMIT VALIDATION
// ==================================================

async function validateAfter(client, original) {

    const row = await readRecoveryState(client);

    validatePaymentIdentity(row);

    assert.equal(row.status, "confirmed");
    assert.equal(row.payment_status, "paid");
    assert.equal(row.inventory_deducted, true);
    assert.equal(row.reservation_status, "consumed");

    assert.equal(row.attempt_state, "completed");
    assert.equal(row.processing_status, "completed");

    assert.equal(
        row.razorpay_order_id,
        "order_TPPRecovery002"
    );

    assert.equal(
        row.razorpay_payment_id,
        REFERENCE.providerPaymentId
    );

    assert.equal(row.stock, 5);
    assert.equal(row.reserved_stock, 0);
    assert.equal(row.fulfillment_count, 1);

    const ledger = await client.query(`
        SELECT
            order_id,
            payment_attempt_id,
            payment_transaction_id,
            amount_paise,
            currency,
            fulfilled_at

        FROM public.order_fulfillments

        WHERE order_id = $1
    `, [REFERENCE.orderId]);

    assert.equal(ledger.rowCount, 1);

    const marker = ledger.rows[0];

    assert.equal(marker.order_id, 386);

    assert.equal(
        String(marker.payment_attempt_id),
        "135"
    );

    assert.equal(
        String(marker.payment_transaction_id),
        "86"
    );

    assert.equal(
        String(marker.amount_paise),
        "99800"
    );

    assert.equal(marker.currency, "INR");

    assert.ok(marker.fulfilled_at instanceof Date);

    const carts = await client.query(`
        SELECT user_id, plant_id, quantity
        FROM public.cart_items
        ORDER BY user_id, plant_id
    `);

    assert.deepEqual(carts.rows, [
        {
            user_id: 1,
            plant_id: 1,
            quantity: 2
        }
    ]);

    const plants = await client.query(`
        SELECT id, stock, reserved_stock, is_active
        FROM public.plants
        ORDER BY id
    `);

    assert.deepEqual(plants.rows, [
        {
            id: 1,
            stock: 5,
            reserved_stock: 0,
            is_active: true
        },
        {
            id: 2,
            stock: 0,
            reserved_stock: 0,
            is_active: true
        },
        {
            id: 3,
            stock: 5,
            reserved_stock: 0,
            is_active: false
        }
    ]);

    assert.deepEqual(
        await readCounts(client),
        {
            orders: 2,
            items: 2,
            attempts: 2,
            payments: 2,
            fulfillments: 2,
            webhooks: 0
        }
    );

    assert.deepEqual(
        await readOriginalFulfillment(client),
        original,
        "Original fulfillment changed."
    );

    await assertReservationConsistency(client);

    return row;
}

// ==================================================
// 8. MAIN
// ==================================================

async function main() {

    if (
        process.env.FULFILLMENT_RETRY_APPROVAL !==
        "COMMIT_LOCAL_RETRY"
    ) {

        throw new Error(
            "Explicit local retry approval required."
        );
    }

    const pool = createFulfillmentPool();

    try {

        console.log("\n===== PRE-COMMIT AUDIT =====");

        const original = await readDatabase(
            pool,
            validateBefore
        );

        console.log("Recovery baseline: PASSED");

        console.log(
            "\n===== ACTUAL FULFILLMENT RETRY ====="
        );

        const result = await fulfillOrder(
            pool,
            CUSTOMER_ID,
            REFERENCE
        );

        assert.equal(result.fulfilled, true);
        assert.equal(result.replayed, false);
        assert.equal(result.order.id, 386);

        console.log("Fulfillment service: PASSED");

        console.log(
            "\n===== INDEPENDENT POST-COMMIT AUDIT ====="
        );

        const state = await readDatabase(
            pool,
            client => validateAfter(client, original)
        );

        console.table([{
            order_id: state.order_id,
            status: state.status,
            payment_status: state.payment_status,
            reservation: state.reservation_status,
            stock: state.stock,
            reserved: state.reserved_stock,
            available:
                state.stock - state.reserved_stock
        }]);

        console.log(
            "\n===== H.7.5(E.5.B) PASSED ====="
        );

        console.log("Successful retry: PASSED");
        console.log("PostgreSQL commit: VERIFIED");
        console.log("Inventory deducted: EXACTLY 2");
        console.log("Reservation consumed: PASSED");
        console.log("Payment completed: PASSED");
        console.log("Fulfillment records: 2");
        console.log("Customer B cart: EMPTY");
        console.log("Customer A cart: PRESERVED");
        console.log("Original fulfillment: PRESERVED");
        console.log("Reservation consistency: PASSED");
        console.log("Actual Razorpay requests: NONE");
        console.log("Production changes: NONE");

    } finally {

        await pool.end();
    }
}

main().catch(error => {

    console.error(
        "Fulfillment retry stopped:",
        error.code || error.name,
        error.message
    );

    console.error(
        "Inspect committed state before retrying."
    );

    process.exitCode = 1;
});