"use strict";

// ==================================================
// THE PLANT PARK
// H.7.5(E.2.C) - Recovery Fixture Preparation
// DISPOSABLE LOCAL DATABASE ONLY
// ==================================================

const assert = require("node:assert/strict");

const {
    createFulfillmentPool
} = require("../utils/fulfillmentDbSafety");

const {
    runTransaction
} = require("../utils/orderLifecycle");

const {
    assertReservationConsistency
} = require("../utils/inventoryReservation");

const CUSTOMER_ID = 2;

const PLANT_ID = 1;

const QUANTITY = 2;

const AMOUNT = "998.00";

const AMOUNT_PAISE = "99800";

const IDEMPOTENCY_KEY = "tpp_recovery_fixture_002";

const PROVIDER_ORDER_ID = "order_TPPRecovery002";

const PROVIDER_PAYMENT_ID = "pay_TPPRecovery002";

// ==================================================
// 1. SINGLE ROW VALIDATION
// ==================================================

function requireOne(result) {

    assert.equal(result.rowCount, 1);

    return result.rows[0];
}

// ==================================================
// 2. DATABASE COUNTS
// ==================================================

async function readCounts(client) {

    return requireOne(await client.query(`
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
    `));
}

// ==================================================
// 3. ORIGINAL FULFILLMENT SNAPSHOT
// ==================================================

async function readOriginalFulfillment(client) {

    const row = requireOne(await client.query(`
        SELECT
            to_jsonb(o)::text AS order_record,
            to_jsonb(a)::text AS attempt_record,
            to_jsonb(t)::text AS payment_record,
            to_jsonb(f)::text AS fulfillment_record,

            o.status,
            o.payment_status,
            o.inventory_deducted,
            o.reservation_status,

            a.state AS attempt_state,
            t.processing_status,
            t.provider_status,
            t.amount_refunded_paise

        FROM public.order_fulfillments f

        JOIN public.orders o
          ON o.id = f.order_id

        JOIN public.payment_attempts a
          ON a.id = f.payment_attempt_id

        JOIN public.payment_transactions t
          ON t.id = f.payment_transaction_id

        WHERE o.user_id = 1

          AND o.idempotency_key =
              'tpp_fulfillment_fixture_001'

          AND t.razorpay_payment_id =
              'pay_TPPFixture001'
    `));

    assert.equal(row.status, "confirmed");

    assert.equal(row.payment_status, "paid");

    assert.equal(row.inventory_deducted, true);

    assert.equal(row.reservation_status, "consumed");

    assert.equal(row.attempt_state, "completed");

    assert.equal(row.processing_status, "completed");

    assert.equal(row.provider_status, "captured");

    assert.equal(
        String(row.amount_refunded_paise),
        "0"
    );

    return row;
}

// ==================================================
// 4. VERIFY SYNTHETIC BASELINE
// ==================================================

