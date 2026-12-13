"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const {
    createFulfillmentPool
} = require("../utils/fulfillmentDbSafety");

const {
    assertReservationConsistency
} = require("../utils/inventoryReservation");

const EXPECTED_HASH =
    "cc938829feb0e3dcc8b0ee3dbe05621e8fa80c0e078380e615ee7e7593f7d3bd";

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
// 1. DATABASE IDENTITY
// ==================================================

async function verifyIdentity(client) {

    const result = await client.query(`
        SELECT
            current_database() AS database_name,
            host(inet_server_addr()) AS host,
            inet_server_port() AS port,
            current_setting(
                'transaction_read_only'
            ) AS read_only
    `);

    assert.deepEqual(result.rows[0], {
        database_name: "plant_park_fulfillment_test",
        host: "127.0.0.1",
        port: 5432,
        read_only: "on"
    });

    console.table(result.rows);

    console.log("A01 Database identity: PASS");
    console.log("A02 Read-only transaction: PASS");
}

// ==================================================
// 2. SCHEMA AND SNAPSHOT
// ==================================================

async function readSnapshot(client) {

    const result = await client.query(`
        SELECT tablename
        FROM pg_catalog.pg_tables
        WHERE schemaname = 'public'
        ORDER BY tablename
    `);

    assert.deepEqual(
        result.rows.map(row => row.tablename),
        [...TABLES].sort()
    );

    console.log("A03 Exact schema tables: PASS");

    const snapshot = {};

    for (const table of TABLES) {

        const rows = await client.query(`
            SELECT to_jsonb(t)::text AS record
            FROM public.${table} t
            ORDER BY to_jsonb(t)::text
        `);

        snapshot[table] = rows.rows.map(
            row => row.record
        );
    }

    const hash = crypto
        .createHash("sha256")
        .update(JSON.stringify(snapshot))
        .digest("hex");

    assert.equal(
        hash,
        EXPECTED_HASH,
        "Database baseline has changed."
    );

    console.log("Baseline SHA256:", hash);
    console.log("A04 Complete snapshot: PASS");

    return snapshot;
}

// ==================================================
// 3. TABLE COUNTS
// ==================================================

function verifyCounts(snapshot) {

    const expected = {
        users: 2,
        categories: 1,
        plants: 3,
        orders: 3,
        order_items: 3,
        payment_attempts: 3,
        payment_transactions: 3,
        order_fulfillments: 3,
        cart_items: 0,
        favorites: 0,
        payment_webhook_events: 0
    };

    const report = [];

    for (const [table, count] of
        Object.entries(expected)) {

        assert.equal(
            snapshot[table].length,
            count,
            `Unexpected count in ${table}`
        );

        report.push({
            table,
            expected: count,
            actual: snapshot[table].length
        });
    }

    console.table(report);

    console.log("A05 Fixture counts: PASS");
}

// ==================================================
// 4. ORDER STATE
// ==================================================

async function verifyOrders(client) {

    const result = await client.query(`
        SELECT
            id,
            user_id,
            status,
            payment_status,
            inventory_deducted,
            reservation_status,
            total_amount
        FROM public.orders
        ORDER BY id
    `);

    assert.deepEqual(
        result.rows.map(row => row.id),
        [385, 386, 387]
    );

    for (const row of result.rows) {

        assert.equal(row.status, "confirmed");

        assert.equal(
            row.payment_status,
            "paid"
        );

        assert.equal(
            row.inventory_deducted,
            true
        );

        assert.equal(
            row.reservation_status,
            "consumed"
        );
    }

    console.table(result.rows);

    console.log("A06 Completed orders: PASS");
}

// ==================================================
// 5. PAYMENT AND FULFILLMENT BINDINGS
// ==================================================

