"use strict";

const {
    test,
    before,
    after,
    afterEach
} = require("node:test");

const assert = require("node:assert/strict");
const { Pool } = require("pg");

const {
    setTimeout: delay
} = require("node:timers/promises");

const {
    verifyTestDatabase
} = require("../utils/integrationDbSafety");

const {
    acquireCheckoutLock
} = require("../utils/checkoutIdempotency");

// ==========================================
// 1. ENVIRONMENT SAFETY
// ==========================================

assert.equal(process.env.NODE_ENV, "test");

assert.equal(
    process.env.RUN_REAL_INTEGRATION,
    "yes"
);

assert.ok(
    !process.env.DATABASE_URL,
    "DATABASE_URL is prohibited"
);

assert.ok(
    process.env.INTEGRATION_DB_PASSWORD,
    "Local integration password required"
);

const pool = new Pool({
    host: "127.0.0.1",
    port: 5432,
    database: "plant_park_integration_test",
    user: "postgres",
    password: process.env.INTEGRATION_DB_PASSWORD,
    ssl: false,
    max: 4,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 5000,
    application_name: "tpp_checkout_lock_test"
});

const connections = new Set();

const TABLES = [
    "users",
    "categories",
    "plants",
    "cart_items",
    "favorites",
    "orders",
    "order_items",
    "payment_attempts",
    "payment_transactions",
    "payment_webhook_events",
    "order_fulfillments",
    "admins",
    "admin_permissions",
    "admin_permission_assignments",
    "admin_audit_logs",
    "admin_auth_verifications",
    "admin_invitations",
    "auth_verifications"
];

let baseline;

// ==========================================
// 2. VERIFIED DATABASE CONNECTIONS
// ==========================================

async function connect() {

    const client = await pool.connect();

    try {

        await verifyTestDatabase(client);

        connections.add(client);

        return client;

    } catch (error) {

        client.release(error);
        throw error;
    }
}

async function begin(client, timeout = "3s") {

    await client.query("BEGIN READ ONLY");

    await client.query(
        "SELECT set_config('lock_timeout', $1, true)",
        [timeout]
    );

    await client.query(
        "SET LOCAL statement_timeout = '8s'"
    );
}

async function snapshot() {

    const client = await connect();

    try {

        await client.query(
            "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"
        );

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

        await client.query("ROLLBACK");

        return result;

    } finally {

        await dispose(client);
    }
}

async function dispose(client) {

    if (!connections.has(client)) {
        return;
    }

    connections.delete(client);

    let failure;

    try {

        await client.query("ROLLBACK");

    } catch (error) {

        failure = error;

    } finally {

        client.release(failure);
    }
}

async function releaseAll() {

    await Promise.all(
        [...connections].map(dispose)
    );
}

async function assertLockAvailable(customerId) {

    const client = await connect();

    try {

        await begin(client);

        const result = await client.query(
            `SELECT pg_try_advisory_xact_lock(
                $1::integer,
                $2::integer
            ) AS acquired`,
            [90211, customerId]
        );

        assert.equal(
            result.rows[0].acquired,
            true
        );

    } finally {

        await dispose(client);
    }
}

// ==========================================
// 3. VERIFY ACTUAL LOCK WAIT
// ==========================================

async function waitUntilBlocked(observer, pid) {

    const deadline = Date.now() + 1500;

    while (Date.now() < deadline) {

        const result = await observer.query(
            `SELECT EXISTS (
                SELECT 1
                FROM pg_locks
                WHERE pid = $1
                  AND locktype = 'advisory'
                  AND granted = false
            ) AS blocked`,
            [pid]
        );

        if (result.rows[0].blocked) {
            return;
        }

        await delay(20);
    }

    assert.fail(
        "Expected advisory lock wait was not observed"
    );
}

// ==========================================
// 4. TEST LIFECYCLE
// ==========================================

before(async () => {

    baseline = await snapshot();

    assert.equal(baseline.users.length, 2);
    assert.equal(baseline.categories.length, 1);
    assert.equal(baseline.plants.length, 3);

    const users = baseline.users.map(JSON.parse);

    assert.deepEqual(
        users.map(user => user.email).sort(),
        [
            "customer-a@example.test",
            "customer-b@example.test"
        ]
    );

    assert.deepEqual(
        users.map(user => user.id).sort(),
        [1, 2]
    );

    for (const table of TABLES) {

        if (!["users", "categories", "plants"]
            .includes(table)) {

            assert.equal(
                baseline[table].length,
                0,
                `Unexpected records in ${table}`
            );
        }
    }

    const plants = baseline.plants
        .map(JSON.parse)
        .sort((a, b) => a.id - b.id);

    assert.deepEqual(
        plants.map(p => [
            p.id,
            p.name,
            p.stock,
            p.reserved_stock,
            p.is_active
        ]),
        [
            [1, "Test Monstera", 10, 0, true],
            [2, "Test Snake Plant", 0, 0, true],
            [3, "Test Archived Plant", 5, 0, false]
        ]
    );

    console.log(
        "PASS: Safe synthetic database baseline"
    );
});

