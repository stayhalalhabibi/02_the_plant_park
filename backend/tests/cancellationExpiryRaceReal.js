"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const {
    createFulfillmentPool
} = require("../utils/fulfillmentDbSafety");

const {
    cancelOrder,
    expireOrder
} = require("../utils/orderCancellation");

const {
    reserveInventory,
    assertReservationConsistency
} = require("../utils/inventoryReservation");

const ORDER_ID = 391;
const CUSTOMER_ID = 1;
const PLANT_ID = 1;

const EXPECTED_HASH =
    "7ae4e49892e2e03a22a404c00f3c0f8df51acffe243d9ab38124aef1e16b4977";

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

async function transaction(
    pool,
    operation,
    readOnly = false
) {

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
// 5. CONNECTION PREFLIGHT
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
            "Distinct PostgreSQL backends: VERIFIED"
        );

    } finally {

        if (second) second.release();
        if (first) first.release();
    }
}

// ==================================================
// 6. PREPARE SYNTHETIC RESERVATION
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
            "expired"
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
// 7. EXECUTE COMPETING REQUESTS
// ==================================================

async function executeRace(pool) {

    const operations = Array.from(
        { length: 10 },
        (_, index) => {

            const mode = index % 2 === 0
                ? "cancelled"
                : "expired";

            return {
                mode,

                execute: () =>
                    mode === "cancelled"
                        ? cancelOrder(
                            pool,
                            CUSTOMER_ID,
                            ORDER_ID
                        )
                        : expireOrder(
                            pool,
                            CUSTOMER_ID,
                            ORDER_ID
                        )
            };
        }
    );

    const results = await Promise.allSettled(
        operations.map(operation =>
            operation.execute()
        )
    );

    const records = results.map(
        (result, index) => ({
            mode: operations[index].mode,
            ...result
        })
    );

    const successful = records.filter(
        record => record.status === "fulfilled"
    );

    const rejected = records.filter(
        record => record.status === "rejected"
    );

    const originals = successful.filter(
        record => record.value.replayed === false
    );

    const replays = successful.filter(
        record => record.value.replayed === true
    );

    console.table(records.map(record => ({
        operation: record.mode,
        outcome: record.status,
        replayed: record.value?.replayed,
        code: record.reason?.code
    })));

    assert.equal(successful.length, 5);
    assert.equal(rejected.length, 5);
    assert.equal(originals.length, 1);
    assert.equal(replays.length, 4);

    const winner = originals[0].mode;

    for (const record of successful) {

        assert.equal(record.mode, winner);

        assert.equal(
            record.value.order.id,
            ORDER_ID
        );

        assert.equal(
            record.value.order.status,
            winner
        );

        if (winner === "cancelled") {

            assert.equal(
                record.value.cancelled,
                true
            );

        } else {

            assert.equal(
                record.value.expired,
                true
            );
        }
    }

    for (const record of rejected) {

        assert.notEqual(record.mode, winner);

        assert.equal(
            record.reason.code,
            "ORDER_NOT_CANCELLABLE"
        );
    }

    return winner;
}

// ==================================================
// 8. INDEPENDENT DATABASE AUDIT
// ==================================================

async function audit(pool, before, winner) {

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

        assert.equal(order.status, winner);
        assert.equal(order.payment_status, "pending");
        assert.equal(order.reservation_status, "released");
        assert.equal(order.inventory_deducted, false);

        assert.ok(order.reservation_released_at);

        await verifyInventory(client, 0);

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
// 9. MAIN TEST
// ==================================================

async function main() {

    assert.equal(
        process.env.FULFILLMENT_EXPIRY_APPROVAL,
        "TEST_CANCELLATION_EXPIRY_RACE"
    );

    const pool = createFulfillmentPool();

    let fixtureCommitted = false;

    try {

        console.log("\n===== CONNECTION PREFLIGHT =====");

        await verifyConnections(pool);

        console.log("\n===== FIXTURE PREPARATION =====");

        const before = await prepareFixture(pool);

        fixtureCommitted = true;

        console.log("Synthetic reservation: COMMITTED");

        console.log("\n===== CONCURRENT RACE =====");

        const winner = await executeRace(pool);

        console.log("Winning operation:", winner);

        console.log("\n===== INDEPENDENT AUDIT =====");

        const final = await audit(
            pool,
            before,
            winner
        );

        console.log("\n===== TERMINAL STATE REPLAYS =====");

        const winningService =
            winner === "cancelled"
                ? cancelOrder
                : expireOrder;

        const losingService =
            winner === "cancelled"
                ? expireOrder
                : cancelOrder;

        for (let i = 0; i < 10; i++) {

            const replay = await winningService(
                pool,
                CUSTOMER_ID,
                ORDER_ID
            );

            assert.equal(replay.replayed, true);

            await assert.rejects(
                () => losingService(
                    pool,
                    CUSTOMER_ID,
                    ORDER_ID
                ),
                {
                    code: "ORDER_NOT_CANCELLABLE"
                }
            );
        }

        const replayAudit = await audit(
            pool,
            before,
            winner
        );

        assert.equal(
            replayAudit.hash,
            final.hash
        );

        console.log(
            "\n===== PHASE I.2.E.3.B PASSED ====="
        );

        console.log("Concurrent requests: 10/10");
        console.log("Winning operation:", winner);
        console.log("Original release: 1");
        console.log("Idempotent replays: 4");
        console.log("Expected conflicts: 5");
        console.log("Unexpected failures: 0");
        console.log("Additional winning replays: 10/10");
        console.log("Additional losing rejections: 10/10");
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

    } catch (error) {

        if (fixtureCommitted) {

            console.error(
                "Fixture committed. Inspect database " +
                "state before retrying."
            );
        }

        throw error;

    } finally {

        await pool.end();
    }
}

main().catch(error => {

    console.error(
        "Cancellation-expiry race failed:",
        error.code || error.name,
        error.message
    );

    process.exitCode = 1;
});