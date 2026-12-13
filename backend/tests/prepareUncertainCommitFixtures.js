"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const {
    createFulfillmentPool
} = require("../utils/fulfillmentDbSafety");

const {
    runTransaction
} = require("../utils/orderLifecycle");

const {
    reserveInventory,
    assertReservationConsistency
} = require("../utils/inventoryReservation");

const CUSTOMER_ID = 1;

const EXPECTED_HASH =
    "eb014d0f7dc70d1664b79a1cafff5055c12c5e5a8a51da69e9e6da73056d3a31";

const FIXTURE = Object.freeze({
    plantId: 1,
    quantity: 2,
    price: "499.00",
    total: "998.00",
    amountPaise: "99800",
    currency: "INR",
    idempotencyKey: "tpp_uncertain_fixture_003",
    receipt: "tpp_uncertain_receipt_003",
    providerOrderId: "order_TPPUncertain003",
    providerPaymentId: "pay_TPPUncertain003",
    fingerprint: "c".repeat(64)
});

const TABLES = Object.freeze([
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
]);

// ==================================================
// 1. COMPLETE DATABASE SNAPSHOT
// ==================================================

async function readSnapshot(client) {

    const snapshot = {};

    const tables = await client.query(`
        SELECT tablename
        FROM pg_catalog.pg_tables
        WHERE schemaname = 'public'
        ORDER BY tablename
    `);

    assert.deepEqual(
        tables.rows.map(row => row.tablename),
        [...TABLES].sort()
    );

    for (const table of TABLES) {

        const result = await client.query(`
            SELECT to_jsonb(t)::text AS record
            FROM public.${table} t
            ORDER BY to_jsonb(t)::text
        `);

        snapshot[table] = result.rows.map(
            row => row.record
        );
    }

    return snapshot;
}

function snapshotHash(snapshot) {

    return crypto
        .createHash("sha256")
        .update(JSON.stringify(snapshot))
        .digest("hex");
}

// ==================================================
// 2. DATABASE IDENTITY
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
// 3. SYNTHETIC FIXTURE BASELINE
// ==================================================

async function validateBaseline(client) {

    await verifyIdentity(client);

    const snapshot = await readSnapshot(client);

    const hash = snapshotHash(snapshot);

    assert.equal(
        hash,
        EXPECTED_HASH,
        "Database differs from verified replay baseline."
    );

    console.log("Previous SHA256 baseline: VERIFIED");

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

    const orders = await client.query(`
        SELECT
            id,
            user_id,
            status,
            payment_status,
            inventory_deducted,
            reservation_status
        FROM public.orders
        ORDER BY id
    `);

    assert.deepEqual(orders.rows, [
        {
            id: 385,
            user_id: 1,
            status: "confirmed",
            payment_status: "paid",
            inventory_deducted: true,
            reservation_status: "consumed"
        },
        {
            id: 386,
            user_id: 2,
            status: "confirmed",
            payment_status: "paid",
            inventory_deducted: true,
            reservation_status: "consumed"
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
        }
    ]);

    assert.equal(snapshot.orders.length, 2);
    assert.equal(snapshot.order_items.length, 2);
    assert.equal(snapshot.payment_attempts.length, 2);
    assert.equal(snapshot.payment_transactions.length, 2);
    assert.equal(snapshot.order_fulfillments.length, 2);
    assert.equal(snapshot.payment_webhook_events.length, 0);

    await assertReservationConsistency(client);

    console.log("Synthetic customers: VERIFIED");
    console.log("Existing orders: VERIFIED");
    console.log("Inventory baseline: VERIFIED");
    console.log("Cart baseline: VERIFIED");
    console.log("Reservation consistency: VERIFIED");

    return snapshot;
}

// ==================================================
// 4. INSERT SYNTHETIC ORDER
// ==================================================

