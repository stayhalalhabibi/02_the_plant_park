
"use strict";

// ======================================================
// THE PLANT PARK
// REAL POSTGRESQL INVENTORY RESERVATION TESTS
// ======================================================

const {
    test,
    before,
    after,
    beforeEach,
    afterEach
} = require("node:test");

const assert = require("node:assert/strict");
const { Pool } = require("pg");

const {
    randomUUID
} = require("node:crypto");

const {
    TEST_DATABASE,
    validateTestConfig,
    verifyTestDatabase
} = require("../utils/integrationDbSafety");

const {
    InventoryError,
    reserveInventory,
    consumeReservation,
    releaseReservation,
    assertReservationConsistency
} = require("../utils/inventoryReservation");

// ======================================================
// 1. ENVIRONMENT SAFETY
// ======================================================

if (process.env.RUN_REAL_INTEGRATION !== "yes") {
    throw new Error(
        "Explicit integration test authorization required."
    );
}

if (!process.env.INTEGRATION_DB_PASSWORD) {
    throw new Error(
        "Missing integration database password."
    );
}

const config = {
    host: "127.0.0.1",
    port: 5432,
    database: TEST_DATABASE,
    user: "postgres",
    password: process.env.INTEGRATION_DB_PASSWORD,
    ssl: false,
    max: 5,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 10000,
    application_name: "tpp_inventory_integration_tests"
};

validateTestConfig(config);

const pool = new Pool(config);

pool.on("error", error => {
    console.error(
        "Integration pool error:",
        error.code || "UNKNOWN"
    );
});

// ======================================================
// 2. TEST STATE
// ======================================================

const runId = randomUUID();

const createdOrders = new Set();

let customerA;
let customerB;
let monstera;
let snakePlant;
let archivedPlant;

let fixturesVerified = false;
let guardClient;

// ======================================================
// 3. GUARDED TRANSACTION HELPER
// ======================================================

async function transaction(operation) {

    const client = await pool.connect();

    let transactionStarted = false;
    let discardClient;

    try {

        await verifyTestDatabase(client);

        await client.query("BEGIN");

        transactionStarted = true;

        await client.query(
            "SET LOCAL lock_timeout = '5s'"
        );

        await client.query(
            "SET LOCAL statement_timeout = '15s'"
        );

        const result = await operation(client);

        await client.query("COMMIT");

        transactionStarted = false;

        return result;

    } catch (error) {

        if (transactionStarted) {

            try {
                await client.query("ROLLBACK");
            } catch (rollbackError) {
                discardClient = rollbackError;
            }
        }

        throw error;

    } finally {

        client.release(discardClient);
    }
}

// ======================================================
// 4. TEST HELPERS
// ======================================================

function hasCode(code) {

    return error =>
        error instanceof InventoryError &&
        error.code === code;
}

function item(plantId, quantity) {

    return {
        plant_id: plantId,
        quantity
    };
}