async function verifyPayments(client) {

    const result = await client.query(`
        SELECT
            o.id AS order_id,

            a.id AS attempt_id,
            a.state AS attempt_state,

            t.id AS transaction_id,
            t.provider_status,
            t.processing_status,
            t.amount_refunded_paise,

            f.id AS fulfillment_id,
            f.amount_paise,

            (
                f.amount_paise = a.amount_paise
                AND f.amount_paise = t.amount_paise
                AND f.amount_paise = o.total_amount * 100
                AND f.currency = 'INR'
                AND a.currency = 'INR'
                AND t.currency = 'INR'
                AND o.razorpay_order_id =
                    a.razorpay_order_id
                AND o.razorpay_payment_id =
                    t.razorpay_payment_id
            ) AS binding_valid

        FROM public.orders o

        JOIN public.payment_attempts a
            ON a.order_id = o.id

        JOIN public.payment_transactions t
            ON t.payment_attempt_id = a.id

        JOIN public.order_fulfillments f
            ON f.order_id = o.id
            AND f.payment_attempt_id = a.id
            AND f.payment_transaction_id = t.id

        ORDER BY o.id
    `);

    assert.equal(result.rowCount, 3);

    for (const row of result.rows) {

        assert.equal(
            row.attempt_state,
            "completed"
        );

        assert.equal(
            row.provider_status,
            "captured"
        );

        assert.equal(
            row.processing_status,
            "completed"
        );

        assert.equal(
            String(row.amount_refunded_paise),
            "0"
        );

        assert.equal(row.binding_valid, true);
    }

    console.table(result.rows);

    console.log("A07 Payment bindings: PASS");
}

// ==================================================
// 6. FINANCIAL RECONCILIATION
// ==================================================

async function verifyFinancials(client) {

    const result = await client.query(`
        SELECT

            (
                SELECT SUM(total_amount) * 100
                FROM public.orders
            ) AS order_paise,

            (
                SELECT SUM(amount_paise)
                FROM public.payment_transactions
            ) AS payment_paise,

            (
                SELECT SUM(amount_paise)
                FROM public.order_fulfillments
            ) AS fulfillment_paise,

            (
                SELECT SUM(oi.quantity)
                FROM public.order_items oi
                JOIN public.order_fulfillments f
                    ON f.order_id = oi.order_id
            ) AS fulfilled_quantity
    `);

    const row = result.rows[0];

    assert.equal(
        Number(row.order_paise),
        349300
    );

    assert.equal(
        Number(row.payment_paise),
        349300
    );

    assert.equal(
        Number(row.fulfillment_paise),
        349300
    );

    assert.equal(
        Number(row.fulfilled_quantity),
        7
    );

    console.table(result.rows);

    console.log("A08 Financial reconciliation: PASS");
}

// ==================================================
// 7. INVENTORY
// ==================================================

async function verifyInventory(client) {

    const result = await client.query(`
        SELECT
            id,
            stock,
            reserved_stock,
            stock - reserved_stock
                AS available_stock,
            is_active
        FROM public.plants
        ORDER BY id
    `);

    assert.deepEqual(result.rows, [
        {
            id: 1,
            stock: 3,
            reserved_stock: 0,
            available_stock: 3,
            is_active: true
        },
        {
            id: 2,
            stock: 0,
            reserved_stock: 0,
            available_stock: 0,
            is_active: true
        },
        {
            id: 3,
            stock: 5,
            reserved_stock: 0,
            available_stock: 5,
            is_active: false
        }
    ]);

    console.table(result.rows);

    console.log("A09 Inventory baseline: PASS");

    await assertReservationConsistency(client);

    console.log("A10 Reservation consistency: PASS");
}

// ==================================================
// 8. DATABASE CONSTRAINTS
// ==================================================

async function verifyConstraints(client) {

    const result = await client.query(`
        SELECT
            conrelid::regclass::text
                AS table_name,
            conname,
            convalidated
        FROM pg_constraint
        WHERE connamespace =
            'public'::regnamespace
        ORDER BY table_name, conname
    `);

    assert.ok(result.rowCount > 0);

    assert.ok(
        result.rows.every(
            row => row.convalidated === true
        )
    );

    console.log(
        "Validated constraints:",
        result.rowCount
    );

    console.log("A11 Database constraints: PASS");
}