async function insertOrder(client) {

    const result = await client.query(`
        INSERT INTO public.orders (
            user_id,
            total_amount,
            subtotal_amount,
            bundle_discount,
            percentage_discount,
            shipping_fee,
            shipping_address,
            status,
            payment_status,
            inventory_deducted,
            idempotency_key,
            checkout_fingerprint,
            reservation_status,
            reserved_at,
            reservation_expires_at
        )
        VALUES (
            $1,
            998.00,
            998.00,
            0.00,
            0.00,
            0.00,
            'Synthetic uncertain commit test address',
            'pending',
            'pending',
            FALSE,
            $2,
            $3,
            'active',
            statement_timestamp(),
            statement_timestamp() + interval '15 minutes'
        )
        RETURNING id
    `, [
        CUSTOMER_ID,
        FIXTURE.idempotencyKey,
        FIXTURE.fingerprint
    ]);

    assert.equal(result.rowCount, 1);

    return result.rows[0].id;
}

// ==================================================
// 5. INSERT ORDER ITEM
// ==================================================

async function insertOrderItem(client, orderId) {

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
        FIXTURE.plantId,
        FIXTURE.quantity,
        FIXTURE.price
    ]);

    assert.equal(result.rowCount, 1);
}

// ==================================================
// 6. INSERT SYNTHETIC PAYMENT ATTEMPT
// ==================================================

async function insertAttempt(client, orderId) {

    const result = await client.query(`
        INSERT INTO public.payment_attempts (
            order_id,
            receipt,
            amount_paise,
            currency,
            razorpay_order_id,
            provider_linked_at,
            state
        )
        VALUES (
            $1,
            $2,
            $3,
            $4,
            $5,
            statement_timestamp(),
            'captured'
        )
        RETURNING id
    `, [
        orderId,
        FIXTURE.receipt,
        FIXTURE.amountPaise,
        FIXTURE.currency,
        FIXTURE.providerOrderId
    ]);

    assert.equal(result.rowCount, 1);

    return String(result.rows[0].id);
}

// ==================================================
// 7. INSERT SYNTHETIC CAPTURE EVIDENCE
// ==================================================

async function insertPayment(client, attemptId) {

    const result = await client.query(`
        INSERT INTO public.payment_transactions (
            payment_attempt_id,
            razorpay_payment_id,
            amount_paise,
            currency,
            provider_status,
            processing_status,
            amount_refunded_paise,
            verified_at
        )
        VALUES (
            $1,
            $2,
            $3,
            $4,
            'captured',
            'observed',
            0,
            statement_timestamp()
        )
        RETURNING id
    `, [
        attemptId,
        FIXTURE.providerPaymentId,
        FIXTURE.amountPaise,
        FIXTURE.currency
    ]);

    assert.equal(result.rowCount, 1);

    return String(result.rows[0].id);
}

// ==================================================
// 8. VERIFY EXISTING RECORDS REMAIN UNCHANGED
// ==================================================

async function verifyPreservation(client, baseline) {

    const current = await readSnapshot(client);

    const changedTables = new Set([
        "plants",
        "orders",
        "order_items",
        "payment_attempts",
        "payment_transactions"
    ]);

    for (const table of TABLES) {

        if (!changedTables.has(table)) {

            assert.deepEqual(
                current[table],
                baseline[table],
                `Unexpected change in ${table}`
            );
        }
    }

    const appendedTables = [
        "orders",
        "order_items",
        "payment_attempts",
        "payment_transactions"
    ];

    for (const table of appendedTables) {

        assert.equal(
            current[table].length,
            baseline[table].length + 1
        );

        for (const record of baseline[table]) {

            assert.ok(
                current[table].includes(record),
                `Existing record changed in ${table}`
            );
        }
    }

    const originalPlants = baseline.plants.map(
        JSON.parse
    );

    const currentPlants = current.plants.map(
        JSON.parse
    );

    for (const original of originalPlants) {

        const actual = currentPlants.find(
            plant => plant.id === original.id
        );

        assert.ok(actual);

        const expected = {
            ...original
        };

        if (original.id === FIXTURE.plantId) {

            expected.reserved_stock = 2;
        }

        assert.deepEqual(actual, expected);
    }

    console.log("Existing transaction records: PRESERVED");
    console.log("Existing fulfillment ledger: PRESERVED");
    console.log("Cart records: PRESERVED");
    console.log("Unrelated tables: UNCHANGED");
}

