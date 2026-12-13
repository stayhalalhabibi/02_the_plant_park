
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { Pool } = require("pg");
const { randomUUID } = require("node:crypto");

const {
    setTimeout: delay
} = require("node:timers/promises");

const {
    TEST_DATABASE,
    validateTestConfig,
    verifyTestDatabase
} = require("../utils/integrationDbSafety");

const {
    InventoryError,
    reserveInventory
} = require("../utils/inventoryReservation");

// ======================================================
// 1. DATABASE SAFETY
// ======================================================

if (process.env.RUN_REAL_INTEGRATION !== "yes") {
    throw new Error("Explicit authorization required.");
}

if (!process.env.INTEGRATION_DB_PASSWORD) {
    throw new Error("Missing integration database password.");
}

const config = {
    host: "127.0.0.1",
    port: 5432,
    database: TEST_DATABASE,
    user: "postgres",
    password: process.env.INTEGRATION_DB_PASSWORD,
    ssl: false,
    max: 3,
    connectionTimeoutMillis: 5000,
    application_name: "tpp_inventory_locking_test"
};

validateTestConfig(config);

// ======================================================
// 2. WAIT FOR ACTUAL POSTGRESQL LOCK CONTENTION
// ======================================================

async function waitForBlocking(
    observer,
    blockedPid,
    blockingPid
) {

    const deadline = Date.now() + 5000;

    while (Date.now() < deadline) {

        const result = await observer.query(
            `
            SELECT
                $1::integer = ANY(
                    pg_blocking_pids($2::integer)
                ) AS blocked
            `,
            [blockingPid, blockedPid]
        );

        if (result.rows[0].blocked === true) {
            return true;
        }

        await delay(50);
    }

    throw new Error(
        "Expected PostgreSQL lock contention was not observed."
    );
}

// ======================================================
// 3. DETERMINISTIC LOCKING SCENARIOS
// ======================================================

async function runScenario(mode) {

    const pool = new Pool(config);

    const clients = [];

    let clientA;
    let clientB;
    let observer;

    let plantId;
    let pendingRequest;

    const plantName =
        `Lock Test ${randomUUID()}`;

    async function connect() {

        const client = await pool.connect();

        clients.push(client);

        await verifyTestDatabase(client);

        await client.query(
            "SET lock_timeout = '10s'"
        );

        await client.query(
            "SET statement_timeout = '15s'"
        );

        return client;
    }

    try {

        clientA = await connect();
        clientB = await connect();
        observer = await connect();

        // Create a dedicated synthetic plant.
        // Existing fixtures are not modified.

        const created = await observer.query(
            `
            INSERT INTO public.plants (
                name,
                price,
                stock,
                reserved_stock,
                is_active
            )
            VALUES (
                $1,
                499.00,
                10,
                0,
                TRUE
            )
            RETURNING id
            `,
            [plantName]
        );

        plantId = created.rows[0].id;

        const pidA = (
            await clientA.query(
                "SELECT pg_backend_pid() AS pid"
            )
        ).rows[0].pid;

        const pidB = (
            await clientB.query(
                "SELECT pg_backend_pid() AS pid"
            )
        ).rows[0].pid;

        assert.notEqual(pidA, pidB);

        // Transaction A acquires the plant lock.

        await clientA.query("BEGIN");

        await reserveInventory(
            clientA,
            [{
                plant_id: plantId,
                quantity: 6
            }]
        );

        // Transaction B attempts to reserve the same plant.

        await clientB.query("BEGIN");

        pendingRequest = reserveInventory(
            clientB,
            [{
                plant_id: plantId,
                quantity: 6
            }]
        ).then(
            value => ({
                success: true,
                value
            }),
            error => ({
                success: false,
                error
            })
        );

        // Verify that PostgreSQL itself reports
        // transaction B as blocked by transaction A.

        await waitForBlocking(
            observer,
            pidB,
            pidA
        );

        if (mode === "commit") {

            // A's reservation becomes visible to B.

            await clientA.query("COMMIT");

            const result = await pendingRequest;

            assert.equal(result.success, false);

            assert.ok(
                result.error instanceof InventoryError
            );

            assert.equal(
                result.error.code,
                "INSUFFICIENT_STOCK"
            );

            await clientB.query("ROLLBACK");

        } else if (mode === "rollback") {

            // A's reservation disappears.
            // B must now be able to reserve six units.

            await clientA.query("ROLLBACK");

            const result = await pendingRequest;

            if (!result.success) {
                throw result.error;
            }

            assert.equal(
                result.value[0].reserved_stock,
                6
            );

            await clientB.query("COMMIT");

        } else {

            throw new Error("Invalid test scenario.");
        }

        // Both scenarios must finish with six reserved
        // units and four physically unreserved units.

        const finalState = await observer.query(
            `
            SELECT
                stock,
                reserved_stock,
                stock - reserved_stock
                    AS available_stock
            FROM public.plants
            WHERE id = $1
            `,
            [plantId]
        );

        assert.deepEqual(
            finalState.rows[0],
            {
                stock: 10,
                reserved_stock: 6,
                available_stock: 4
            }
        );

    } finally {

        try {

            // Release A's locks before waiting for B.

            if (clientA) {
                await clientA.query("ROLLBACK");
            }

            if (pendingRequest) {
                await pendingRequest;
            }

            if (clientB) {
                await clientB.query("ROLLBACK");
            }

            // Remove only the plant created by this test.

            if (observer && plantId !== undefined) {

                await verifyTestDatabase(observer);

                const deleted = await observer.query(
                    `
                    DELETE FROM public.plants
                    WHERE id = $1
                      AND name = $2
                    RETURNING id
                    `,
                    [plantId, plantName]
                );

                assert.equal(deleted.rowCount, 1);
            }

        } finally {

            for (const client of clients) {
                client.release(true);
            }

            await pool.end();
        }
    }
}

// ======================================================
// 4. TEST CASES
// ======================================================

test(
    "L01: committed reservation blocks overselling",
    async () => {
        await runScenario("commit");
    }
);

test(
    "L02: rollback permits waiting reservation",
    async () => {
        await runScenario("rollback");
    }
);