afterEach(async () => {

    await releaseAll();

    assert.deepEqual(
        await snapshot(),
        baseline,
        "Database records changed during lock test"
    );

    console.log(
        "PASS: All 18 table snapshots unchanged"
    );
});

after(async () => {

    try {

        await releaseAll();

    } finally {

        await pool.end();
    }
});

// ==========================================
// 5. REAL LOCK TESTS
// ==========================================

test("L01: acquire actual customer advisory lock",
    async () => {

        const client = await connect();

        await begin(client);

        await acquireCheckoutLock(client, 1);

        const result = await client.query(`
            SELECT EXISTS (
                SELECT 1
                FROM pg_locks
                WHERE pid = pg_backend_pid()
                  AND locktype = 'advisory'
                  AND classid = 90211
                  AND objid = 1
                  AND objsubid = 2
                  AND granted
            ) AS acquired
        `);

        assert.equal(
            result.rows[0].acquired,
            true
        );
    }
);

test("L02: another transaction cannot acquire same lock",
    async () => {

        const holder = await connect();
        const contender = await connect();

        await begin(holder);
        await begin(contender);

        await acquireCheckoutLock(holder, 1);

        const result = await contender.query(
            `SELECT pg_try_advisory_xact_lock(
                90211, 1
            ) AS acquired`
        );

        assert.equal(
            result.rows[0].acquired,
            false
        );
    }
);

test("L03: different customers acquire independent locks",
    async () => {

        const first = await connect();
        const second = await connect();

        await begin(first);
        await begin(second);

        await acquireCheckoutLock(first, 1);
        await acquireCheckoutLock(second, 2);
    }
);

test("L04: waiting transaction continues after COMMIT",
    async () => {

        const holder = await connect();
        const waiter = await connect();
        const observer = await connect();

        await begin(holder);
        await begin(waiter);

        await acquireCheckoutLock(holder, 1);

        const pid = (
            await waiter.query(
                "SELECT pg_backend_pid() AS pid"
            )
        ).rows[0].pid;

        const waiting = acquireCheckoutLock(
            waiter, 1
        ).then(
            () => ({ success: true }),
            error => ({ success: false, error })
        );

        try {

            await waitUntilBlocked(observer, pid);

        } finally {

            await holder.query("COMMIT");
        }

        const result = await waiting;

        assert.equal(
            result.success,
            true,
            result.error?.message
        );
    }
);

test("L05: waiting transaction continues after ROLLBACK",
    async () => {

        const holder = await connect();
        const waiter = await connect();
        const observer = await connect();

        await begin(holder);
        await begin(waiter);

        await acquireCheckoutLock(holder, 1);

        const pid = (
            await waiter.query(
                "SELECT pg_backend_pid() AS pid"
            )
        ).rows[0].pid;

        const waiting = acquireCheckoutLock(
            waiter, 1
        ).then(
            () => ({ success: true }),
            error => ({ success: false, error })
        );

        try {

            await waitUntilBlocked(observer, pid);

        } finally {

            await holder.query("ROLLBACK");
        }

        const result = await waiting;

        assert.equal(
            result.success,
            true,
            result.error?.message
        );
    }
);

test("L06: real PostgreSQL lock timeout",
    async () => {

        const holder = await connect();
        const contender = await connect();

        await begin(holder);
        await begin(contender, "200ms");

        await acquireCheckoutLock(holder, 1);

        await assert.rejects(
            acquireCheckoutLock(contender, 1),
            error => error.code === "55P03"
        );

        await contender.query("ROLLBACK");
    }
);

test("L07: successful retry after lock timeout",
    async () => {

        const holder = await connect();
        const contender = await connect();

        await begin(holder);
        await begin(contender, "200ms");

        await acquireCheckoutLock(holder, 1);

        await assert.rejects(
            acquireCheckoutLock(contender, 1),
            error => error.code === "55P03"
        );

        await contender.query("ROLLBACK");
        await holder.query("COMMIT");

        await begin(contender);

        await acquireCheckoutLock(contender, 1);
    }
);

test("L08: SQL failure followed by rollback releases lock",
    async () => {

        const holder = await connect();

        await begin(holder);

        await acquireCheckoutLock(holder, 1);

        await assert.rejects(
            holder.query("SELECT 1 / 0"),
            error => error.code === "22012"
        );

        await holder.query("ROLLBACK");

        await assertLockAvailable(1);
    }
);

test("L09: committed transaction releases customer lock",
    async () => {

        const holder = await connect();

        await begin(holder);

        await acquireCheckoutLock(holder, 1);

        await holder.query("COMMIT");

        await assertLockAvailable(1);
    }
);

test("L10: repeated lock acquisition and release",
    async () => {

        const first = await connect();
        const second = await connect();

        for (let round = 1; round <= 20; round++) {

            await begin(first);
            await acquireCheckoutLock(first, 1);
            await first.query("COMMIT");

            await begin(second);
            await acquireCheckoutLock(second, 1);
            await second.query("ROLLBACK");
        }

        await assertLockAvailable(1);

        console.log(
            "PASS: 20 repeated lock lifecycle rounds"
        );
    }
);