// ==================================================
// 9. VERIFY THIRD FIXTURE
// ==================================================

async function verifyFixture(client, reference) {

    const result = await client.query(`
        SELECT
            o.id AS order_id,
            o.user_id,
            o.total_amount,
            o.status,
            o.payment_status,
            o.inventory_deducted,
            o.reservation_status,
            o.idempotency_key,

            o.reservation_expires_at >
                clock_timestamp() AS reservation_live,

            a.id AS attempt_id,
            a.state AS attempt_state,
            a.razorpay_order_id,

            t.id AS transaction_id,
            t.razorpay_payment_id,
            t.amount_paise,
            t.currency,
            t.provider_status,
            t.processing_status,
            t.amount_refunded_paise,

            oi.quantity,
            oi.price,

            p.stock,
            p.reserved_stock,

            p.stock - p.reserved_stock
                AS available_stock

        FROM public.orders o

        JOIN public.order_items oi
          ON oi.order_id = o.id

        JOIN public.plants p
          ON p.id = oi.plant_id

        JOIN public.payment_attempts a
          ON a.order_id = o.id

        JOIN public.payment_transactions t
          ON t.payment_attempt_id = a.id

        WHERE o.id = $1
          AND a.id = $2
          AND t.id = $3
          AND p.id = 1

    `, [
        reference.orderId,
        reference.attemptId,
        reference.transactionId
    ]);

    assert.equal(result.rowCount, 1);

    const row = result.rows[0];

    assert.equal(row.user_id, CUSTOMER_ID);
    assert.equal(row.total_amount, FIXTURE.total);

    assert.equal(row.status, "pending");
    assert.equal(row.payment_status, "pending");
    assert.equal(row.inventory_deducted, false);
    assert.equal(row.reservation_status, "active");
    assert.equal(row.reservation_live, true);

    assert.equal(
        row.idempotency_key,
        FIXTURE.idempotencyKey
    );

    assert.equal(row.attempt_state, "captured");

    assert.equal(
        row.razorpay_order_id,
        FIXTURE.providerOrderId
    );

    assert.equal(
        row.razorpay_payment_id,
        FIXTURE.providerPaymentId
    );

    assert.equal(
        String(row.amount_paise),
        FIXTURE.amountPaise
    );

    assert.equal(row.currency, "INR");
    assert.equal(row.provider_status, "captured");
    assert.equal(row.processing_status, "observed");

    assert.equal(
        String(row.amount_refunded_paise),
        "0"
    );

    assert.equal(row.quantity, 2);
    assert.equal(row.price, "499.00");

    assert.equal(row.stock, 5);
    assert.equal(row.reserved_stock, 2);
    assert.equal(row.available_stock, 3);

    const ledger = await client.query(`
        SELECT order_id
        FROM public.order_fulfillments
        ORDER BY order_id
    `);

    assert.deepEqual(ledger.rows, [
        { order_id: 385 },
        { order_id: 386 }
    ]);

    await assertReservationConsistency(client);

    return row;
}

// ==================================================
// 10. PREPARE FIXTURE ATOMICALLY
// ==================================================

