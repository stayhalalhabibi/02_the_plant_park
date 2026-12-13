"use strict";

// ==================================================
// THE PLANT PARK
// H.7.5(C.4): Actual Atomic Order Fulfillment
// DISPOSABLE LOCAL DATABASE ONLY
// ==================================================

const assert = require("node:assert/strict");

const {
    createFulfillmentPool
} = require("../utils/fulfillmentDbSafety");

const {
    fulfillOrder
} = require("../utils/orderFulfillment");

// ==================================================
// 1. SYNTHETIC FIXTURE CONSTANTS
// ==================================================

const FIXTURE = Object.freeze({

    customerId: 1,

    customerEmail: "customer-a@example.test",

    idempotencyKey: "tpp_fulfillment_fixture_001",

    providerOrderId: "order_TPPFixture001",

    providerPaymentId: "pay_TPPFixture001",

    amountPaise: "149700",

    totalAmount: "1497.00",

    currency: "INR",

    plantId: 1,

    quantity: 3
});

// ==================================================
// 2. READ-ONLY DATABASE OPERATION
// ==================================================

async function readDatabase(pool, operation) {

    const client = await pool.connect();

    let started = false;

    let discard;

    try {

        await client.query(
            "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"
        );

        started = true;

        await client.query(`
            SET LOCAL statement_timeout = '15s'
        `);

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
// 3. RETRIEVE ACTUAL FIXTURE REFERENCES
// ==================================================

async function loadReferences(client) {

    const result = await client.query(`
        SELECT
            o.id AS order_id,
            o.user_id,
            u.email,
            o.total_amount,
            o.status AS order_status,
            o.payment_status,
            o.inventory_deducted,
            o.reservation_status,
            o.reservation_expires_at,
            o.reservation_expires_at >
                clock_timestamp() AS reservation_live,

            a.id AS attempt_id,
            a.state AS attempt_state,
            a.amount_paise AS attempt_amount,
            a.currency AS attempt_currency,
            a.razorpay_order_id,

            t.id AS transaction_id,
            t.razorpay_payment_id,
            t.amount_paise AS transaction_amount,
            t.currency AS transaction_currency,
            t.provider_status,
            t.processing_status,
            t.amount_refunded_paise

        FROM public.orders o

        JOIN public.users u
          ON u.id = o.user_id

        JOIN public.payment_attempts a
          ON a.order_id = o.id

        JOIN public.payment_transactions t
          ON t.payment_attempt_id = a.id

        WHERE o.user_id = $1

          AND o.idempotency_key = $2

          AND a.razorpay_order_id = $3

          AND t.razorpay_payment_id = $4

    `, [

        FIXTURE.customerId,

        FIXTURE.idempotencyKey,

        FIXTURE.providerOrderId,

        FIXTURE.providerPaymentId
    ]);

    assert.equal(

        result.rowCount,

        1,

        "Exactly one synthetic payment fixture required."
    );

    const row = result.rows[0];

    assert.equal(
        row.email,
        FIXTURE.customerEmail
    );

    assert.equal(
        row.user_id,
        FIXTURE.customerId
    );

    assert.equal(
        row.total_amount,
        FIXTURE.totalAmount
    );

    assert.equal(
        String(row.attempt_amount),
        FIXTURE.amountPaise
    );

    assert.equal(
        String(row.transaction_amount),
        FIXTURE.amountPaise
    );

    assert.equal(
        row.attempt_currency,
        FIXTURE.currency
    );

    assert.equal(
        row.transaction_currency,
        FIXTURE.currency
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
        row.inventory_deducted,
        false
    );

    assert.equal(
        row.reservation_status,
        "active"
    );

    assert.equal(

        row.reservation_live,

        true,

        "RESERVATION_EXPIRED: Stop and inspect fixtures."
    );

    assert.equal(
        row.attempt_state,
        "captured"
    );

    assert.equal(
        row.provider_status,
        "captured"
    );

    assert.equal(
        row.processing_status,
        "observed"
    );

    assert.equal(
        String(row.amount_refunded_paise),
        "0"
    );

    assert.ok(
        Number.isSafeInteger(row.order_id)
    );

    return Object.freeze({

        orderId: row.order_id,

        attemptId: String(row.attempt_id),

        transactionId: String(row.transaction_id),

        providerPaymentId:
            row.razorpay_payment_id
    });
}

// ==================================================
// 4. DATABASE STATE SNAPSHOT
// ==================================================

async function readSnapshot(client) {

    const queries = {

        orders: `
            SELECT
                id,
                user_id,
                total_amount,
                status,
                payment_status,
                inventory_deducted,
                reservation_status,
                razorpay_order_id,
                razorpay_payment_id
            FROM public.orders
            ORDER BY id
        `,

        items: `
            SELECT
                order_id,
                plant_id,
                quantity,
                price
            FROM public.order_items
            ORDER BY id
        `,

        inventory: `
            SELECT
                id,
                name,
                stock,
                reserved_stock,
                stock - reserved_stock
                    AS available_stock,
                is_active
            FROM public.plants
            ORDER BY id
        `,

        carts: `
            SELECT
                user_id,
                plant_id,
                quantity
            FROM public.cart_items
            ORDER BY user_id, plant_id
        `,

        attempts: `
            SELECT
                id,
                order_id,
                amount_paise,
                currency,
                state,
                razorpay_order_id
            FROM public.payment_attempts
            ORDER BY id
        `,

        payments: `
            SELECT
                id,
                payment_attempt_id,
                razorpay_payment_id,
                amount_paise,
                currency,
                provider_status,
                processing_status,
                amount_refunded_paise,
                processed_at
            FROM public.payment_transactions
            ORDER BY id
        `,

        fulfillments: `
            SELECT
                id,
                order_id,
                payment_attempt_id,
                payment_transaction_id,
                amount_paise,
                currency,
                fulfilled_at
            FROM public.order_fulfillments
            ORDER BY id
        `,

        webhooks: `
            SELECT count(*)::integer AS count
            FROM public.payment_webhook_events
        `
    };

    const snapshot = {};

    for (const [key, sql] of Object.entries(queries)) {

        const result = await client.query(sql);

        snapshot[key] = result.rows;
    }

    return snapshot;
}

// ==================================================
// 5. VALIDATE PRE-FULFILLMENT STATE
// ==================================================

function validateBefore(state, reference) {

    assert.equal(state.orders.length, 1);

    assert.equal(state.items.length, 1);

    assert.equal(state.inventory.length, 3);

    assert.equal(state.attempts.length, 1);

    assert.equal(state.payments.length, 1);

    assert.equal(state.fulfillments.length, 0);

    assert.equal(state.webhooks[0].count, 0);

    const order = state.orders[0];

    assert.equal(
        order.id,
        reference.orderId
    );

    assert.equal(
        order.user_id,
        FIXTURE.customerId
    );

    assert.equal(
        order.status,
        "pending"
    );

    assert.equal(
        order.payment_status,
        "pending"
    );

    assert.equal(
        order.reservation_status,
        "active"
    );

    assert.equal(
        order.inventory_deducted,
        false
    );

    assert.deepEqual(state.items, [

        {
            order_id: reference.orderId,
            plant_id: 1,
            quantity: 3,
            price: "499.00"
        }
    ]);

    assert.deepEqual(state.inventory, [

        {
            id: 1,
            name: "Test Monstera",
            stock: 10,
            reserved_stock: 3,
            available_stock: 7,
            is_active: true
        },

        {
            id: 2,
            name: "Test Snake Plant",
            stock: 0,
            reserved_stock: 0,
            available_stock: 0,
            is_active: true
        },

        {
            id: 3,
            name: "Test Archived Plant",
            stock: 5,
            reserved_stock: 0,
            available_stock: 5,
            is_active: false
        }
    ]);

    assert.deepEqual(state.carts, [

        {
            user_id: 1,
            plant_id: 1,
            quantity: 5
        },

        {
            user_id: 2,
            plant_id: 1,
            quantity: 2
        }
    ]);

    console.log(
        "Pre-fulfillment baseline: PASSED"
    );
}

// ==================================================
// 6. VALIDATE SERVICE RESPONSE
// ==================================================

function validateResponse(result, reference) {

    assert.ok(result);

    assert.equal(
        result.fulfilled,
        true
    );

    assert.equal(
        result.replayed,
        false
    );

    assert.ok(result.order);

    assert.equal(
        result.order.id,
        reference.orderId
    );

    assert.equal(
        result.order.status,
        "confirmed"
    );

    assert.equal(
        result.order.payment_status,
        "paid"
    );

    assert.equal(
        result.order.inventory_deducted,
        true
    );

    assert.equal(
        result.order.reservation_status,
        "consumed"
    );

    console.log(
        "Fulfillment service response: PASSED"
    );
}

// ==================================================
// 7. VALIDATE COMMITTED DATABASE STATE
// ==================================================

function validateAfter(before, after, reference) {

    assert.equal(after.orders.length, 1);

    assert.equal(after.items.length, 1);

    assert.equal(after.inventory.length, 3);

    assert.equal(after.attempts.length, 1);

    assert.equal(after.payments.length, 1);

    assert.equal(after.fulfillments.length, 1);

    assert.equal(after.webhooks[0].count, 0);

    console.log("T01 Record counts: PASS");

    const order = after.orders[0];

    assert.equal(order.id, reference.orderId);

    assert.equal(order.user_id, 1);

    assert.equal(order.status, "confirmed");

    assert.equal(order.payment_status, "paid");

    console.log("T02 Order confirmation: PASS");

    assert.equal(
        order.inventory_deducted,
        true
    );

    assert.equal(
        order.reservation_status,
        "consumed"
    );

    console.log("T03 Reservation consumed: PASS");

    assert.equal(
        order.total_amount,
        FIXTURE.totalAmount
    );

    console.log("T04 Order amount preserved: PASS");

    assert.equal(
        order.razorpay_order_id,
        FIXTURE.providerOrderId
    );

    assert.equal(
        order.razorpay_payment_id,
        FIXTURE.providerPaymentId
    );

    console.log("T05 Provider references: PASS");

    assert.deepEqual(after.items, before.items);

    console.log("T06 Order items preserved: PASS");

    const plant = after.inventory[0];

    assert.equal(plant.id, 1);

    assert.equal(plant.stock, 7);

    console.log("T07 Physical inventory: PASS");

    assert.equal(plant.reserved_stock, 0);

    console.log("T08 Reserved inventory: PASS");

    assert.equal(plant.available_stock, 7);

    console.log("T09 Available inventory: PASS");

    assert.deepEqual(

        after.inventory.slice(1),

        before.inventory.slice(1)
    );

    console.log("T10 Unrelated inventory: PASS");

    assert.deepEqual(after.carts, [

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

    console.log("T11 Customer cart adjustment: PASS");

    const attempt = after.attempts[0];

    assert.equal(
        String(attempt.id),
        reference.attemptId
    );

    assert.equal(
        attempt.order_id,
        reference.orderId
    );

    assert.equal(attempt.state, "completed");

    assert.equal(
        String(attempt.amount_paise),
        FIXTURE.amountPaise
    );

    assert.equal(attempt.currency, "INR");

    assert.equal(
        attempt.razorpay_order_id,
        FIXTURE.providerOrderId
    );

    console.log("T12 Payment attempt: PASS");

    const payment = after.payments[0];

    assert.equal(
        String(payment.id),
        reference.transactionId
    );

    assert.equal(
        String(payment.payment_attempt_id),
        reference.attemptId
    );

    assert.equal(
        payment.razorpay_payment_id,
        FIXTURE.providerPaymentId
    );

    assert.equal(
        payment.provider_status,
        "captured"
    );

    assert.equal(
        payment.processing_status,
        "completed"
    );

    assert.equal(
        String(payment.amount_paise),
        FIXTURE.amountPaise
    );

    assert.equal(payment.currency, "INR");

    assert.equal(
        String(payment.amount_refunded_paise),
        "0"
    );

    assert.ok(
        payment.processed_at instanceof Date
    );

    console.log("T13 Payment transaction: PASS");

    const marker = after.fulfillments[0];

    assert.equal(
        marker.order_id,
        reference.orderId
    );

    assert.equal(
        String(marker.payment_attempt_id),
        reference.attemptId
    );

    assert.equal(
        String(marker.payment_transaction_id),
        reference.transactionId
    );

    assert.equal(
        String(marker.amount_paise),
        FIXTURE.amountPaise
    );

    assert.equal(marker.currency, "INR");

    assert.ok(
        marker.fulfilled_at instanceof Date
    );

    console.log("T14 Immutable ledger binding: PASS");

    assert.equal(

        BigInt(attempt.amount_paise),

        BigInt(payment.amount_paise)
    );

    assert.equal(

        BigInt(payment.amount_paise),

        BigInt(marker.amount_paise)
    );

    console.log("T15 Financial consistency: PASS");
}

// ==================================================
// 8. FINAL DATABASE CONSISTENCY
// ==================================================

async function validateConsistency(client) {

    const reservations = await client.query(`
        SELECT p.id
        FROM public.plants p

        LEFT JOIN (

            SELECT
                oi.plant_id,
                SUM(oi.quantity) AS expected

            FROM public.order_items oi

            JOIN public.orders o
              ON o.id = oi.order_id

            WHERE o.reservation_status = 'active'

            GROUP BY oi.plant_id

        ) r ON r.plant_id = p.id

        WHERE p.reserved_stock <>
            COALESCE(r.expected, 0)
    `);

    assert.equal(reservations.rowCount, 0);

    console.log("T16 Reservation consistency: PASS");

    const triggers = await client.query(`
        SELECT count(*)::integer AS count

        FROM pg_trigger

        WHERE tgrelid =
            'public.order_fulfillments'::regclass

          AND NOT tgisinternal

          AND tgenabled = 'O'

          AND tgname IN (

              'order_fulfillments_no_update_delete',

              'order_fulfillments_no_truncate'
          )
    `);

    assert.equal(triggers.rows[0].count, 2);

    console.log("T17 Ledger protection: PASS");

    const constraints = await client.query(`
        SELECT count(*)::integer AS count

        FROM pg_constraint

        WHERE conrelid =
            'public.order_fulfillments'::regclass

          AND NOT convalidated
    `);

    assert.equal(constraints.rows[0].count, 0);

    console.log("T18 Ledger constraints: PASS");
}

// ==================================================
// 9. MAIN EXECUTION
// ==================================================

async function main() {

    if (

        process.env.FULFILLMENT_EXECUTION_APPROVAL

        !== "EXECUTE_LOCAL_FULFILLMENT"

    ) {

        throw new Error(
            "Explicit fulfillment authorization required."
        );
    }

    const pool = createFulfillmentPool();

    let fulfillmentAttempted = false;

    try {

        console.log(
            "\n===== PRE-FULFILLMENT VALIDATION ====="
        );

        const preparation = await readDatabase(

            pool,

            async client => {

                const reference =
                    await loadReferences(client);

                const before =
                    await readSnapshot(client);

                validateBefore(before, reference);

                return {

                    reference,

                    before
                };
            }
        );

        const {
            reference,
            before
        } = preparation;

        console.log(
            "\n===== SYNTHETIC REFERENCES ====="
        );

        console.log(
            JSON.stringify(reference, null, 2)
        );

        console.log(
            "\n===== EXECUTE ACTUAL FULFILLMENT ====="
        );

        fulfillmentAttempted = true;

        // Execute the real fulfillment service.
        // No Razorpay API calls.

        const result = await fulfillOrder(

            pool,

            FIXTURE.customerId,

            reference
        );

        validateResponse(result, reference);

        console.log(
            "\n===== VERIFY COMMITTED STATE ====="
        );

        const after = await readDatabase(

            pool,

            async client => {

                const state =
                    await readSnapshot(client);

                validateAfter(

                    before,

                    state,

                    reference
                );

                await validateConsistency(client);

                return state;
            }
        );

        console.log(
            "\n===== FINAL INVENTORY ====="
        );

        console.table(after.inventory);

        console.log(
            "\n===== FINAL CARTS ====="
        );

        console.table(after.carts);

        console.log(
            "\n===== FULFILLMENT LEDGER ====="
        );

        console.table(after.fulfillments);

        console.log(
            "\n===== H.7.5(C.4) PASSED ====="
        );

        console.log(
            "Actual fulfillment service: EXECUTED"
        );

        console.log(
            "PostgreSQL transaction: COMMITTED"
        );

        console.log(
            "Committed state assertions: 18/18"
        );

        console.log(
            "Inventory deduction: PASSED"
        );

        console.log(
            "Reservation consumption: PASSED"
        );

        console.log(
            "Order confirmation: PASSED"
        );

        console.log(
            "Payment completion: PASSED"
        );

        console.log(
            "Customer cart adjustment: PASSED"
        );

        console.log(
            "Immutable fulfillment ledger: PASSED"
        );

        console.log(
            "Actual Razorpay requests: NONE"
        );

        console.log(
            "Production changes: NONE"
        );

    } catch (error) {

        if (fulfillmentAttempted) {

            console.error(

                "Fulfillment was attempted. " +

                "Inspect committed database state " +

                "before retrying."
            );
        }

        throw error;

    } finally {

        await pool.end();
    }
}

main().catch(error => {

    console.error(

        "Fulfillment execution failed:",

        error.code || error.name,

        error.message
    );

    process.exitCode = 1;
});