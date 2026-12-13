"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const {
    createFulfillmentPool
} = require("../utils/fulfillmentDbSafety");

const {
    expireOrder
} = require("../utils/orderCancellation");

const {
    reserveInventory,
    assertReservationConsistency
} = require("../utils/inventoryReservation");

const ORDER_ID = 391;
const CUSTOMER_ID = 1;
const PLANT_ID = 1;
const REQUEST_COUNT = 10;

const EXPECTED_HASH =
    "2b1c2b947df807ac113a6ee002a234d4e196e3802fba1cc7dd76e9faff34a6d1";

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
// 3. TRANSACTION HELPER
// ==================================================

async function transaction(pool, operation) {

    const client = await pool.connect();

    let discard = false;

    try {

        await verifyIdentity(client);

        await client.query("BEGIN");

        await client.query(`
            SET LOCAL lock_timeout = '5s'
        `);

        await client.query(`
            SET LOCAL statement_timeout = '15s'
        `);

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
// 5. PREPARE COMMITTED EXPIRED RESERVATION
// ==================================================

async function prepareFixture(pool) {

    return transaction(pool, async client => {

        await client.query(`
            SELECT pg_advisory_xact_lock(90211, $1)
        `, [CUSTOMER_ID]);

        const before = await snapshot(client);

        assert.equal(before.hash, EXPECTED_HASH);

        assert.equal(
            before.data.order_fulfillments.length,
            6
        );

        await verifyInventory(client, 0);

        const order = await client.query(`
            SELECT *
            FROM public.orders
            WHERE id = $1
              AND user_id = $2
            FOR UPDATE
        `, [ORDER_ID, CUSTOMER_ID]);

        assert.equal(order.rowCount, 1);

        assert.equal(
            order.rows[0].status,
            "cancelled"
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

        const payment = await client.query(`
            SELECT id
            FROM public.payment_attempts
            WHERE order_id = $1
        `, [ORDER_ID]);

        assert.equal(payment.rowCount, 0);

        const items = await client.query(`
            SELECT plant_id, quantity
            FROM public.order_items
            WHERE order_id = $1
        `, [ORDER_ID]);

        assert.deepEqual(items.rows, [{
            plant_id: PLANT_ID,
            quantity: 1
        }]);

        await reserveInventory(
            client,
            items.rows
        );

        const updated = await client.query(`
            UPDATE public.orders
            SET
                status = 'pending',
                reservation_status = 'active',
                reserved_at =
                    clock_timestamp() - INTERVAL '16 minutes',
                reservation_expires_at =
                    clock_timestamp() - INTERVAL '1 minute',
                reservation_released_at = NULL
            WHERE id = $1
              AND status = 'cancelled'
              AND reservation_status = 'released'
            RETURNING id
        `, [ORDER_ID]);

        assert.equal(updated.rowCount, 1);

        await verifyInventory(client, 1);

        return before;
    });
}

// ==================================================
// 6. VERIFY INDEPENDENT CONNECTIONS
// ==================================================

async function verifyConnections(pool) {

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

        console.log(
            "Distinct PostgreSQL connections: VERIFIED"
        );

    } finally {

        if (second) second.release();
        if (first) first.release();
    }
}

// ==================================================
// 7. INDEPENDENT FINAL AUDIT
// ==================================================

async function audit(pool, before) {

    return transaction(pool, async client => {

        const result = await client.query(`
            SELECT
                status,
                payment_status,
                reservation_status,
                inventory_deducted,
                reservation_released_at
            FROM public.orders
            WHERE id = $1
        `, [ORDER_ID]);

        assert.equal(result.rowCount, 1);

        const order = result.rows[0];

        assert.equal(order.status, "expired");
        assert.equal(order.payment_status, "pending");
        assert.equal(order.reservation_status, "released");
        assert.equal(order.inventory_deducted, false);

        assert.ok(order.reservation_released_at);

        await verifyInventory(client, 0);

        const after = await snapshot(client);

        // Only order 391 may differ from the original
        // committed database baseline.

        for (const table of TABLES) {

            if (table === "orders") continue;

            assert.deepEqual(
                after.data[table],
                before.data[table],
                `Unexpected change in ${table}`
            );
        }

        const unrelatedBefore = before.data.orders
            .map(JSON.parse)
            .filter(row => row.id !== ORDER_ID);

        const unrelatedAfter = after.data.orders
            .map(JSON.parse)
            .filter(row => row.id !== ORDER_ID);

        assert.deepEqual(
            unrelatedAfter,
            unrelatedBefore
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
    });
}

// ==================================================
// 8. MAIN CONCURRENCY TEST
// ==================================================

async function main() {

    assert.equal(
        process.env.FULFILLMENT_EXPIRY_APPROVAL,
        "TEST_CONCURRENT_EXPIRY"
    );

    const pool = createFulfillmentPool();

    let fixtureCommitted = false;

    try {

        console.log("\n===== CONNECTION PREFLIGHT =====");

        await verifyConnections(pool);

        console.log("\n===== PREPARE SYNTHETIC FIXTURE =====");

        const before = await prepareFixture(pool);

        fixtureCommitted = true;

        console.log("Fixture: COMMITTED");
        console.log("Physical stock: 1");
        console.log("Reserved stock: 1");
        console.log("Available stock: 0");

        console.log("\n===== CONCURRENT EXPIRY REQUESTS =====");

        const started = performance.now();

        const results = await Promise.allSettled(
            Array.from(
                { length: REQUEST_COUNT },
                () => expireOrder(
                    pool,
                    CUSTOMER_ID,
                    ORDER_ID
                )
            )
        );

        const successful = results.filter(
            result => result.status === "fulfilled"
        );

        const failed = results.filter(
            result => result.status === "rejected"
        );

        for (const result of failed) {

            console.error(
                "Request failed:",
                result.reason?.code ||
                result.reason?.name
            );
        }

        assert.equal(failed.length, 0);
        assert.equal(successful.length, REQUEST_COUNT);

        const originals = successful.filter(
            result =>
                result.value.expired === true &&
                result.value.replayed === false
        );

        const replays = successful.filter(
            result =>
                result.value.expired === true &&
                result.value.replayed === true
        );

        assert.equal(originals.length, 1);
        assert.equal(replays.length, 9);

        for (const result of successful) {

            assert.equal(
                result.value.order.id,
                ORDER_ID
            );

            assert.equal(
                result.value.order.status,
                "expired"
            );
        }

        const elapsed = performance.now() - started;

        console.log(
            "Execution time:",
            elapsed.toFixed(2),
            "ms"
        );

        console.log("\n===== INDEPENDENT FINAL AUDIT =====");

        const final = await audit(pool, before);

        console.log("\n===== POST-COMMIT REPLAY =====");

        const replay = await expireOrder(
            pool,
            CUSTOMER_ID,
            ORDER_ID
        );

        assert.equal(replay.expired, true);
        assert.equal(replay.replayed, true);

        const replayAudit = await audit(pool, before);

        assert.equal(
            replayAudit.hash,
            final.hash
        );

        console.log("\n===== PHASE I.2.E.2.C PASSED =====");

        console.log("Concurrent requests: 10/10");
        console.log("Original expiry: 1");
        console.log("Idempotent replays: 9");
        console.log("Additional recovery replay: PASSED");
        console.log("Failed requests: 0");
        console.log("Duplicate inventory release: NONE");
        console.log("Physical stock: 1");
        console.log("Reserved stock: 0");
        console.log("Available stock: 1");
        console.log("Existing fulfillments: 6");
        console.log("Fulfilled financial total: INR 5137");
        console.log("Other 17 tables: UNCHANGED");
        console.log("Unrelated orders: UNCHANGED");

        console.log(
            "FINAL_BASELINE_SHA256=" + final.hash
        );

        console.log("Actual Razorpay requests: NONE");
        console.log("Production changes: NONE");

    } catch (error) {

        if (fixtureCommitted) {

            console.error(
                "Synthetic fixture was committed. " +
                "Inspect database state before retrying."
            );
        }

        throw error;

    } finally {

        await pool.end();
    }
}

main().catch(error => {

    console.error(
        "Concurrent expiry test failed:",
        error.code || error.name,
        error.message
    );

    process.exitCode = 1;
});