// ==================================================
// 9. FULFILLMENT UNIQUE INDEXES
// ==================================================

async function verifyUniqueIndexes(client) {

    const result = await client.query(`
        SELECT
            i.indexrelid::regclass::text
                AS index_name,

            pg_get_indexdef(i.indexrelid)
                AS definition

        FROM pg_index i

        WHERE i.indrelid =
            'public.order_fulfillments'::regclass

          AND i.indisunique
          AND i.indisvalid
          AND i.indisready
          AND i.indpred IS NULL
    `);

    const columns = [
        "order_id",
        "payment_attempt_id",
        "payment_transaction_id"
    ];

    for (const column of columns) {

        assert.ok(
            result.rows.some(row =>
                row.definition.includes(
                    `(${column})`
                )
            ),
            `Missing unique index: ${column}`
        );
    }

    console.table(result.rows);

    console.log("A12 Fulfillment uniqueness: PASS");
}

// ==================================================
// 10. APPEND-ONLY TRIGGERS
// ==================================================

async function verifyTriggers(client) {

    const result = await client.query(`
        SELECT
            tgname AS trigger_name,
            tgenabled AS enabled,
            pg_get_triggerdef(oid)
                AS definition

        FROM pg_trigger

        WHERE tgrelid =
            'public.order_fulfillments'::regclass

          AND NOT tgisinternal
    `);

    const enabled = result.rows.filter(
        row =>
            row.enabled === "O" ||
            row.enabled === "A"
    );

    assert.ok(
        enabled.some(row =>
            row.definition.includes("UPDATE") &&
            row.definition.includes("DELETE")
        )
    );

    assert.ok(
        enabled.some(row =>
            row.definition.includes("TRUNCATE")
        )
    );

    console.table(result.rows);

    console.log("A13 Append-only triggers: PASS");
}

// ==================================================
// 11. POSTGRESQL CONFIGURATION
// ==================================================

async function inspectConfiguration(client) {

    const result = await client.query(`
        SELECT
            name,
            setting,
            unit
        FROM pg_settings
        WHERE name IN (
            'server_version',
            'max_connections',
            'superuser_reserved_connections',
            'reserved_connections',
            'default_transaction_isolation',
            'deadlock_timeout',
            'lock_timeout',
            'statement_timeout',
            'idle_in_transaction_session_timeout',
            'max_locks_per_transaction'
        )
        ORDER BY name
    `);

    console.table(result.rows);

    const settings = Object.fromEntries(
        result.rows.map(row => [
            row.name,
            row.setting
        ])
    );

    const maximum = Number(
        settings.max_connections
    );

    assert.ok(
        Number.isInteger(maximum) &&
        maximum > 0
    );

    console.log("A14 Configuration inspection: PASS");

    return settings;
}

// ==================================================
// 12. CONNECTION CAPACITY
// ==================================================

async function inspectConnections(
    client,
    settings
) {

    const result = await client.query(`
        SELECT

            COUNT(*) FILTER (
                WHERE backend_type =
                    'client backend'
            )::integer AS total_connections,

            COUNT(*) FILTER (
                WHERE backend_type =
                    'client backend'
                  AND datname =
                    current_database()
            )::integer AS test_db_connections,

            COUNT(*) FILTER (
                WHERE backend_type =
                    'client backend'
                  AND state = 'active'
            )::integer AS active_connections

        FROM pg_stat_activity
    `);

    const row = result.rows[0];

    const maximum = Number(
        settings.max_connections
    );

    const reserved = Number(
        settings.superuser_reserved_connections
    ) + Number(
        settings.reserved_connections || 0
    );

    const estimatedHeadroom = Math.max(
        0,
        maximum -
        reserved -
        row.total_connections
    );

    console.table([{
        max_connections: maximum,
        reserved_connections: reserved,
        total_connections:
            row.total_connections,
        test_db_connections:
            row.test_db_connections,
        active_connections:
            row.active_connections,
        estimated_headroom:
            estimatedHeadroom
    }]);

    assert.ok(
        estimatedHeadroom >= 5,
        "Insufficient estimated connection capacity."
    );

    console.log("A15 Connection headroom: PASS");
}

