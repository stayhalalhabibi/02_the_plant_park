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

const BASELINE_HASH =
    "cc938829feb0e3dcc8b0ee3dbe05621e8fa80c0e078380e615ee7e7593f7d3bd";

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

const BATCHES = Object.freeze({
    A: { requests: 10, previous: 0, customerId: 1 },
    B: { requests: 50, previous: 1, customerId: 2 },
    C: { requests: 100, previous: 2, customerId: 1 }
});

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

async function snapshot(client) {

    const result = {};

    for (const table of TABLES) {

        const rows = await client.query(`
            SELECT to_jsonb(t)::text AS record
            FROM public.${table} t
            ORDER BY to_jsonb(t)::text
        `);

        result[table] = rows.rows.map(
            row => row.record
        );
    }

    return result;
}

function hash(data) {

    return crypto
        .createHash("sha256")
        .update(JSON.stringify(data))
        .digest("hex");
}

async function validateBaseline(client, batch) {

    await verifyIdentity(client);

    const before = await snapshot(client);

    if (batch.previous === 0) {

        assert.equal(
            hash(before),
            BASELINE_HASH,
            "Original baseline changed."
        );

    } else {

        assert.equal(
            hash(before),
            process.env.FULFILLMENT_EXPECTED_BASELINE,
            "Previous batch baseline changed."
        );
    }

    const expected = 3 + batch.previous;

    for (const table of [
        "orders",
        "order_items",
        "payment_attempts",
        "payment_transactions",
        "order_fulfillments"
    ]) {

        assert.equal(
            before[table].length,
            expected,
            `Unexpected count: ${table}`
        );
    }

    assert.equal(before.cart_items.length, 0);
    assert.equal(before.payment_webhook_events.length, 0);

    const users = await client.query(`
        SELECT id, email
        FROM public.users
        ORDER BY id
    `);

    assert.deepEqual(users.rows, [
        { id: 1, email: "customer-a@example.test" },
        { id: 2, email: "customer-b@example.test" }
    ]);

    const invalidOrders = await client.query(`
        SELECT id
        FROM public.orders
        WHERE status IS DISTINCT FROM 'confirmed'
           OR payment_status IS DISTINCT FROM 'paid'
           OR reservation_status IS DISTINCT FROM 'consumed'
           OR inventory_deducted IS DISTINCT FROM TRUE
    `);

    assert.equal(invalidOrders.rowCount, 0);

    const inventory = await client.query(`
        SELECT id, stock, reserved_stock, is_active
        FROM public.plants
        ORDER BY id
    `);

    assert.deepEqual(inventory.rows, [
        {
            id: 1,
            stock: 3 - batch.previous,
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

    await assertReservationConsistency(client);

    return before;
}

async function prepareFixture(pool, name, batch) {

    return runTransaction(pool, async client => {

        await verifyIdentity(client);

        await client.query(`
            SELECT pg_advisory_xact_lock(
                20261208, 705
            )
        `);

        await client.query(`
            SELECT pg_advisory_xact_lock(
                90211, $1
            )
        `, [batch.customerId]);

        await client.query(`
            LOCK TABLE
                public.orders,
                public.order_items,
                public.plants,
                public.cart_items,
                public.payment_attempts,
                public.payment_transactions,
                public.order_fulfillments
            IN SHARE ROW EXCLUSIVE MODE
        `);

        const before =
            await validateBaseline(client, batch);

        console.log(
            "Baseline SHA256:", hash(before)
        );

        const key = `tpp_concurrency_fixture_${name}`;

        const address =
            `Synthetic concurrency test ${name}`;

        const fingerprint = crypto
            .createHash("sha256")
            .update(key)
            .digest("hex");

        const providerOrderId =
            `order_TPPConcurrency${name}`;

        const providerPaymentId =
            `pay_TPPConcurrency${name}`;

        const receipt =
            `tpp_concurrency_receipt_${name}`;

        await reserveInventory(client, [
            { plant_id: 1, quantity: 1 }
        ]);

        const order = await client.query(`
            INSERT INTO public.orders (
                user_id,
                subtotal_amount,
                bundle_discount,
                percentage_discount,
                shipping_fee,
                total_amount,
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
                499.00,
                0,
                0,
                49.00,
                548.00,
                $2,
                'pending',
                'pending',
                FALSE,
                $3,
                $4,
                'active',
                statement_timestamp(),
                statement_timestamp()
                    + INTERVAL '15 minutes'
            )
            RETURNING id, reservation_expires_at
        `, [
            batch.customerId,
            address,
            key,
            fingerprint
        ]);

        const orderId = order.rows[0].id;

        await client.query(`
            INSERT INTO public.order_items (
                order_id,
                plant_id,
                quantity,
                price
            )
            VALUES ($1, 1, 1, 499.00)
        `, [orderId]);

        await client.query(`
            INSERT INTO public.cart_items (
                user_id,
                plant_id,
                quantity
            )
            VALUES ($1, 1, 1)
        `, [batch.customerId]);

        const attempt = await client.query(`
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
                54800,
                'INR',
                $3,
                'captured',
                statement_timestamp()
            )
            RETURNING id
        `, [
            orderId,
            receipt,
            providerOrderId
        ]);

        const attemptId =
            String(attempt.rows[0].id);

        const payment = await client.query(`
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
                54800,
                'INR',
                'captured',
                'observed',
                0,
                statement_timestamp()
            )
            RETURNING id
        `, [
            attemptId,
            providerPaymentId
        ]);

        const transactionId =
            String(payment.rows[0].id);

        await assertReservationConsistency(client);

        const after = await snapshot(client);

        const insertedTables = new Set([
            "orders",
            "order_items",
            "cart_items",
            "payment_attempts",
            "payment_transactions"
        ]);

        for (const table of TABLES) {

            if (table === "plants") {
                continue;
            }

            if (insertedTables.has(table)) {

                assert.equal(
                    after[table].length,
                    before[table].length + 1
                );

                for (const record of before[table]) {

                    assert.ok(
                        after[table].includes(record),
                        `Existing record changed: ${table}`
                    );
                }

            } else {

                assert.deepEqual(
                    after[table],
                    before[table],
                    `Unexpected change: ${table}`
                );
            }
        }

        const inventory = await client.query(`
            SELECT stock, reserved_stock
            FROM public.plants
            WHERE id = 1
        `);

        assert.deepEqual(inventory.rows[0], {
            stock: 3 - batch.previous,
            reserved_stock: 1
        });

        const oldPlants = before.plants.map(JSON.parse);
        const newPlants = after.plants.map(JSON.parse);

        for (const oldPlant of oldPlants) {

            const current = newPlants.find(
                plant => plant.id === oldPlant.id
            );

            assert.ok(current);

            if (oldPlant.id === 1) {

                assert.deepEqual(current, {
                    ...oldPlant,
                    reserved_stock: 1
                });

            } else {

                assert.deepEqual(current, oldPlant);
            }
        }

        return {
            batch: name,
            requests: batch.requests,
            customerId: batch.customerId,
            orderId,
            attemptId,
            transactionId,
            providerPaymentId,
            amountPaise: 54800,
            reservationExpiresAt:
                order.rows[0].reservation_expires_at,
            fixtureHash: hash(after)
        };
    });
}

async function verifyCommittedFixture(pool, fixture) {

    const client = await pool.connect();

    let discard;

    try {

        await client.query(`
            BEGIN ISOLATION LEVEL
            REPEATABLE READ READ ONLY
        `);

        await verifyIdentity(client);

        const current = await snapshot(client);

        assert.equal(
            hash(current),
            fixture.fixtureHash
        );

        const result = await client.query(`
            SELECT
                o.id,
                o.status,
                o.payment_status,
                o.reservation_status,
                o.reservation_expires_at
                    > clock_timestamp()
                    AS reservation_live,
                a.state AS attempt_state,
                t.provider_status,
                t.processing_status,
                t.amount_paise
            FROM public.orders o
            JOIN public.payment_attempts a
                ON a.order_id = o.id
            JOIN public.payment_transactions t
                ON t.payment_attempt_id = a.id
            WHERE o.id = $1
              AND a.id = $2
              AND t.id = $3
        `, [
            fixture.orderId,
            fixture.attemptId,
            fixture.transactionId
        ]);

        assert.equal(result.rowCount, 1);

        const row = result.rows[0];

        assert.equal(row.status, "pending");
        assert.equal(row.payment_status, "pending");
        assert.equal(row.reservation_status, "active");
        assert.equal(row.reservation_live, true);
        assert.equal(row.attempt_state, "captured");
        assert.equal(row.provider_status, "captured");
        assert.equal(row.processing_status, "observed");
        assert.equal(String(row.amount_paise), "54800");

        await assertReservationConsistency(client);

        console.table(result.rows);

        await client.query("ROLLBACK");

    } catch (error) {

        try {
            await client.query("ROLLBACK");
        } catch (rollbackError) {
            discard = rollbackError;
        }

        throw error;

    } finally {

        client.release(discard);
    }
}

async function main() {

    assert.equal(
        process.env.FULFILLMENT_CONCURRENCY_APPROVAL,
        "PREPARE_LOCAL_CONCURRENCY_FIXTURE"
    );

    const name = process.argv[2];

    assert.ok(
        Object.hasOwn(BATCHES, name),
        "Batch must be A, B or C."
    );

    const batch = BATCHES[name];

    const pool = createFulfillmentPool();

    try {

        console.log(
            "\n===== CONCURRENCY FIXTURE PREPARATION ====="
        );

        const fixture =
            await prepareFixture(pool, name, batch);

        console.log(
            "Fixture transaction: COMMITTED"
        );

        console.log(
            "\n===== INDEPENDENT POST-COMMIT AUDIT ====="
        );

        await verifyCommittedFixture(pool, fixture);

        console.log(
            JSON.stringify(fixture, null, 2)
        );

        console.log(
            "\n===== H.7.6(B.2) PASSED ====="
        );

        console.log("Fixture: COMMITTED AND VERIFIED");
        console.log("Previous fulfillments: PRESERVED");
        console.log("Physical stock deduction: NONE");
        console.log("New reserved stock: 1");
        console.log("Synthetic payment: INR 548");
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
        "Inspect database state before retrying."
    );

    process.exitCode = 1;
});