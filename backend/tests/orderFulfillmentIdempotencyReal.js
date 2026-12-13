"use strict";

// ==================================================
// THE PLANT PARK
// H.7.5(D): Real Database Fulfillment Idempotency
// DISPOSABLE LOCAL DATABASE ONLY
// ==================================================

const assert = require("node:assert/strict");

const {
    createFulfillmentPool
} = require("../utils/fulfillmentDbSafety");

const {
    fulfillOrder
} = require("../utils/orderFulfillment");

const CUSTOMER_ID = 1;

const REPLAY_COUNT = 100;

const PROVIDER_PAYMENT_ID = "pay_TPPFixture001";

const IDEMPOTENCY_KEY = "tpp_fulfillment_fixture_001";

// ==================================================
// 1. READ-ONLY TRANSACTION
// ==================================================

async function readDatabase(pool, operation) {

    const client = await pool.connect();

    let started = false;

    let discard;

    try {

        await client.query(`
            BEGIN ISOLATION LEVEL
            REPEATABLE READ READ ONLY
        `);

        started = true;

        await client.query(`
            SET LOCAL statement_timeout = '30s'
        `);

        const result = await operation(client);

        await client.query("ROLLBACK");

        started = false;

        return result;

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
// 2. LOAD COMMITTED FULFILLMENT REFERENCES
// ==================================================

async function loadReferences(client) {

    const result = await client.query(`
        SELECT
            o.id AS order_id,
            o.user_id,
            o.status,
            o.payment_status,
            o.inventory_deducted,
            o.reservation_status,
            o.total_amount,

            a.id AS attempt_id,
            a.state AS attempt_state,
            a.amount_paise AS attempt_amount,

            t.id AS transaction_id,
            t.razorpay_payment_id,
            t.provider_status,
            t.processing_status,
            t.amount_refunded_paise,
            t.amount_paise AS payment_amount,

            f.id AS fulfillment_id,
            f.amount_paise AS fulfillment_amount,
            f.currency

        FROM public.order_fulfillments f

        JOIN public.orders o
          ON o.id = f.order_id

        JOIN public.payment_attempts a
          ON a.id = f.payment_attempt_id
         AND a.order_id = o.id

        JOIN public.payment_transactions t
          ON t.id = f.payment_transaction_id
         AND t.payment_attempt_id = a.id

        WHERE o.user_id = $1

          AND o.idempotency_key = $2

          AND t.razorpay_payment_id = $3

    `, [

        CUSTOMER_ID,

        IDEMPOTENCY_KEY,

        PROVIDER_PAYMENT_ID
    ]);

    assert.equal(
        result.rowCount,
        1,
        "Exactly one committed synthetic fulfillment required."
    );

    const row = result.rows[0];

    assert.equal(row.user_id, CUSTOMER_ID);

    assert.equal(row.status, "confirmed");

    assert.equal(row.payment_status, "paid");

    assert.equal(row.inventory_deducted, true);

    assert.equal(row.reservation_status, "consumed");

    assert.equal(row.total_amount, "1497.00");

    assert.equal(row.attempt_state, "completed");

    assert.equal(row.provider_status, "captured");

    assert.equal(row.processing_status, "completed");

    assert.equal(
        String(row.amount_refunded_paise),
        "0"
    );

    assert.equal(
        String(row.attempt_amount),
        "149700"
    );

    assert.equal(
        String(row.payment_amount),
        "149700"
    );

    assert.equal(
        String(row.fulfillment_amount),
        "149700"
    );

    assert.equal(row.currency, "INR");

    return Object.freeze({

        orderId: row.order_id,

        attemptId: String(row.attempt_id),

        transactionId: String(row.transaction_id),

        providerPaymentId:
            row.razorpay_payment_id
    });
}

// ==================================================
// 3. COMPLETE DATABASE SNAPSHOT
// ==================================================

async function readSnapshot(client) {

    const tables = [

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

    const snapshot = {};

    for (const table of tables) {

        const result = await client.query(`
            SELECT
                to_jsonb(t)::text AS record
            FROM public.${table} t
            ORDER BY to_jsonb(t)::text
        `);

        snapshot[table] = result.rows.map(
            row => row.record
        );
    }

    return snapshot;
}

// ==================================================
// 4. VALIDATE BASELINE
// ==================================================

async function validateBaseline(client) {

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

    const inventory = await client.query(`
        SELECT
            id,
            stock,
            reserved_stock,
            is_active
        FROM public.plants
        ORDER BY id
    `);

    assert.deepEqual(inventory.rows, [

        {
            id: 1,
            stock: 7,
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

    const carts = await client.query(`
        SELECT
            user_id,
            plant_id,
            quantity
        FROM public.cart_items
        ORDER BY user_id, plant_id
    `);

    assert.deepEqual(carts.rows, [

        {
            user_id: 1,
            plant_id: 1,
            quantity: 2
        },

        {
            user_id: 2,
            plant_id: 1,
            quantity: 2
        }
    ]);

    const counts = await client.query(`
        SELECT
            (
                SELECT count(*)::integer
                FROM public.orders
            ) AS orders,

            (
                SELECT count(*)::integer
                FROM public.order_items
            ) AS items,

            (
                SELECT count(*)::integer
                FROM public.payment_attempts
            ) AS attempts,

            (
                SELECT count(*)::integer
                FROM public.payment_transactions
            ) AS payments,

            (
                SELECT count(*)::integer
                FROM public.order_fulfillments
            ) AS fulfillments,

            (
                SELECT count(*)::integer
                FROM public.payment_webhook_events
            ) AS webhooks
    `);

    assert.deepEqual(counts.rows[0], {

        orders: 1,

        items: 1,

        attempts: 1,

        payments: 1,

        fulfillments: 1,

        webhooks: 0
    });

    console.log("Committed baseline: PASSED");
}

// ==================================================
// 5. VALIDATE IDEMPOTENT RESPONSE
// ==================================================

function validateReplay(response, reference) {

    assert.ok(response);

    assert.equal(response.fulfilled, true);

    assert.equal(response.replayed, true);

    assert.ok(response.order);

    assert.equal(
        response.order.id,
        reference.orderId
    );

    assert.equal(
        response.order.status,
        "confirmed"
    );

    assert.equal(
        response.order.payment_status,
        "paid"
    );

    assert.equal(
        response.order.inventory_deducted,
        true
    );

    assert.equal(
        response.order.reservation_status,
        "consumed"
    );
}

// ==================================================
// 6. VERIFY DATABASE HAS NOT CHANGED
// ==================================================

async function assertUnchanged(
    pool,
    baseline,
    label
) {

    const current = await readDatabase(

        pool,

        readSnapshot
    );

    for (const table of Object.keys(baseline)) {

        assert.deepEqual(

            current[table],

            baseline[table],

            `${label}: Unexpected changes in ${table}`
        );
    }
}

// ==================================================
// 7. EXECUTE SEQUENTIAL DUPLICATE REQUESTS
// ==================================================

async function testSequentialReplays(
    pool,
    reference,
    baseline
) {

    let passed = 0;

    for (let index = 1; index <= REPLAY_COUNT; index++) {

        const response = await fulfillOrder(

            pool,

            CUSTOMER_ID,

            reference
        );

        validateReplay(response, reference);

        await assertUnchanged(

            pool,

            baseline,

            `Replay ${index}`
        );

        passed++;

        if (index === 1 || index % 10 === 0) {

            console.log(
                `Sequential replays: ${passed}/${REPLAY_COUNT} PASSED`
            );
        }
    }

    assert.equal(passed, REPLAY_COUNT);

    return passed;
}

// ==================================================
// 8. INVALID REFERENCE TESTS
// ==================================================

async function testInvalidReferences(
    pool,
    reference,
    baseline
) {

    // Maximum valid PostgreSQL BIGINT.
    // The baseline contains only one attempt
    // and one payment transaction.

    const unusedBigIntId = "9223372036854775807";

    assert.notEqual(
        reference.attemptId,
        unusedBigIntId
    );

    assert.notEqual(
        reference.transactionId,
        unusedBigIntId
    );

    const cases = [

        {
            name: "Incorrect customer",

            customerId: 2,

            reference: {
                ...reference
            }
        },

        {
            name: "Incorrect payment attempt",

            customerId: CUSTOMER_ID,

            reference: {

                ...reference,

                attemptId: unusedBigIntId
            }
        },

        {
            name: "Incorrect payment transaction",

            customerId: CUSTOMER_ID,

            reference: {

                ...reference,

                transactionId: unusedBigIntId
            }
        },

        {
            name: "Incorrect provider payment ID",

            customerId: CUSTOMER_ID,

            reference: {

                ...reference,

                providerPaymentId:
                    "pay_InvalidFixture999"
            }
        },

        {
            name: "Invalid order ID",

            customerId: CUSTOMER_ID,

            reference: {

                ...reference,

                orderId: 0
            }
        },

        {
            name: "Invalid payment attempt format",

            customerId: CUSTOMER_ID,

            reference: {

                ...reference,

                attemptId: "invalid"
            }
        },

        {
            name: "Invalid transaction format",

            customerId: CUSTOMER_ID,

            reference: {

                ...reference,

                transactionId: "invalid"
            }
        },

        {
            name: "Invalid provider payment format",

            customerId: CUSTOMER_ID,

            reference: {

                ...reference,

                providerPaymentId: "invalid"
            }
        }
    ];

    let passed = 0;

    for (const item of cases) {

        await assert.rejects(

            () => fulfillOrder(

                pool,

                item.customerId,

                item.reference
            )
        );

        await assertUnchanged(

            pool,

            baseline,

            item.name
        );

        passed++;

        console.log(`${item.name}: PASS`);
    }

    assert.equal(passed, cases.length);

    return passed;
}

// ==================================================
// 9. VERIFY VALID REPLAY AFTER REJECTIONS
// ==================================================

async function testRecoveryReplay(
    pool,
    reference,
    baseline
) {

    const response = await fulfillOrder(

        pool,

        CUSTOMER_ID,

        reference
    );

    validateReplay(response, reference);

    await assertUnchanged(

        pool,

        baseline,

        "Recovery replay"
    );

    console.log(
        "Valid replay after rejected requests: PASS"
    );
}

// ==================================================
// 10. MAIN EXECUTION
// ==================================================

async function main() {

    if (

        process.env.FULFILLMENT_IDEMPOTENCY_APPROVAL

        !== "TEST_LOCAL_IDEMPOTENCY"

    ) {

        throw new Error(
            "Explicit idempotency authorization required."
        );
    }

    const pool = createFulfillmentPool();

    try {

        console.log(
            "\n===== COMMITTED BASELINE ====="
        );

        const preparation = await readDatabase(

            pool,

            async client => {

                await validateBaseline(client);

                const reference =
                    await loadReferences(client);

                const baseline =
                    await readSnapshot(client);

                return {

                    reference,

                    baseline
                };
            }
        );

        const {

            reference,

            baseline

        } = preparation;

        console.log(
            "\n===== SEQUENTIAL IDEMPOTENCY ====="
        );

        const replayPassed =
            await testSequentialReplays(

                pool,

                reference,

                baseline
            );

        console.log(
            "\n===== INVALID REFERENCES ====="
        );

        const rejectedPassed =
            await testInvalidReferences(

                pool,

                reference,

                baseline
            );

        console.log(
            "\n===== RECOVERY REPLAY ====="
        );

        await testRecoveryReplay(

            pool,

            reference,

            baseline
        );

        console.log(
            "\n===== FINAL DATABASE AUDIT ====="
        );

        await readDatabase(

            pool,

            validateBaseline
        );

        await assertUnchanged(

            pool,

            baseline,

            "Final database audit"
        );

        const totalPassed =

            replayPassed +

            rejectedPassed +

            1;

        assert.equal(totalPassed, 109);

        console.log(
            "\n===== H.7.5(D) PASSED ====="
        );

        console.log(
            `Sequential duplicate requests: ${replayPassed}/100`
        );

        console.log(
            `Invalid reference requests: ${rejectedPassed}/8`
        );

        console.log(
            "Recovery replay: 1/1"
        );

        console.log(
            `Total test scenarios: ${totalPassed}/109`
        );

        console.log(
            "Additional inventory deduction: ZERO"
        );

        console.log(
            "Duplicate fulfillment records: ZERO"
        );

        console.log(
            "Additional cart deductions: ZERO"
        );

        console.log(
            "Database row snapshots: UNCHANGED"
        );

        console.log(
            "Actual Razorpay requests: NONE"
        );

        console.log(
            "Production changes: NONE"
        );

    } finally {

        await pool.end();
    }
}

main().catch(error => {

    console.error(

        "Idempotency test failed:",

        error.code || error.name,

        error.message
    );

    process.exitCode = 1;
});