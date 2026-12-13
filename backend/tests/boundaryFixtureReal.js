"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const {
    createBoundaryPool,
    verifyBoundaryDatabase
} = require("../utils/boundaryDbSafety");

const {
    createOrder,
    runTransaction
} = require("../utils/orderLifecycle");

const {
    assertReservationConsistency
} = require("../utils/inventoryReservation");

// ==================================================
// 1. FIXTURE CONFIGURATION
// ==================================================

const FIXTURE = Object.freeze({

    customerName: "Boundary Test Customer",

    email: "boundary-customer@example.test",

    categoryName: "Boundary Test Plants",

    plantName: "Boundary Test Monstera",

    price: "499.00",

    stock: 10,

    quantity: 2,

    idempotencyKey: "tpp_boundary_checkout_fixture_001",

    shippingAddress:
        "Synthetic Boundary Test Address, India"

});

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
// 2. DATABASE SNAPSHOT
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
// 3. READ-ONLY TRANSACTION
// ==================================================

async function readOnly(pool, operation) {

    const client = await pool.connect();

    let discard = false;

    try {

        await verifyBoundaryDatabase(client);

        await client.query(`
            BEGIN ISOLATION LEVEL
            REPEATABLE READ READ ONLY
        `);

        const result = await operation(client);

        await client.query("ROLLBACK");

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
// 4. PRESERVED PAYMENT EVIDENCE
// ==================================================

async function verifyPreservedEvidence(client) {

    const order = await client.query(`
        SELECT
            id,
            user_id,
            status,
            payment_status,
            reservation_status,
            inventory_deducted
        FROM public.orders
        WHERE id = 391
    `);

    assert.equal(order.rowCount, 1);

    assert.deepEqual(order.rows[0], {

        id: 391,

        user_id: 1,

        status: "pending",

        payment_status: "pending",

        reservation_status: "active",

        inventory_deducted: false

    });

    const attempt = await client.query(`
        SELECT
            id::text AS id,
            order_id,
            state,
            amount_paise::text AS amount,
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

        razorpay_order_id: null,

        provider_linked_at: null

    });

    const finance = await client.query(`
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

    await assertReservationConsistency(client);
}

// ==================================================
// 5. BASELINE PREFLIGHT
// ==================================================

async function preflight(pool) {

    return readOnly(pool, async client => {

        await verifyPreservedEvidence(client);

        const existing = await client.query(`
            SELECT

                (
                    SELECT COUNT(*)::integer
                    FROM public.users
                    WHERE LOWER(email) = LOWER($1)
                ) AS customers,

                (
                    SELECT COUNT(*)::integer
                    FROM public.categories
                    WHERE name = $2
                ) AS categories,

                (
                    SELECT COUNT(*)::integer
                    FROM public.plants
                    WHERE name = $3
                ) AS plants,

                (
                    SELECT COUNT(*)::integer
                    FROM public.orders
                    WHERE idempotency_key = $4
                ) AS orders
        `, [

            FIXTURE.email,

            FIXTURE.categoryName,

            FIXTURE.plantName,

            FIXTURE.idempotencyKey

        ]);

        assert.deepEqual(existing.rows[0], {

            customers: 0,

            categories: 0,

            plants: 0,

            orders: 0

        }, "Fixture already exists. Do not duplicate.");

        return snapshot(client);
    });
}

// ==================================================
// 6. CREATE INDEPENDENT FIXTURE
// ==================================================

async function createFixture(pool) {

    return runTransaction(pool, async client => {

        await verifyBoundaryDatabase(client);

        // Serialize fixture creation.

        await client.query(`
            SELECT pg_advisory_xact_lock(20261208, 601)
        `);

        const existing = await client.query(`
            SELECT id
            FROM public.users
            WHERE LOWER(email) = LOWER($1)
        `, [FIXTURE.email]);

        assert.equal(existing.rowCount, 0);

        // A. Create synthetic customer.

        const customer = await client.query(`
            INSERT INTO public.users (
                name,
                email
            )
            VALUES ($1, $2)
            RETURNING id
        `, [

            FIXTURE.customerName,

            FIXTURE.email

        ]);

        const customerId = customer.rows[0].id;

        // B. Create independent category.

        const category = await client.query(`
            INSERT INTO public.categories (
                name,
                description
            )
            VALUES ($1, $2)
            RETURNING id
        `, [

            FIXTURE.categoryName,

            "Synthetic boundary testing only"

        ]);

        const categoryId = category.rows[0].id;

        // C. Create independent inventory.

        const plant = await client.query(`
            INSERT INTO public.plants (
                name,
                description,
                price,
                stock,
                reserved_stock,
                category_id,
                is_active
            )
            VALUES (
                $1,
                $2,
                $3,
                $4,
                0,
                $5,
                TRUE
            )
            RETURNING id
        `, [

            FIXTURE.plantName,

            "Independent synthetic test plant",

            FIXTURE.price,

            FIXTURE.stock,

            categoryId

        ]);

        const plantId = plant.rows[0].id;

        // D. Create synthetic cart.

        await client.query(`
            INSERT INTO public.cart_items (
                user_id,
                plant_id,
                quantity
            )
            VALUES ($1, $2, $3)
        `, [

            customerId,

            plantId,

            FIXTURE.quantity

        ]);

        await assertReservationConsistency(client);

        return {

            customerId,

            categoryId,

            plantId

        };
    });
}

// ==================================================
// 7. CREATE CHECKOUT USING ACTUAL SERVICE
// ==================================================

async function createCheckout(pool, fixture) {

    await createOrder(

        pool,

        fixture.customerId,

        FIXTURE.idempotencyKey,

        {

            shipping_address: FIXTURE.shippingAddress

        }

    );

    // Read the persisted order instead of assuming
    // the checkout service response structure.

    return readOnly(pool, async client => {

        const result = await client.query(`
            SELECT id
            FROM public.orders
            WHERE user_id = $1
              AND idempotency_key = $2
        `, [

            fixture.customerId,

            FIXTURE.idempotencyKey

        ]);

        assert.equal(result.rowCount, 1);

        return result.rows[0].id;
    });
}

// ==================================================
// 8. VERIFY INDEPENDENT CHECKOUT
// ==================================================

async function verifyCheckout(pool, fixture, orderId) {

    return readOnly(pool, async client => {

        await verifyPreservedEvidence(client);

        const order = await client.query(`
            SELECT
                id,
                user_id,
                status,
                payment_status,
                reservation_status,
                inventory_deducted,
                total_amount::text AS total_amount,
                reservation_expires_at >
                    clock_timestamp() AS reservation_valid
            FROM public.orders
            WHERE id = $1
        `, [orderId]);

        assert.equal(order.rowCount, 1);

        assert.deepEqual(order.rows[0], {

            id: orderId,

            user_id: fixture.customerId,

            status: "pending",

            payment_status: "pending",

            reservation_status: "active",

            inventory_deducted: false,

            total_amount: "998.00",

            reservation_valid: true

        });

        const inventory = await client.query(`
            SELECT
                stock,
                reserved_stock,
                stock - reserved_stock
                    AS available_stock
            FROM public.plants
            WHERE id = $1
        `, [fixture.plantId]);

        assert.deepEqual(inventory.rows[0], {

            stock: 10,

            reserved_stock: 2,

            available_stock: 8

        });

        const items = await client.query(`
            SELECT plant_id, quantity
            FROM public.order_items
            WHERE order_id = $1
        `, [orderId]);

        assert.deepEqual(items.rows, [{

            plant_id: fixture.plantId,

            quantity: 2

        }]);

        const cart = await client.query(`
            SELECT plant_id, quantity
            FROM public.cart_items
            WHERE user_id = $1
        `, [fixture.customerId]);

        assert.deepEqual(cart.rows, [{

            plant_id: fixture.plantId,

            quantity: 2

        }]);

        const attempts = await client.query(`
            SELECT COUNT(*)::integer AS count
            FROM public.payment_attempts
            WHERE order_id = $1
        `, [orderId]);

        assert.equal(attempts.rows[0].count, 0);

        await assertReservationConsistency(client);

        return snapshot(client);
    });
}

// ==================================================
// 9. VERIFY EXISTING RECORDS ARE UNCHANGED
// ==================================================

function verifyIsolation(before, after) {

    const expectedAdditions = {

        users: 1,

        categories: 1,

        plants: 1,

        cart_items: 1,

        orders: 1,

        order_items: 1

    };

    for (const table of TABLES) {

        const original = before.data[table];

        const current = after.data[table];

        const expected =
            expectedAdditions[table] || 0;

        assert.equal(

            current.length,

            original.length + expected,

            `Unexpected row count in ${table}`

        );

        const currentRecords = new Set(current);

        for (const record of original) {

            assert.ok(

                currentRecords.has(record),

                `Existing record changed in ${table}`

            );
        }

        if (expected === 0) {

            assert.deepEqual(

                current,

                original,

                `Unexpected changes in ${table}`

            );
        }
    }
}

// ==================================================
// 10. MAIN
// ==================================================

async function main() {

    assert.equal(

        process.env.BOUNDARY_FIXTURE_APPROVAL,

        "CREATE_INDEPENDENT_BOUNDARY_FIXTURE"

    );

    const pool = createBoundaryPool();

    try {

        console.log("\n===== BASELINE PREFLIGHT =====");

        const before = await preflight(pool);

        console.log("Initial SHA256:", before.hash);

        console.log("Existing fixture records: NONE");

        console.log("\n===== CREATE FIXTURE =====");

        const fixture = await createFixture(pool);

        console.log("Customer ID:", fixture.customerId);

        console.log("Category ID:", fixture.categoryId);

        console.log("Plant ID:", fixture.plantId);

        console.log("\n===== CREATE CHECKOUT =====");

        const orderId = await createCheckout(

            pool,

            fixture

        );

        console.log("Order ID:", orderId);

        console.log("\n===== INDEPENDENT AUDIT =====");

        const after = await verifyCheckout(

            pool,

            fixture,

            orderId

        );

        verifyIsolation(before, after);

        console.log("\n===== PHASE I.2.E.4.C.6.B PASSED =====");

        console.log("CUSTOMER_ID=" + fixture.customerId);

        console.log("CATEGORY_ID=" + fixture.categoryId);

        console.log("PLANT_ID=" + fixture.plantId);

        console.log("ORDER_ID=" + orderId);

        console.log("Order total: INR 998");

        console.log("Physical stock: 10");

        console.log("Reserved stock: 2");

        console.log("Available stock: 8");

        console.log("New payment attempts: 0");

        console.log("Existing order 391: UNCHANGED");

        console.log("Payment attempt 142: UNCHANGED");

        console.log("All pre-existing records: UNCHANGED");

        console.log("Other 12 tables: UNCHANGED");

        console.log("Existing fulfillments: 6");

        console.log("Fulfilled financial total: INR 5137");

        console.log(

            "FINAL_BASELINE_SHA256=" + after.hash

        );

        console.log("Actual Razorpay requests: NONE");

        console.log("Production changes: NONE");

    } finally {

        await pool.end();
    }
}

main().catch(error => {

    console.error(

        "Boundary fixture creation stopped:",

        error.code || error.name,

        error.message

    );

    console.error(

        "Inspect committed fixture records before retrying."

    );

    process.exitCode = 1;
});