async function validateBaseline(client) {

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

    const plants = await client.query(`
        SELECT
            id,
            name,
            stock,
            reserved_stock,
            is_active
        FROM public.plants
        ORDER BY id
        FOR UPDATE
    `);

    assert.deepEqual(plants.rows, [

        {
            id: 1,
            name: "Test Monstera",
            stock: 7,
            reserved_stock: 0,
            is_active: true
        },

        {
            id: 2,
            name: "Test Snake Plant",
            stock: 0,
            reserved_stock: 0,
            is_active: true
        },

        {
            id: 3,
            name: "Test Archived Plant",
            stock: 5,
            reserved_stock: 0,
            is_active: false
        }
    ]);

    const carts = await client.query(`
        SELECT
            user_id,
            plant_id,
            quantity
        FROM public.cart_items
        ORDER BY user_id, plant_id
        FOR UPDATE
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
            orders: 1,
            items: 1,
            attempts: 1,
            payments: 1,
            fulfillments: 1,
            webhooks: 0
        }
    );

    await assertReservationConsistency(client);

    console.log("Synthetic baseline: PASSED");

    return readOriginalFulfillment(client);
}

// ==================================================
// 5. RESERVE TWO PLANTS
// ==================================================

async function reserveStock(client) {

    const plant = requireOne(await client.query(`
        UPDATE public.plants

        SET reserved_stock = reserved_stock + $1

        WHERE id = $2

          AND is_active IS TRUE

          AND stock = 7

          AND reserved_stock = 0

          AND stock - reserved_stock >= $1

        RETURNING stock, reserved_stock

    `, [QUANTITY, PLANT_ID]));

    assert.equal(plant.stock, 7);

    assert.equal(plant.reserved_stock, 2);

    console.log("Inventory reservation: PASSED");
}

// ==================================================
// 6. CREATE RECOVERY ORDER
// ==================================================

async function createRecoveryOrder(client) {

    const order = requireOne(await client.query(`
        INSERT INTO public.orders (

            user_id,
            total_amount,
            shipping_address,
            status,
            payment_status,
            inventory_deducted,
            subtotal_amount,
            bundle_discount,
            percentage_discount,
            shipping_fee,
            idempotency_key,
            checkout_fingerprint,
            reservation_status,
            reserved_at,
            reservation_expires_at

        )

        VALUES (

            $1,
            $2,
            'Synthetic recovery address - no delivery',
            'pending',
            'pending',
            FALSE,
            $2,
            0,
            0,
            0,
            $3,
            $4,
            'active',
            statement_timestamp(),
            statement_timestamp() + interval '15 minutes'

        )

        RETURNING *

    `, [

        CUSTOMER_ID,

        AMOUNT,

        IDEMPOTENCY_KEY,

        "b".repeat(64)
    ]));

    assert.equal(order.user_id, CUSTOMER_ID);

    assert.equal(order.total_amount, AMOUNT);

    assert.equal(order.status, "pending");

    assert.equal(order.payment_status, "pending");

    assert.equal(order.inventory_deducted, false);

    assert.equal(order.reservation_status, "active");

    console.log("Recovery order: PASSED");

    return order;
}

// ==================================================
// 7. CREATE ORDER ITEM
// ==================================================

async function createOrderItem(client, orderId) {

    const item = requireOne(await client.query(`
        INSERT INTO public.order_items (

            order_id,
            plant_id,
            quantity,
            price

        )

        VALUES ($1, $2, $3, $4)

        RETURNING *

    `, [

        orderId,

        PLANT_ID,

        QUANTITY,

        "499.00"
    ]));

    assert.equal(item.quantity, QUANTITY);

    assert.equal(item.plant_id, PLANT_ID);

    assert.equal(item.price, "499.00");

    console.log("Recovery order item: PASSED");
}

// ==================================================
// 8. CREATE CAPTURED PAYMENT ATTEMPT
// ==================================================

async function createPaymentAttempt(client, orderId) {

    const attempt = requireOne(await client.query(`
        INSERT INTO public.payment_attempts (

            order_id,
            receipt,
            amount_paise,
            currency,
            razorpay_order_id,
            state,
            provider_linked_at

        )

        VALUES (

            $1,
            $2,
            $3,
            'INR',
            $4,
            'captured',
            statement_timestamp()

        )

        RETURNING *

    `, [

        orderId,

        "tpp_recovery_receipt_002",

        AMOUNT_PAISE,

        PROVIDER_ORDER_ID
    ]));

    assert.equal(attempt.state, "captured");

    assert.equal(attempt.currency, "INR");

    assert.equal(
        String(attempt.amount_paise),
        AMOUNT_PAISE
    );

    console.log("Captured payment attempt: PASSED");

    return attempt;
}

// ==================================================
// 9. CREATE OBSERVED PAYMENT TRANSACTION
// ==================================================

async function createPaymentTransaction(
    client,
    attemptId
) {

    const payment = requireOne(await client.query(`
        INSERT INTO public.payment_transactions (

            payment_attempt_id,
            razorpay_payment_id,
            amount_paise,
            currency,
            provider_status,
            processing_status,
            amount_refunded_paise

        )

        VALUES (

            $1,
            $2,
            $3,
            'INR',
            'captured',
            'observed',
            0

        )

        RETURNING *

    `, [

        attemptId,

        PROVIDER_PAYMENT_ID,

        AMOUNT_PAISE
    ]));

    assert.equal(
        payment.provider_status,
        "captured"
    );

    assert.equal(
        payment.processing_status,
        "observed"
    );

    assert.equal(
        String(payment.amount_paise),
        AMOUNT_PAISE
    );

    assert.equal(
        String(payment.amount_refunded_paise),
        "0"
    );

    console.log("Payment transaction: PASSED");

    return payment;
}

// ==================================================
// 10. VERIFY RECOVERY FIXTURE
// ==================================================

async function validateRecoveryFixture(
    client,
    original,
    reference
) {

    const row = requireOne(await client.query(`
        SELECT

            o.id AS order_id,
            o.user_id,
            o.total_amount,
            o.status,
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

            t.id AS transaction_id,
            t.razorpay_payment_id,
            t.provider_status,
            t.processing_status,
            t.amount_paise AS payment_amount,
            t.currency AS payment_currency,
            t.amount_refunded_paise,

            p.stock,
            p.reserved_stock,

            oi.quantity,
            oi.price,

            EXISTS (
                SELECT 1
                FROM public.order_fulfillments f
                WHERE f.order_id = o.id
            ) AS already_fulfilled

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

    `, [

        reference.orderId,

        CUSTOMER_ID,

        reference.attemptId,

        reference.transactionId
    ]));

    assert.equal(row.user_id, CUSTOMER_ID);

    assert.equal(row.total_amount, AMOUNT);

    assert.equal(row.status, "pending");

    assert.equal(row.payment_status, "pending");

    assert.equal(row.inventory_deducted, false);

    assert.equal(row.reservation_status, "active");

    assert.equal(row.reservation_live, true);

    assert.equal(row.attempt_state, "captured");

    assert.equal(row.provider_status, "captured");

    assert.equal(row.processing_status, "observed");

    assert.equal(row.attempt_currency, "INR");

    assert.equal(row.payment_currency, "INR");

    assert.equal(
        String(row.attempt_amount),
        AMOUNT_PAISE
    );

    assert.equal(
        String(row.payment_amount),
        AMOUNT_PAISE
    );

    assert.equal(
        String(row.amount_refunded_paise),
        "0"
    );

    assert.equal(
        row.razorpay_payment_id,
        PROVIDER_PAYMENT_ID
    );

    assert.equal(row.stock, 7);

    assert.equal(row.reserved_stock, 2);

    assert.equal(row.quantity, 2);

    assert.equal(row.price, "499.00");

    assert.equal(row.already_fulfilled, false);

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

    await assertReservationConsistency(client);

    assert.deepEqual(

        await readOriginalFulfillment(client),

        original,

        "Original fulfillment must remain unchanged."
    );

    return row;
}

// ==================================================
// 11. ATOMIC FIXTURE PREPARATION
// ==================================================

async function prepareFixtures(pool) {

    return runTransaction(pool, async client => {

        // Serialize fixture preparation.

        await client.query(`
            SELECT pg_advisory_xact_lock(20261208, 702)
        `);

        const original = await validateBaseline(client);

        await reserveStock(client);

        const order = await createRecoveryOrder(client);

        await createOrderItem(client, order.id);

        const attempt = await createPaymentAttempt(

            client,

            order.id
        );

        const payment = await createPaymentTransaction(

            client,

            attempt.id
        );

        const reference = Object.freeze({

            orderId: order.id,

            attemptId: String(attempt.id),

            transactionId: String(payment.id),

            providerPaymentId: PROVIDER_PAYMENT_ID
        });

        await validateRecoveryFixture(

            client,

            original,

            reference
        );

        console.log("Pre-commit assertions: PASSED");

        return {

            original,

            reference
        };
    });
}

// ==================================================
// 12. INDEPENDENT POST-COMMIT VERIFICATION
// ==================================================

async function verifyCommittedFixture(
    pool,
    prepared
) {

    const client = await pool.connect();

    let started = false;

    let discard = false;

    try {

        await client.query(`
            BEGIN ISOLATION LEVEL
            REPEATABLE READ READ ONLY
        `);

        started = true;

        const row = await validateRecoveryFixture(

            client,

            prepared.original,

            prepared.reference
        );

        await client.query("ROLLBACK");

        started = false;

        return row;

    } catch (error) {

        if (started) {

            try {

                await client.query("ROLLBACK");

            } catch {

                discard = true;
            }
        }

        throw error;

    } finally {

        client.release(discard);
    }
}

// ==================================================
// 13. MAIN
// ==================================================

async function main() {

    if (

        process.env.FULFILLMENT_RECOVERY_APPROVAL

        !== "PREPARE_LOCAL_RECOVERY"

    ) {

        throw new Error(
            "Explicit recovery fixture approval required."
        );
    }

    const pool = createFulfillmentPool();

    try {

        console.log(
            "\n===== PREPARE RECOVERY FIXTURE ====="
        );

        const prepared = await prepareFixtures(pool);

        console.log(
            "Fixture transaction committed."
        );

        console.log(
            "\n===== POST-COMMIT VERIFICATION ====="
        );

        const row = await verifyCommittedFixture(

            pool,

            prepared
        );

        console.table([{

            customer_id: CUSTOMER_ID,

            order_id: prepared.reference.orderId,

            attempt_id: prepared.reference.attemptId,

            transaction_id:
                prepared.reference.transactionId,

            amount: AMOUNT,

            stock: row.stock,

            reserved: row.reserved_stock,

            available:
                row.stock - row.reserved_stock,

            reservation_expires_at:
                row.reservation_expires_at
        }]);

        console.log(
            "\n===== H.7.5(E.2.C) PASSED ====="
        );

        console.log("Recovery fixture: COMMITTED");

        console.log("Post-commit verification: PASSED");

        console.log("Original fulfillment: UNCHANGED");

        console.log("Reservation consistency: PASSED");

        console.log("Cart records: UNCHANGED");

        console.log("New fulfillment records: ZERO");

        console.log("Actual Razorpay requests: NONE");

        console.log("Production changes: NONE");

    } finally {

        await pool.end();
    }
}

main().catch(error => {

    console.error(

        "Recovery fixture preparation failed:",

        error.code || error.name,

        error.message
    );

    console.error(
        "Inspect committed state before attempting another run."
    );

    process.exitCode = 1;
});