// ==================================================
// 13. LOCK INSPECTION
// ==================================================

async function inspectLocks(client) {

    const result = await client.query(`
        SELECT
            pid,
            state,
            wait_event_type,
            wait_event,

            pg_blocking_pids(pid)
                AS blocking_pids

        FROM pg_stat_activity

        WHERE datname = current_database()
          AND pid <> pg_backend_pid()
    `);

    console.table(result.rows);

    const blocked = result.rows.filter(
        row => row.blocking_pids.length > 0
    );

    assert.equal(
        blocked.length,
        0,
        "Existing blocked sessions detected."
    );

    assert.equal(
        result.rows.length,
        0,
        "Other test database sessions detected."
    );

    console.log("A16 Session and lock inspection: PASS");
}

// ==================================================
// 14. MAIN
// ==================================================

async function main() {

    assert.equal(
        process.env.FULFILLMENT_CONCURRENCY_APPROVAL,
        "TEST_LOCAL_CONCURRENCY_PREFLIGHT"
    );

    const pool = createFulfillmentPool();

    let client;
    let discard;

    try {

        client = await pool.connect();

        await client.query(`
            BEGIN ISOLATION LEVEL
            REPEATABLE READ READ ONLY
        `);

        await client.query(`
            SET LOCAL statement_timeout = '15s'
        `);

        await client.query(`
            SET LOCAL lock_timeout = '5s'
        `);

        console.log(
            "\n===== DATABASE SAFETY ====="
        );

        await verifyIdentity(client);

        console.log(
            "\n===== BASELINE SNAPSHOT ====="
        );

        const snapshot =
            await readSnapshot(client);

        verifyCounts(snapshot);

        console.log(
            "\n===== FINANCIAL AND INVENTORY AUDIT ====="
        );

        await verifyOrders(client);
        await verifyPayments(client);
        await verifyFinancials(client);
        await verifyInventory(client);

        console.log(
            "\n===== DATABASE PROTECTION ====="
        );

        await verifyConstraints(client);
        await verifyUniqueIndexes(client);
        await verifyTriggers(client);

        console.log(
            "\n===== CONCURRENCY CONFIGURATION ====="
        );

        const settings =
            await inspectConfiguration(client);

        await inspectConnections(
            client,
            settings
        );

        await inspectLocks(client);

        await client.query("ROLLBACK");

        console.log(
            "\n===== H.7.6(A) PASSED ====="
        );

        console.log("Assertions: 16/16");
        console.log("Database identity: VERIFIED");
        console.log("Baseline SHA256: IDENTICAL");
        console.log("Table snapshots: 18/18");
        console.log("Financial consistency: PASSED");
        console.log("Inventory consistency: PASSED");
        console.log("Connection inspection: PASSED");
        console.log("Existing blocked sessions: 0");
        console.log("Other test database sessions: 0");
        console.log("Database mutations: NONE");
        console.log("Actual Razorpay requests: NONE");
        console.log("Production changes: NONE");

    } catch (error) {

        if (client) {

            try {

                await client.query("ROLLBACK");

            } catch (rollbackError) {

                discard = rollbackError;
            }
        }

        throw error;

    } finally {

        if (client) {

            client.release(discard);
        }

        await pool.end();
    }
}

main().catch(error => {

    console.error(
        "Concurrency preflight stopped:",
        error.code || error.name,
        error.message
    );

    process.exitCode = 1;
});