"use strict";

// ==================================================
// THE PLANT PARK
// H.7.5(C.3): Committed Synthetic Fixtures
// DISPOSABLE LOCAL DATABASE ONLY
// ==================================================

const assert = require("node:assert/strict");

const {
    createFulfillmentPool
} = require("../utils/fulfillmentDbSafety");

const EMPTY_TABLES = Object.freeze([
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
    "auth_verifications"
]);

// ==================================================
// 1. VALIDATE DATABASE BASELINE
// ==================================================

async function validateBaseline(client) {

    const lock = await client.query(`
        SELECT pg_try_advisory_xact_lock(
            20261206, 104
        ) AS acquired
    `);

    assert.equal(
        lock.rows[0].acquired,
        true,
        "Another integration operation is active."
    );

    await client.query(`
        LOCK TABLE
            public.orders,
            public.order_items,
            public.cart_items,
            public.favorites,
            public.plants,
            public.payment_attempts,
            public.payment_transactions,
            public.payment_webhook_events,
            public.order_fulfillments
        IN ACCESS EXCLUSIVE MODE
    `);

    await client.query(`
        LOCK TABLE public.users IN SHARE MODE
    `);

    for (const table of EMPTY_TABLES) {

        const result = await client.query(`
            SELECT count(*)::integer AS count
            FROM public.${table}
        `);

        assert.equal(
            result.rows[0].count,
            0,
            `Unexpected existing data in ${table}`
        );
    }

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
            price,
            stock,
            reserved_stock,
            is_active
        FROM public.plants
        ORDER BY id
    `);

    assert.deepEqual(plants.rows, [
        {
            id: 1,
            name: "Test Monstera",
            price: "499.00",
            stock: 10,
            reserved_stock: 0,
            is_active: true
        },
        {
            id: 2,
            name: "Test Snake Plant",
            price: "299.00",
            stock: 0,
            reserved_stock: 0,
            is_active: true
        },
        {
            id: 3,
            name: "Test Archived Plant",
            price: "399.00",
            stock: 5,
            reserved_stock: 0,
            is_active: false
        }
    ]);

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

    console.log("Database baseline: PASSED");
}

// ==================================================
// 2. CREATE INVENTORY RESERVATION
// ==================================================

async function reserveStock(client) {

    const result = await client.query(`
        UPDATE public.plants
        SET reserved_stock = reserved_stock + $1
        WHERE id = $2
          AND is_active IS TRUE
          AND stock - reserved_stock >= $1
        RETURNING
            id,
            stock,
            reserved_stock
    `, [3, 1]);

    assert.equal(result.rowCount, 1);

    assert.equal(result.rows[0].stock, 10);

    assert.equal(
        result.rows[0].reserved_stock,
        3
    );

    console.log("Inventory reservation: PASSED");
}

// ==================================================
// 3. CREATE PENDING ORDER
// ==================================================

async function createOrder(client) {

    const result = await client.query(`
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
            $3,
            'pending',
            'pending',
            FALSE,
            $2,
            0,
            0,
            0,
            $4,
            $5,
            'active',
            statement_timestamp(),
            statement_timestamp()
                + interval '15 minutes'
        )
        RETURNING *
    `, [
        1,
        "1497.00",
        "Synthetic address - no real delivery",
        "tpp_fulfillment_fixture_001",
        "a".repeat(64)
    ]);

    assert.equal(result.rowCount, 1);

    const order = result.rows[0];

    assert.ok(Number.isInteger(order.id));

    assert.equal(order.status, "pending");

    assert.equal(
        order.reservation_status,
        "active"
    );

    console.log("Pending order: PASSED");

    return order;
}

// ==================================================
// 4. CREATE ORDER ITEMS AND CART FIXTURES
// ==================================================

async function createOrderItems(client, orderId) {

    const result = await client.query(`
        INSERT INTO public.order_items (
            order_id,
            plant_id,
            quantity,
            price
        )
        VALUES ($1, $2, $3, $4)
        RETURNING id
    `, [
        orderId,
        1,
        3,
        "499.00"
    ]);

    assert.equal(result.rowCount, 1);

    console.log("Order items: PASSED");
}

async function createCartFixtures(client) {

    const result = await client.query(`
        INSERT INTO public.cart_items (
            user_id,
            plant_id,
            quantity
        )
        VALUES
            ($1, $2, $3),
            ($4, $2, $5)
        RETURNING id
    `, [
        1,
        1,
        5,
        2,
        2
    ]);

    assert.equal(result.rowCount, 2);

    console.log("Cart fixtures: PASSED");
}

// ==================================================
// 5. CREATE SYNTHETIC PAYMENT ATTEMPT
// ==================================================

async function createPaymentAttempt(client, orderId) {

    const result = await client.query(`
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
        "tpp_fixture_receipt_001",
        "149700",
        "order_TPPFixture001"
    ]);

    assert.equal(result.rowCount, 1);

    const attempt = result.rows[0];

    assert.equal(attempt.state, "captured");

    assert.equal(
        String(attempt.amount_paise),
        "149700"
    );

    console.log("Payment attempt: PASSED");

    return attempt;
}