async function readInventory(plantId) {

    return transaction(async client => {

        const result = await client.query(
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

        assert.equal(result.rows.length, 1);

        return result.rows[0];
    });
}

async function assertInventory(
    plantId,
    stock,
    reserved
) {

    assert.deepEqual(
        await readInventory(plantId),
        {
            stock,
            reserved_stock: reserved,
            available_stock: stock - reserved
        }
    );
}

// ======================================================
// 5. VERIFY SYNTHETIC FIXTURES
// ======================================================

async function verifyFixtures() {

    await transaction(async client => {

        const users = await client.query(`
            SELECT id, email
            FROM public.users
            ORDER BY id
        `);

        assert.equal(users.rows.length, 2);

        customerA = users.rows.find(
            user =>
                user.email ===
                "customer-a@example.test"
        )?.id;

        customerB = users.rows.find(
            user =>
                user.email ===
                "customer-b@example.test"
        )?.id;

        assert.ok(customerA);
        assert.ok(customerB);

        const plants = await client.query(`
            SELECT
                id,
                name,
                stock,
                reserved_stock,
                is_active
            FROM public.plants
            ORDER BY id
        `);

        assert.equal(plants.rows.length, 3);

        monstera = plants.rows.find(
            plant => plant.name === "Test Monstera"
        );

        snakePlant = plants.rows.find(
            plant => plant.name === "Test Snake Plant"
        );

        archivedPlant = plants.rows.find(
            plant =>
                plant.name === "Test Archived Plant"
        );

        assert.ok(monstera);
        assert.ok(snakePlant);
        assert.ok(archivedPlant);

        assert.equal(monstera.stock, 10);
        assert.equal(monstera.reserved_stock, 0);
        assert.equal(monstera.is_active, true);

        assert.equal(snakePlant.stock, 0);
        assert.equal(snakePlant.reserved_stock, 0);
        assert.equal(snakePlant.is_active, true);

        assert.equal(archivedPlant.stock, 5);
        assert.equal(archivedPlant.reserved_stock, 0);
        assert.equal(archivedPlant.is_active, false);

        const counts = await client.query(`
            SELECT
                (SELECT COUNT(*) FROM public.orders)
                    AS orders,
                (SELECT COUNT(*) FROM public.order_items)
                    AS order_items,
                (SELECT COUNT(*) FROM public.cart_items)
                    AS cart_items,
                (SELECT COUNT(*) FROM public.favorites)
                    AS favorites
        `);

        assert.deepEqual(counts.rows[0], {
            orders: "0",
            order_items: "0",
            cart_items: "0",
            favorites: "0"
        });

        await assertReservationConsistency(client);
    });

    fixturesVerified = true;
}

// ======================================================
// 6. CREATE SYNTHETIC RESERVED ORDER
// ======================================================

// This is a TEST helper, not a production checkout service.

async function createReservedOrder(
    customerId,
    items
) {

    return transaction(async client => {

        const key =
            `integration_${runId}_${randomUUID()}`;

        const orderResult = await client.query(
            `
            INSERT INTO public.orders (
                user_id,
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
                'Synthetic integration test address',
                'pending',
                'pending',
                FALSE,
                $2,
                $3,
                'active',
                NOW(),
                NOW() + INTERVAL '15 minutes'
            )
            RETURNING id
            `,
            [customerId, key, require('../utils/checkoutIdempotency').createCheckoutFingerprint(customerId, { shipping_address: 'Synthetic integration test address' })]
        );

        const orderId = orderResult.rows[0].id;

        createdOrders.add(orderId);

        const reservations =
            await reserveInventory(client, items);

        for (const reservation of reservations) {

            await client.query(
                `
                INSERT INTO public.order_items (
                    order_id,
                    plant_id,
                    quantity,
                    price
                )
                VALUES ($1, $2, $3, 499.00)
                `,
                [
                    orderId,
                    reservation.plant_id,
                    reservation.quantity
                ]
            );
        }

        await assertReservationConsistency(client);

        return orderId;
    });
}

// ======================================================
// 7. SYNTHETIC ORDER LIFECYCLE HELPER
// ======================================================

// TEST ONLY.
//
// No Razorpay calls or real payments.
// Production consumption requires verified payment.

async function finishReservation(
    orderId,
    action
) {

    assert.ok(createdOrders.has(orderId));

    assert.ok(
        ["consume", "release"].includes(action)
    );

    return transaction(async client => {

        const orderResult = await client.query(
            `
            SELECT id, reservation_status
            FROM public.orders
            WHERE id = $1
            FOR UPDATE
            `,
            [orderId]
        );

        assert.equal(orderResult.rows.length, 1);

        assert.equal(
            orderResult.rows[0].reservation_status,
            "active"
        );

        const result = await client.query(
            `
            SELECT plant_id, quantity
            FROM public.order_items
            WHERE order_id = $1
            ORDER BY plant_id
            `,
            [orderId]
        );

        if (action === "consume") {

            await consumeReservation(
                client,
                result.rows
            );

            await client.query(
                `
                UPDATE public.orders
                SET
                    reservation_status = 'consumed',
                    payment_status = 'paid',
                    status = 'confirmed',
                    inventory_deducted = TRUE
                WHERE id = $1
                `,
                [orderId]
            );

        } else {

            await releaseReservation(
                client,
                result.rows
            );

            await client.query(
                `
                UPDATE public.orders
                SET
                    reservation_status = 'released',
                    reservation_released_at = NOW(),
                    status = 'cancelled'
                WHERE id = $1
                `,
                [orderId]
            );
        }

        await assertReservationConsistency(client);
    });
}

// ======================================================
// 8. SAFE TEST CLEANUP
// ======================================================

async function resetFixtures() {

    if (!fixturesVerified) {
        return;
    }

    await transaction(async client => {

        const orderIds = [...createdOrders];

        const existing = await client.query(`
            SELECT id
            FROM public.orders
        `);

        // Refuse cleanup if unexpected orders exist.

        for (const order of existing.rows) {

            assert.ok(
                createdOrders.has(order.id),
                "Unexpected order detected; cleanup aborted."
            );
        }

        const plants = await client.query(`
            SELECT id, name
            FROM public.plants
            ORDER BY id
            FOR UPDATE
        `);

        assert.deepEqual(
            plants.rows,
            [
                {
                    id: monstera.id,
                    name: monstera.name
                },
                {
                    id: snakePlant.id,
                    name: snakePlant.name
                },
                {
                    id: archivedPlant.id,
                    name: archivedPlant.name
                }
            ].sort((a, b) => a.id - b.id)
        );

        if (orderIds.length > 0) {

            // Order items are removed by ON DELETE CASCADE.

            await client.query(
                `
                DELETE FROM public.orders
                WHERE id = ANY($1::integer[])
                  AND idempotency_key LIKE $2
                `,
                [
                    orderIds,
                    `integration_${runId}_%`
                ]
            );
        }

        for (const plant of [
            monstera,
            snakePlant,
            archivedPlant
        ]) {

            await client.query(
                `
                UPDATE public.plants
                SET
                    stock = $1,
                    reserved_stock = 0,
                    is_active = $2
                WHERE id = $3
                  AND name = $4
                `,
                [
                    plant.stock,
                    plant.is_active,
                    plant.id,
                    plant.name
                ]
            );
        }

        await assertReservationConsistency(client);

        const remaining = await client.query(`
            SELECT COUNT(*) AS count
            FROM public.orders
        `);

        assert.equal(remaining.rows[0].count, "0");
    });

    createdOrders.clear();
}

// ======================================================
// 9. TEST LIFECYCLE
// ======================================================

before(async () => {

    guardClient = await pool.connect();

    await verifyTestDatabase(guardClient);

    const lock = await guardClient.query(`
        SELECT pg_try_advisory_lock(
            20261206,
            104
        ) AS acquired
    `);

    assert.equal(
        lock.rows[0].acquired,
        true,
        "Another inventory integration suite is running."
    );

    await verifyFixtures();
});

beforeEach(async () => {
    await resetFixtures();
});

afterEach(async () => {
    await resetFixtures();
});

after(async () => {

    try {

        await resetFixtures();

    } finally {

        if (guardClient) {

            // Destroy the connection, releasing its
            // session-level advisory lock.

            guardClient.release(true);
        }

        await pool.end();
    }
});

// ======================================================
// I01: SUCCESSFUL RESERVATION
// ======================================================

test("I01 reserves four units", async () => {

    await createReservedOrder(
        customerA,
        [item(monstera.id, 4)]
    );

    await assertInventory(monstera.id, 10, 4);
});

// ======================================================
// I02: SUCCESSFUL CONSUMPTION
// ======================================================

test("I02 consumes four reserved units", async () => {

    const orderId = await createReservedOrder(
        customerA,
        [item(monstera.id, 4)]
    );

    await finishReservation(orderId, "consume");

    await assertInventory(monstera.id, 6, 0);
});

// ======================================================
// I03: SUCCESSFUL RELEASE
// ======================================================

test("I03 releases reserved inventory", async () => {

    const orderId = await createReservedOrder(
        customerA,
        [item(monstera.id, 4)]
    );

    await finishReservation(orderId, "release");

    await assertInventory(monstera.id, 10, 0);
});

// ======================================================
// I04: INSUFFICIENT INVENTORY
// ======================================================

test("I04 rejects excessive reservation", async () => {

    await assert.rejects(
        () => createReservedOrder(
            customerA,
            [item(monstera.id, 11)]
        ),
        hasCode("INSUFFICIENT_STOCK")
    );

    await assertInventory(monstera.id, 10, 0);
});

// ======================================================
// I05: ARCHIVED PLANT
// ======================================================

test("I05 rejects archived plants", async () => {

    await assert.rejects(
        () => createReservedOrder(
            customerA,
            [item(archivedPlant.id, 1)]
        ),
        hasCode("PLANT_UNAVAILABLE")
    );

    await assertInventory(archivedPlant.id, 5, 0);
});

// ======================================================
// I06: TRANSACTION ROLLBACK
// ======================================================

test("I06 rolls back inventory changes", async () => {

    await assert.rejects(
        () => transaction(async client => {

            await reserveInventory(
                client,
                [item(monstera.id, 4)]
            );

            throw new Error(
                "INTENTIONAL_TEST_ROLLBACK"
            );
        }),
        /INTENTIONAL_TEST_ROLLBACK/
    );

    await assertInventory(monstera.id, 10, 0);
});

// ======================================================
// I07: CONCURRENT RESERVATION 3 + 3
// ======================================================

test("I07 both three-unit reservations succeed", async () => {

    const results = await Promise.allSettled([
        createReservedOrder(
            customerA,
            [item(monstera.id, 3)]
        ),
        createReservedOrder(
            customerB,
            [item(monstera.id, 3)]
        )
    ]);

    assert.equal(
        results.filter(
            result => result.status === "fulfilled"
        ).length,
        2
    );

    await assertInventory(monstera.id, 10, 6);
});

// ======================================================
// I08: CONCURRENT RESERVATION 6 + 6
// ======================================================

test("I08 prevents concurrent overselling", async () => {

    const results = await Promise.allSettled([
        createReservedOrder(
            customerA,
            [item(monstera.id, 6)]
        ),
        createReservedOrder(
            customerB,
            [item(monstera.id, 6)]
        )
    ]);

    const successes = results.filter(
        result => result.status === "fulfilled"
    );

    const failures = results.filter(
        result => result.status === "rejected"
    );

    assert.equal(successes.length, 1);
    assert.equal(failures.length, 1);

    assert.ok(
        hasCode("INSUFFICIENT_STOCK")(
            failures[0].reason
        )
    );

    await assertInventory(monstera.id, 10, 6);
});

// ======================================================
// I09: CONCURRENT RESERVATION 5 + 5
// ======================================================

test("I09 permits exact remaining inventory", async () => {

    const results = await Promise.allSettled([
        createReservedOrder(
            customerA,
            [item(monstera.id, 5)]
        ),
        createReservedOrder(
            customerB,
            [item(monstera.id, 5)]
        )
    ]);

    assert.equal(
        results.filter(
            result => result.status === "fulfilled"
        ).length,
        2
    );

    await assertInventory(monstera.id, 10, 10);
});

// ======================================================
// I10: ATOMIC MULTI-PLANT FAILURE
// ======================================================

test("I10 prevents partial inventory reservations", async () => {

    await assert.rejects(
        () => createReservedOrder(
            customerA,
            [
                item(monstera.id, 4),
                item(snakePlant.id, 1)
            ]
        ),
        hasCode("INSUFFICIENT_STOCK")
    );

    await assertInventory(monstera.id, 10, 0);

    await assertInventory(snakePlant.id, 0, 0);
});

// ======================================================
// I11: CONCURRENT CONSUMPTION AND RELEASE
// ======================================================

test("I11 consumes and releases separate reservations", async () => {

    const orderA = await createReservedOrder(
        customerA,
        [item(monstera.id, 4)]
    );

    const orderB = await createReservedOrder(
        customerB,
        [item(monstera.id, 3)]
    );

    await assertInventory(monstera.id, 10, 7);

    const results = await Promise.allSettled([
        finishReservation(orderA, "consume"),
        finishReservation(orderB, "release")
    ]);

    assert.equal(
        results.filter(
            result => result.status === "fulfilled"
        ).length,
        2
    );

    await assertInventory(monstera.id, 6, 0);
});

// ======================================================
// I12: CROSS-TABLE CONSISTENCY
// ======================================================

test("I12 detects and rolls back inconsistent reservations", async () => {

    await assert.rejects(
        () => transaction(async client => {

            // Deliberately create an unmatched reservation.

            await reserveInventory(
                client,
                [item(monstera.id, 2)]
            );

            await assertReservationConsistency(client);
        }),
        hasCode("RESERVATION_INCONSISTENT")
    );

    await assertInventory(monstera.id, 10, 0);

    await transaction(async client => {

        assert.equal(
            await assertReservationConsistency(client),
            true
        );
    });
});

// ======================================================
// END OF REAL POSTGRESQL INTEGRATION TESTS
// ======================================================