async function prepareFixture(pool) {

    return runTransaction(pool, async client => {

        await verifyIdentity(client);

        await client.query(`
            SELECT pg_advisory_xact_lock(
                20261208,
                703
            )
        `);

        await client.query(`
            SELECT pg_advisory_xact_lock(
                90211,
                $1
            )
        `, [CUSTOMER_ID]);

        // Lock fixture tables against concurrent writes
        // during the baseline and preservation checks.

        await client.query(`
            LOCK TABLE
                public.users,
                public.plants,
                public.orders,
                public.order_items,
                public.cart_items,
                public.payment_attempts,
                public.payment_transactions,
                public.order_fulfillments
            IN SHARE ROW EXCLUSIVE MODE
        `);

        const baseline = await validateBaseline(client);

        await reserveInventory(client, [
            {
                plant_id: FIXTURE.plantId,
                quantity: FIXTURE.quantity
            }
        ]);

        console.log("Inventory reservation: PASSED");

        const orderId = await insertOrder(client);

        await insertOrderItem(client, orderId);

        const attemptId = await insertAttempt(
            client,
            orderId
        );

        const transactionId = await insertPayment(
            client,
            attemptId
        );

        const reference = Object.freeze({
            orderId,
            attemptId,
            transactionId,
            providerPaymentId:
                FIXTURE.providerPaymentId
        });

        await verifyFixture(client, reference);

        await verifyPreservation(client, baseline);

        console.log("Pre-commit validation: PASSED");

        return {
            reference,
            baseline
        };
    });
}

// ==================================================
// 11. INDEPENDENT POST-COMMIT AUDIT
// ==================================================

async function postCommitAudit(
    pool,
    reference,
    baseline
) {

    const client = await pool.connect();

    let started = false;
    let discard;

    try {

        await client.query(`
            BEGIN ISOLATION LEVEL
            REPEATABLE READ READ ONLY
        `);

        started = true;

        await verifyIdentity(client);

        const state = await verifyFixture(
            client,
            reference
        );

        await verifyPreservation(
            client,
            baseline
        );

        const snapshot = await readSnapshot(client);

        await client.query("ROLLBACK");

        started = false;

        return {
            state,
            hash: snapshotHash(snapshot)
        };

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
// 12. MAIN
// ==================================================

async function main() {

    if (
        process.env.FULFILLMENT_UNCERTAIN_APPROVAL !==
        "PREPARE_LOCAL_UNCERTAIN"
    ) {

        throw new Error(
            "Explicit fixture approval required."
        );
    }

    const pool = createFulfillmentPool();

    try {

        console.log(
            "\n===== THIRD SYNTHETIC FIXTURE ====="
        );

        const {
            reference,
            baseline
        } = await prepareFixture(pool);

        console.log("Fixture transaction: COMMITTED");

        console.log(
            "\n===== INDEPENDENT POST-COMMIT AUDIT ====="
        );

        const audit = await postCommitAudit(
            pool,
            reference,
            baseline
        );

        console.table([{
            order_id: audit.state.order_id,
            status: audit.state.status,
            payment_status:
                audit.state.payment_status,
            reservation:
                audit.state.reservation_status,
            stock: audit.state.stock,
            reserved: audit.state.reserved_stock,
            available: audit.state.available_stock
        }]);

        console.log(
            "\n===== GENERATED PAYMENT REFERENCE ====="
        );

        console.log(
            JSON.stringify(reference, null, 2)
        );

        console.log(
            "New baseline SHA256:",
            audit.hash
        );

        console.log(
            "\n===== H.7.5(E.6.C) PASSED ====="
        );

        console.log("Third fixture: COMMITTED");
        console.log("Orders: 3");
        console.log("Order items: 3");
        console.log("Payment attempts: 3");
        console.log("Payment transactions: 3");
        console.log("Fulfillment records: 2");
        console.log("Physical stock: 5");
        console.log("Reserved stock: 2");
        console.log("Available stock: 3");
        console.log("Existing fulfillments: PRESERVED");
        console.log("Reservation consistency: PASSED");
        console.log("Actual Razorpay requests: NONE");
        console.log("Production changes: NONE");

    } finally {

        await pool.end();
    }
}

main().catch(error => {

    console.error(
        "Fixture preparation stopped:",
        error.code || error.name,
        error.message
    );

    console.error(
        "Inspect committed state before retrying."
    );

    process.exitCode = 1;
});