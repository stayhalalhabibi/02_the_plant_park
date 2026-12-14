
"use strict";

const assert = require("node:assert/strict");

const {
    randomBytes,
    createHash
} = require("node:crypto");

const {
    runTransaction
} = require("../../utils/orderLifecycle");

const {
    createReconciliationPool,
    validateReconciliationEnvironment,
    verifyReconciliationConnection
} = require("../../utils/reconciliationDbSafety");


// ==================================================
// 1. FIXTURE CONSTANTS
// ==================================================

const FIXTURE_CONFIG = Object.freeze({

    customerId: 1,

    plantPrice: "499.00",

    shippingFee: "49.00",

    totalAmount: "548.00",

    amountPaise: 54800,

    currency: "INR",

    stock: 10,

    quantity: 1,

    reservedStock: 1,

    reservationMinutes: 15
});


const BASELINE_COUNTS = Object.freeze({

    admin_audit_logs: 0,

    admin_auth_verifications: 0,

    admin_invitations: 0,

    admin_permission_assignments: 0,

    admin_permissions: 0,

    admins: 0,

    auth_verifications: 0,

    cart_items: 2,

    categories: 1,

    favorites: 0,

    order_fulfillments: 6,

    order_items: 7,

    orders: 7,

    payment_attempts: 7,

    payment_transactions: 6,

    payment_webhook_events: 0,

    plants: 3,

    users: 2
});


// ==================================================
// 2. CREATE GUARDED FIXTURE MANAGER
// ==================================================