// ==================================================
// 6. CREATE SYNTHETIC PAYMENT TRANSACTION
// ==================================================

async function createPaymentTransaction(
    client,
    attemptId
) {

    const result = await client.query(`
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
        "pay_TPPFixture001",
        "149700"
    ]);

    assert.equal(result.rowCount, 1);

    const payment = result.rows[0];

    assert.equal(
        payment.provider_status,
        "captured"
    );

    assert.equal(
        payment.processing_status,
        "observed"
    );

    assert.equal(
        String(payment.amount_refunded_paise),
        "0"
    );

    console.log("Payment transaction: PASSED");

    return payment;
}

// ==================================================
// 7. VALIDATE FIXTURE CONSISTENCY
// ==================================================

async function validateFixtures(client, references) {

    const result = await client.query(`
        SELECT
            o.id AS order_id,
            o.user_id,
            o.total_amount,
            o.status,
            o.payment_status,
            o.reservation_status,
            o.inventory_deducted,
            o.reservation_expires_at >
                clock_timestamp() AS reservation_live,
            a.id AS attempt_id,
            a.amount_paise AS attempt_amount,
            a.currency AS attempt_currency,
            a.state AS attempt_state,
            a.razorpay_order_id,
            t.id AS transaction_id,
            t.amount_paise AS transaction_amount,
            t.currency AS transaction_currency,
            t.razorpay_payment_id,
            t.provider_status,
            t.processing_status,
            t.amount_refunded_paise
        FROM public.orders o
        JOIN public.payment_attempts a
          ON a.order_id = o.id
        JOIN public.payment_transactions t
          ON t.payment_attempt_id = a.id
        WHERE o.id = $1
    `, [references.orderId]);

    assert.equal(result.rowCount, 1);

    const row = result.rows[0];

    assert.equal(row.user_id, 1);

    assert.equal(row.total_amount, "1497.00");

    assert.equal(row.status, "pending");

    assert.equal(row.payment_status, "pending");

    assert.equal(row.reservation_status, "active");

    assert.equal(row.inventory_deducted, false);

    assert.equal(row.reservation_live, true);

    assert.equal(
        String(row.attempt_id),
        references.attemptId
    );

    assert.equal(
        String(row.transaction_id),
        references.transactionId
    );

    assert.equal(
        String(row.attempt_amount),
        "149700"
    );

    assert.equal(
        String(row.transaction_amount),
        "149700"
    );

    assert.equal(row.attempt_currency, "INR");

    assert.equal(row.transaction_currency, "INR");

    assert.equal(row.attempt_state, "captured");

    assert.equal(row.provider_status, "captured");

    assert.equal(row.processing_status, "observed");

    assert.equal(
        row.razorpay_order_id,
        "order_TPPFixture001"
    );

    assert.equal(
        row.razorpay_payment_id,
        references.providerPaymentId
    );

    assert.equal(
        String(row.amount_refunded_paise),
        "0"
    );

    const items = await client.query(`
        SELECT plant_id, quantity, price
        FROM public.order_items
        WHERE order_id = $1
    `, [references.orderId]);

    assert.deepEqual(items.rows, [
        {
            plant_id: 1,
            quantity: 3,
            price: "499.00"
        }
    ]);

    const inventory = await client.query(`
        SELECT
            stock,
            reserved_stock,
            stock - reserved_stock
                AS available_stock
        FROM public.plants
        WHERE id = 1
    `);

    assert.deepEqual(inventory.rows, [
        {
            stock: 10,
            reserved_stock: 3,
            available_stock: 7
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
            quantity: 5
        },
        {
            user_id: 2,
            plant_id: 1,
            quantity: 2
        }
    ]);

    const consistency = await client.query(`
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

    assert.equal(consistency.rowCount, 0);

    const ledger = await client.query(`
        SELECT count(*)::integer AS count
        FROM public.order_fulfillments
    `);

    assert.equal(ledger.rows[0].count, 0);

    console.log("Financial consistency: PASSED");

    console.log("Reservation consistency: PASSED");

    console.log("Fixture relationships: PASSED");

    console.log("Empty fulfillment ledger: PASSED");
}

// ==================================================
// 8. MAIN TRANSACTION
// ==================================================

async function main() {

    if (
        process.env.FULFILLMENT_FIXTURE_APPROVAL
        !== "COMMIT_LOCAL_FIXTURES"
    ) {
        throw new Error(
            "Explicit fixture commit authorization required."
        );
    }

    const pool = createFulfillmentPool();

    let client;

    let transactionStarted = false;

    let commitAttempted = false;

    let discardConnection;

    let references;

    try {

        client = await pool.connect();

        await client.query("BEGIN");

        transactionStarted = true;

        await client.query(`
            SET LOCAL lock_timeout = '5s'
        `);

        await client.query(`
            SET LOCAL statement_timeout = '30s'
        `);

        await validateBaseline(client);

        await reserveStock(client);

        const order = await createOrder(client);

        await createOrderItems(client, order.id);

        await createCartFixtures(client);

        const attempt = await createPaymentAttempt(
            client,
            order.id
        );

        const payment =
            await createPaymentTransaction(
                client,
                attempt.id
            );

        references = {
            customerId: 1,
            orderId: order.id,
            attemptId: String(attempt.id),
            transactionId: String(payment.id),
            providerPaymentId:
                payment.razorpay_payment_id
        };

        await validateFixtures(client, references);

        commitAttempted = true;

        await client.query("COMMIT");

        transactionStarted = false;

        console.log("Fixture transaction: COMMITTED");

        client.release();

        client = undefined;

        // Verify persistence through a new checkout.

        client = await pool.connect();

        await client.query("BEGIN READ ONLY");

        transactionStarted = true;

        await validateFixtures(client, references);

        await client.query("ROLLBACK");

        transactionStarted = false;

        console.log(
            "\n===== FULFILLMENT REFERENCES ====="
        );

        console.log(
            JSON.stringify(references, null, 2)
        );

        console.log(
            "\n===== H.7.5(C.3) PASSED ====="
        );

        console.log("Synthetic fixtures: COMMITTED");

        console.log("Committed state: VERIFIED");

        console.log("Actual fulfillment: NOT EXECUTED");

        console.log("Actual Razorpay requests: NONE");

        console.log("Production changes: NONE");

    } catch (error) {

        if (commitAttempted) {

            console.error(
                "Commit was attempted. Inspect database state before retrying."
            );

            discardConnection = error;
        }

        if (client && transactionStarted) {

            try {

                await client.query("ROLLBACK");

                console.log("Rollback command completed.");

            } catch (rollbackError) {

                discardConnection = rollbackError;

                console.error(
                    "Rollback failed. Connection will be discarded."
                );
            }
        }

        throw error;

    } finally {

        if (client) {

            client.release(discardConnection);
        }

        await pool.end();
    }
}

main().catch(error => {

    console.error(
        "Fixture preparation failed:",
        error.code || error.name,
        error.message
    );

    process.exitCode = 1;
});