function createReconciliationFixtureManager() {

    validateReconciliationEnvironment();

    const pool = createReconciliationPool();

    // Only fixtures created by this manager
    // may be modified or cleaned up.

    const ownedFixtures = new Map();

    let historicalBaseline = null;


    // ==============================================
    // 3. GUARDED TRANSACTION
    // ==============================================

    async function transaction(operation) {

        validateReconciliationEnvironment();

        return runTransaction(

            pool,

            async client => {

                await verifyReconciliationConnection(
                    client
                );

                return operation(client);
            }
        );
    }


    // ==============================================
    // 4. GENERATE UNIQUE FIXTURE IDENTITY
    // ==============================================

    function generateIdentity() {

        const token =
            randomBytes(16).toString("hex");

        const marker = `tpp_rf_${token}`;

        const fingerprint = createHash("sha256")
            .update(marker)
            .digest("hex");

        return Object.freeze({

            marker,

            receipt: marker,

            idempotencyKey: marker,

            fingerprint,

            providerOrderId:
                `order_RF${token}`
        });
    }


    // ==============================================
    // 5. CAPTURE DATABASE BASELINE
    // ==============================================

    async function captureBaseline() {

        const client = await pool.connect();

        let started = false;

        let discard = false;

        try {

            await client.query(
                `
                BEGIN TRANSACTION
                ISOLATION LEVEL REPEATABLE READ
                READ ONLY
                `
            );

            started = true;

            const snapshot = {};

            // Table names come exclusively from
            // the fixed internal allowlist.

            for (
                const table of
                Object.keys(BASELINE_COUNTS)
            ) {

                const result = await client.query(
                    `
                    SELECT
                        COUNT(*)::integer AS count,

                        md5(
                            COALESCE(
                                string_agg(
                                    to_jsonb(t)::text,
                                    E'\\n'
                                    ORDER BY
                                        to_jsonb(t)::text
                                        COLLATE "C"
                                ),
                                ''
                            )
                        ) AS fingerprint

                    FROM public.${table} AS t
                    `
                );

                snapshot[table] = Object.freeze({

                    count: result.rows[0].count,

                    fingerprint:
                        result.rows[0].fingerprint
                });
            }

            await client.query("ROLLBACK");

            started = false;

            return Object.freeze(snapshot);

        } finally {

            if (started) {

                try {

                    await client.query("ROLLBACK");

                } catch {

                    discard = true;
                }
            }

            client.release(discard);
        }
    }


    // ==============================================
    // 6. ASSERT HISTORICAL BASELINE
    // ==============================================

    async function assertHistoricalBaseline() {

        assert.equal(

            ownedFixtures.size,

            0,

            "Cannot initialize baseline with active fixtures."
        );

        const snapshot = await captureBaseline();

        for (
            const [table, expected]
            of Object.entries(BASELINE_COUNTS)
        ) {

            assert.equal(

                snapshot[table].count,

                expected,

                `Unexpected baseline count: ${table}`
            );
        }

        const client = await pool.connect();

        try {

            const result = await client.query(
                `
                SELECT
                    o.status,

                    o.payment_status,

                    o.reservation_status,

                    o.inventory_deducted,

                    a.state,

                    a.amount_paise,

                    a.razorpay_order_id

                FROM public.orders AS o

                JOIN public.payment_attempts AS a
                    ON a.order_id = o.id

                WHERE o.id = $1
                  AND a.id = $2
                `,
                [391, "142"]
            );

            assert.equal(result.rows.length, 1);

            const row = result.rows[0];

            assert.equal(row.status, "pending");

            assert.equal(
                row.payment_status,
                "pending"
            );

            assert.equal(
                row.reservation_status,
                "active"
            );

            assert.equal(
                row.inventory_deducted,
                false
            );

            assert.equal(row.state, "creating");

            assert.equal(
                Number(row.amount_paise),
                54800
            );

            assert.equal(
                row.razorpay_order_id,
                null
            );

        } finally {

            client.release();
        }

        historicalBaseline = snapshot;

        return snapshot;
    }


    // ==============================================
    // 7. VALIDATE FIXTURE OWNERSHIP
    // ==============================================

    function assertOwnedFixture(fixture) {

        assert.ok(

            fixture &&

            ownedFixtures.get(fixture.marker) ===
                fixture,

            "Unknown or unauthorized fixture."
        );

        assert.notEqual(fixture.orderId, 391);

        assert.notEqual(fixture.attemptId, "142");

        assert.ok(

            ![1, 2, 3].includes(
                fixture.plantId
            ),

            "Historical plant cannot be modified."
        );

        return fixture;
    }


    // ==============================================
    // 8. CREATE ISOLATED FIXTURE
    // ==============================================

    async function createReconciliationFixture({

        expired = false,

        state = "creating"

    } = {}) {

        assert.ok(

            historicalBaseline,

            "Verify historical baseline first."
        );

        assert.equal(
            typeof expired,
            "boolean"
        );

        assert.ok(

            [
                "creating",
                "creation_unknown"
            ].includes(state),

            "Invalid fixture attempt state."
        );

        const identity = generateIdentity();

        const fixture = await transaction(

            async client => {

                // A. Create a dedicated synthetic plant.

                const plantResult =
                    await client.query(
                        `
                        INSERT INTO public.plants (

                            name,

                            description,

                            price,

                            stock,

                            reserved_stock,

                            is_active

                        )

                        VALUES (
                            $1,
                            $2,
                            $3,
                            $4,
                            $5,
                            true
                        )

                        RETURNING id
                        `,
                        [
                            identity.marker,

                            "Synthetic reconciliation fixture",

                            FIXTURE_CONFIG.plantPrice,

                            FIXTURE_CONFIG.stock,

                            FIXTURE_CONFIG.reservedStock
                        ]
                    );

                assert.equal(
                    plantResult.rows.length,
                    1
                );

                const plantId =
                    plantResult.rows[0].id;


                // B. Create independent checkout order.

                const orderResult =
                    await client.query(
                        `
                        INSERT INTO public.orders (

                            user_id,

                            total_amount,

                            status,

                            payment_status,

                            shipping_address,

                            inventory_deducted,

                            subtotal_amount,

                            bundle_discount,

                            percentage_discount,

                            shipping_fee,

                            idempotency_key,

                            checkout_fingerprint,

                            reservation_status,

                            reserved_at,

                            reservation_expires_at

                        )

                        VALUES (

                            $1,

                            $2,

                            'pending',

                            'pending',

                            $3,

                            false,

                            $4,

                            0,

                            0,

                            $5,

                            $6,

                            $7,

                            'active',

                            CASE
                                WHEN $8::boolean
                                THEN statement_timestamp()
                                    - INTERVAL '20 minutes'
                                ELSE statement_timestamp()
                            END,

                            CASE
                                WHEN $8::boolean
                                THEN statement_timestamp()
                                    - INTERVAL '5 minutes'
                                ELSE statement_timestamp()
                                    + INTERVAL '15 minutes'
                            END
                        )

                        RETURNING id
                        `,
                        [
                            FIXTURE_CONFIG.customerId,

                            FIXTURE_CONFIG.totalAmount,

                            identity.marker,

                            FIXTURE_CONFIG.plantPrice,

                            FIXTURE_CONFIG.shippingFee,

                            identity.idempotencyKey,

                            identity.fingerprint,

                            expired
                        ]
                    );

                assert.equal(
                    orderResult.rows.length,
                    1
                );

                const orderId =
                    orderResult.rows[0].id;


                // C. Create the order item snapshot.

                const itemResult =
                    await client.query(
                        `
                        INSERT INTO public.order_items (

                            order_id,

                            plant_id,

                            quantity,

                            price

                        )

                        VALUES ($1, $2, $3, $4)

                        RETURNING id
                        `,
                        [
                            orderId,

                            plantId,

                            FIXTURE_CONFIG.quantity,

                            FIXTURE_CONFIG.plantPrice
                        ]
                    );

                assert.equal(
                    itemResult.rows.length,
                    1
                );


                // D. Create unresolved payment intent.

                const attemptResult =
                    await client.query(
                        `
                        INSERT INTO public.payment_attempts (

                            order_id,

                            receipt,

                            amount_paise,

                            currency,

                            state,

                            last_error_code

                        )

                        VALUES ($1, $2, $3, $4, $5, $6)

                        RETURNING id
                        `,
                        [
                            orderId,

                            identity.receipt,

                            FIXTURE_CONFIG.amountPaise,

                            FIXTURE_CONFIG.currency,

                            state,

                            state === "creation_unknown"
                                ? "PROVIDER_CREATION_UNCERTAIN"
                                : null
                        ]
                    );

                assert.equal(
                    attemptResult.rows.length,
                    1
                );

                return Object.freeze({

                    ...identity,

                    customerId:
                        FIXTURE_CONFIG.customerId,

                    plantId,

                    orderId,

                    orderItemId:
                        itemResult.rows[0].id,

                    attemptId:
                        String(attemptResult.rows[0].id),

                    amountPaise:
                        FIXTURE_CONFIG.amountPaise,

                    currency:
                        FIXTURE_CONFIG.currency
                });
            }
        );

        ownedFixtures.set(

            fixture.marker,

            fixture
        );

        return fixture;
    }


    // ==============================================
    // 9. READ FIXTURE STATE
    // ==============================================

    async function readReconciliationFixture(
        fixture
    ) {

        assertOwnedFixture(fixture);

        const client = await pool.connect();

        try {

            const result = await client.query(
                `
                SELECT

                    to_jsonb(o) AS order_data,

                    to_jsonb(a) AS attempt_data,

                    to_jsonb(p) AS plant_data,

                    to_jsonb(i) AS item_data,

                    a.id::text AS attempt_id,

                    a.amount_paise::text
                        AS attempt_amount_paise,

                    (
                        SELECT COUNT(*)::integer
                        FROM public.payment_transactions
                        WHERE payment_attempt_id = a.id
                    ) AS transaction_count,

                    (
                        SELECT COUNT(*)::integer
                        FROM public.order_fulfillments
                        WHERE order_id = o.id
                    ) AS fulfillment_count

                FROM public.orders AS o

                JOIN public.payment_attempts AS a
                    ON a.order_id = o.id

                JOIN public.order_items AS i
                    ON i.order_id = o.id

                JOIN public.plants AS p
                    ON p.id = i.plant_id

                WHERE o.id = $1
                  AND a.id = $2
                  AND p.id = $3
                  AND i.id = $4
                  AND o.idempotency_key = $5
                  AND a.receipt = $6
                  AND p.name = $5
                `,
                [
                    fixture.orderId,

                    fixture.attemptId,

                    fixture.plantId,

                    fixture.orderItemId,

                    fixture.marker,

                    fixture.receipt
                ]
            );

            assert.equal(
                result.rows.length,
                1
            );

            const row = result.rows[0];

            return {

                order: row.order_data,

                attempt: {

                    ...row.attempt_data,

                    id: row.attempt_id,

                    amount_paise:
                        row.attempt_amount_paise
                },

                plant: row.plant_data,

                item: row.item_data,

                transactionCount:
                    row.transaction_count,

                fulfillmentCount:
                    row.fulfillment_count
            };

        } finally {

            client.release();
        }
    }


    // ==============================================
    // 10. BUILD MOCK PROVIDER ORDER
    // ==============================================

    function buildProviderOrder(

        fixture,

        overrides = {}

    ) {

        assertOwnedFixture(fixture);

        return Object.freeze({

            entity: "order",

            id: fixture.providerOrderId,

            amount: fixture.amountPaise,

            currency: fixture.currency,

            receipt: fixture.receipt,

            status: "created",

            partial_payment: false,

            ...overrides
        });
    }


    // ==============================================
    // 11. EXPIRE FIXTURE RESERVATION
    // ==============================================

    async function expireReconciliationFixture(
        fixture
    ) {

        assertOwnedFixture(fixture);

        return transaction(

            async client => {

                const result =
                    await client.query(
                        `
                        UPDATE public.orders

                        SET reserved_at =
                            statement_timestamp()
                            - INTERVAL '20 minutes',

                            reservation_expires_at =
                            statement_timestamp()
                            - INTERVAL '5 minutes'

                        WHERE id = $1

                          AND idempotency_key = $2

                          AND reservation_status = 'active'

                          AND status = 'pending'

                          AND payment_status = 'pending'

                          AND inventory_deducted = false

                        RETURNING id
                        `,
                        [
                            fixture.orderId,

                            fixture.marker
                        ]
                    );

                assert.equal(
                    result.rows.length,
                    1
                );

                return true;
            }
        );
    }


    // ==============================================
    // 12. CLEAN UP ONLY OWNED FIXTURE
    // ==============================================

    async function cleanupReconciliationFixture(
        fixture
    ) {

        assertOwnedFixture(fixture);

        await transaction(

            async client => {

                // A. Lock and verify the exact order.

                const order =
                    await client.query(
                        `
                        SELECT *

                        FROM public.orders

                        WHERE id = $1

                          AND user_id = $2

                          AND idempotency_key = $3

                          AND checkout_fingerprint = $4

                        FOR UPDATE
                        `,
                        [
                            fixture.orderId,

                            fixture.customerId,

                            fixture.marker,

                            fixture.fingerprint
                        ]
                    );

                assert.equal(order.rows.length, 1);

                assert.equal(
                    order.rows[0].status,
                    "pending"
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
                    order.rows[0].reservation_status,
                    "active"
                );

                assert.equal(
                    order.rows[0].razorpay_order_id,
                    null
                );

                assert.equal(
                    order.rows[0].razorpay_payment_id,
                    null
                );


                // B. Lock and verify the exact attempt.

                const attempt =
                    await client.query(
                        `
                        SELECT *

                        FROM public.payment_attempts

                        WHERE id = $1

                          AND order_id = $2

                          AND receipt = $3

                        FOR UPDATE
                        `,
                        [
                            fixture.attemptId,

                            fixture.orderId,

                            fixture.receipt
                        ]
                    );

                assert.equal(
                    attempt.rows.length,
                    1
                );

                assert.ok(

                    [
                        "creating",

                        "creation_unknown",

                        "awaiting_payment",

                        "review_required"
                    ].includes(
                        attempt.rows[0].state
                    ),

                    "Unexpected payment attempt state."
                );


                // C. Verify dedicated plant ownership.

                const plant =
                    await client.query(
                        `
                        SELECT *

                        FROM public.plants

                        WHERE id = $1

                          AND name = $2

                        FOR UPDATE
                        `,
                        [
                            fixture.plantId,

                            fixture.marker
                        ]
                    );

                assert.equal(
                    plant.rows.length,
                    1
                );

                assert.equal(
                    plant.rows[0].stock,
                    FIXTURE_CONFIG.stock
                );

                assert.equal(
                    plant.rows[0].reserved_stock,
                    FIXTURE_CONFIG.reservedStock
                );


                // D. Reject unexpected dependent records.

                const evidence =
                    await client.query(
                        `
                        SELECT

                            (
                                SELECT COUNT(*)::integer

                                FROM public.payment_transactions

                                WHERE payment_attempt_id = $1

                            ) AS transactions,

                            (
                                SELECT COUNT(*)::integer

                                FROM public.order_fulfillments

                                WHERE order_id = $2

                                   OR payment_attempt_id = $1

                            ) AS fulfillments,

                            (
                                SELECT COUNT(*)::integer

                                FROM public.payment_attempts

                                WHERE order_id = $2

                            ) AS attempts,

                            (
                                SELECT COUNT(*)::integer

                                FROM public.order_items

                                WHERE order_id = $2

                                   OR plant_id = $3

                            ) AS items,

                            (
                                SELECT COUNT(*)::integer

                                FROM public.cart_items

                                WHERE plant_id = $3

                            ) AS carts,

                            (
                                SELECT COUNT(*)::integer

                                FROM public.favorites

                                WHERE plant_id = $3

                            ) AS favorites
                        `,
                        [
                            fixture.attemptId,

                            fixture.orderId,

                            fixture.plantId
                        ]
                    );

                assert.deepEqual(

                    evidence.rows[0],

                    {

                        transactions: 0,

                        fulfillments: 0,

                        attempts: 1,

                        items: 1,

                        carts: 0,

                        favorites: 0
                    },

                    "Unexpected dependent records."
                );


                // E. Delete only the exact owned attempt.

                const deletedAttempt =
                    await client.query(
                        `
                        DELETE FROM public.payment_attempts

                        WHERE id = $1

                          AND order_id = $2

                          AND receipt = $3
                        `,
                        [
                            fixture.attemptId,

                            fixture.orderId,

                            fixture.receipt
                        ]
                    );

                assert.equal(
                    deletedAttempt.rowCount,
                    1
                );


                // F. Delete the exact owned order item.

                const deletedItem =
                    await client.query(
                        `
                        DELETE FROM public.order_items

                        WHERE id = $1

                          AND order_id = $2

                          AND plant_id = $3
                        `,
                        [
                            fixture.orderItemId,

                            fixture.orderId,

                            fixture.plantId
                        ]
                    );

                assert.equal(
                    deletedItem.rowCount,
                    1
                );


                // G. Delete the exact owned order.

                const deletedOrder =
                    await client.query(
                        `
                        DELETE FROM public.orders

                        WHERE id = $1

                          AND idempotency_key = $2
                        `,
                        [
                            fixture.orderId,

                            fixture.marker
                        ]
                    );

                assert.equal(
                    deletedOrder.rowCount,
                    1
                );


                // H. Delete the dedicated synthetic plant.

                const deletedPlant =
                    await client.query(
                        `
                        DELETE FROM public.plants

                        WHERE id = $1

                          AND name = $2
                        `,
                        [
                            fixture.plantId,

                            fixture.marker
                        ]
                    );

                assert.equal(
                    deletedPlant.rowCount,
                    1
                );
            }
        );

        ownedFixtures.delete(
            fixture.marker
        );
    }


    // ==============================================
    // 13. ASSERT HISTORICAL DATA INTEGRITY
    // ==============================================

    async function assertHistoricalIntegrity() {

        assert.ok(

            historicalBaseline,

            "Historical baseline not initialized."
        );

        assert.equal(

            ownedFixtures.size,

            0,

            "Active fixtures remain."
        );

        const current = await captureBaseline();

        assert.deepEqual(

            current,

            historicalBaseline,

            "Historical database contents changed."
        );

        return true;
    }


    // ==============================================
    // 14. CLOSE FIXTURE MANAGER
    // ==============================================

    async function close() {

        try {

            assert.equal(

                ownedFixtures.size,

                0,

                "Fixture cleanup is incomplete."
            );

        } finally {

            await pool.end();
        }
    }


    // ==============================================
    // 15. PUBLIC MANAGER INTERFACE
    // ==============================================

    return Object.freeze({

        pool,

        assertHistoricalBaseline,

        createReconciliationFixture,

        readReconciliationFixture,

        buildProviderOrder,

        expireReconciliationFixture,

        cleanupReconciliationFixture,

        assertHistoricalIntegrity,

        close
    });
}


// ==================================================
// 16. PUBLIC EXPORTS
// ==================================================

module.exports = {

    FIXTURE_CONFIG,

    BASELINE_COUNTS,

    createReconciliationFixtureManager
};
