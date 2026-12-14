
"use strict";

const test = require("node:test");

const assert = require("node:assert/strict");

const {
    validateReconciliationEnvironment
} = require("../utils/reconciliationDbSafety");

const {
    FIXTURE_CONFIG,
    BASELINE_COUNTS,
    createReconciliationFixtureManager
} = require("./helpers/reconciliationFixtures");


// ==================================================
// 1. EXPLICIT INTEGRATION APPROVAL
// ==================================================

const ENABLED =
    process.env.RUN_RECONCILIATION_INTEGRATION === "yes";


// ==================================================
// 2. REAL FIXTURE LIFECYCLE TESTS
// ==================================================

test(

    "Real PostgreSQL reconciliation fixture lifecycle",

    { skip: !ENABLED },

    async t => {

        validateReconciliationEnvironment();

        const manager =
            createReconciliationFixtureManager();

        const activeFixtures = new Set();


        // ==========================================
        // 3. TRACK FIXTURE OWNERSHIP
        // ==========================================

        async function createFixture(options) {

            const fixture =
                await manager.createReconciliationFixture(
                    options
                );

            activeFixtures.add(fixture);

            return fixture;
        }


        async function cleanupFixture(fixture) {

            await manager.cleanupReconciliationFixture(
                fixture
            );

            activeFixtures.delete(fixture);
        }


        // ==========================================
        // 4. EXECUTE TESTS
        // ==========================================

        let primaryFixture;

        let secondFixture;

        let uncertainFixture;

        let expiredFixture;

        let baselineVerified = false;


        try {

            // ======================================
            // RF01: HISTORICAL BASELINE
            // ======================================

            await t.test(

                "RF01: verifies historical database baseline",

                async () => {

                    const baseline =
                        await manager.assertHistoricalBaseline();

                    assert.equal(
                        Object.keys(baseline).length,
                        18
                    );

                    for (
                        const [table, expected]
                        of Object.entries(BASELINE_COUNTS)
                    ) {

                        assert.equal(

                            baseline[table].count,

                            expected,

                            `Unexpected count: ${table}`
                        );

                        assert.match(

                            baseline[table].fingerprint,

                            /^[a-f0-9]{32}$/
                        );
                    }

                    baselineVerified = true;
                }
            );


            assert.equal(
                baselineVerified,
                true,
                "Historical baseline verification failed."
            );


            // ======================================
            // RF02: CREATE ISOLATED FIXTURE
            // ======================================

            await t.test(

                "RF02: creates isolated synthetic fixture",

                async () => {

                    primaryFixture =
                        await createFixture();

                    assert.ok(
                        Object.isFrozen(primaryFixture)
                    );

                    assert.equal(
                        primaryFixture.customerId,
                        FIXTURE_CONFIG.customerId
                    );

                    assert.notEqual(
                        primaryFixture.orderId,
                        391
                    );

                    assert.notEqual(
                        primaryFixture.attemptId,
                        "142"
                    );

                    assert.ok(

                        ![1, 2, 3].includes(
                            primaryFixture.plantId
                        )
                    );

                    assert.match(

                        primaryFixture.marker,

                        /^tpp_rf_[a-f0-9]{32}$/
                    );

                    assert.match(

                        primaryFixture.attemptId,

                        /^[1-9][0-9]*$/
                    );
                }
            );


            assert.ok(
                primaryFixture,
                "Primary fixture creation failed."
            );


            // ======================================
            // RF03: PERSISTED FINANCIAL DATA
            // ======================================

            await t.test(

                "RF03: verifies persisted financial information",

                async () => {

                    const data =
                        await manager.readReconciliationFixture(
                            primaryFixture
                        );

                    assert.equal(
                        Number(data.order.total_amount),
                        548
                    );

                    assert.equal(
                        Number(data.order.subtotal_amount),
                        499
                    );

                    assert.equal(
                        Number(data.order.shipping_fee),
                        49
                    );

                    assert.equal(
                        Number(data.order.bundle_discount),
                        0
                    );

                    assert.equal(
                        Number(data.order.percentage_discount),
                        0
                    );

                    assert.equal(
                        data.order.status,
                        "pending"
                    );

                    assert.equal(
                        data.order.payment_status,
                        "pending"
                    );

                    assert.equal(
                        data.order.reservation_status,
                        "active"
                    );

                    assert.equal(
                        data.order.inventory_deducted,
                        false
                    );

                    assert.equal(
                        data.attempt.state,
                        "creating"
                    );

                    assert.equal(
                        Number(data.attempt.amount_paise),
                        54800
                    );

                    assert.equal(
                        data.attempt.currency,
                        "INR"
                    );

                    assert.equal(
                        data.attempt.razorpay_order_id,
                        null
                    );

                    assert.equal(
                        data.attempt.provider_linked_at,
                        null
                    );

                    assert.equal(
                        data.plant.stock,
                        10
                    );

                    assert.equal(
                        data.plant.reserved_stock,
                        1
                    );

                    assert.equal(
                        data.item.quantity,
                        1
                    );

                    assert.equal(
                        Number(data.item.price),
                        499
                    );

                    assert.equal(
                        data.transactionCount,
                        0
                    );

                    assert.equal(
                        data.fulfillmentCount,
                        0
                    );
                }
            );


            // ======================================
            // RF04: MOCK PROVIDER EVIDENCE
            // ======================================

            await t.test(

                "RF04: generates mock Razorpay evidence",

                async () => {

                    const provider =
                        manager.buildProviderOrder(
                            primaryFixture
                        );

                    assert.ok(
                        Object.isFrozen(provider)
                    );

                    assert.equal(
                        provider.entity,
                        "order"
                    );

                    assert.equal(
                        provider.id,
                        primaryFixture.providerOrderId
                    );

                    assert.equal(
                        provider.amount,
                        54800
                    );

                    assert.equal(
                        provider.currency,
                        "INR"
                    );

                    assert.equal(
                        provider.receipt,
                        primaryFixture.receipt
                    );

                    assert.equal(
                        provider.status,
                        "created"
                    );

                    assert.equal(
                        provider.partial_payment,
                        false
                    );

                    const paid =
                        manager.buildProviderOrder(

                            primaryFixture,

                            { status: "paid" }
                        );

                    assert.equal(
                        paid.status,
                        "paid"
                    );

                    assert.equal(
                        provider.status,
                        "created"
                    );
                }
            );


            // ======================================
            // RF05: UNIQUE FIXTURE IDENTITIES
            // ======================================

            await t.test(

                "RF05: generates unique fixture identities",

                async () => {

                    secondFixture =
                        await createFixture();

                    const uniqueFields = [

                        "marker",

                        "receipt",

                        "idempotencyKey",

                        "fingerprint",

                        "providerOrderId",

                        "plantId",

                        "orderId",

                        "orderItemId",

                        "attemptId"
                    ];

                    for (const field of uniqueFields) {

                        assert.notEqual(

                            primaryFixture[field],

                            secondFixture[field],

                            `Duplicate fixture field: ${field}`
                        );
                    }
                }
            );


            // ======================================
            // RF06: UNCERTAIN PAYMENT ATTEMPT
            // ======================================

            await t.test(

                "RF06: creates uncertain payment attempt",

                async () => {

                    uncertainFixture =
                        await createFixture({

                            state: "creation_unknown"
                        });

                    const data =
                        await manager.readReconciliationFixture(
                            uncertainFixture
                        );

                    assert.equal(

                        data.attempt.state,

                        "creation_unknown"
                    );

                    assert.equal(

                        data.attempt.last_error_code,

                        "PROVIDER_CREATION_UNCERTAIN"
                    );

                    assert.equal(

                        data.attempt.razorpay_order_id,

                        null
                    );

                    assert.equal(
                        data.transactionCount,
                        0
                    );
                }
            );


            // ======================================
            // RF07: EXPIRED RESERVATION
            // ======================================

            await t.test(

                "RF07: creates expired reservation",

                async () => {

                    expiredFixture =
                        await createFixture({

                            expired: true
                        });

                    const data =
                        await manager.readReconciliationFixture(
                            expiredFixture
                        );

                    const reservedAt =
                        Date.parse(
                            data.order.reserved_at
                        );

                    const expiresAt =
                        Date.parse(
                            data.order.reservation_expires_at
                        );

                    assert.ok(
                        Number.isFinite(reservedAt)
                    );

                    assert.ok(
                        Number.isFinite(expiresAt)
                    );

                    assert.ok(
                        reservedAt < expiresAt
                    );

                    const client =
                        await manager.pool.connect();

                    try {

                        const result =
                            await client.query(

                                `
                                SELECT
                                    reservation_expires_at
                                        <= clock_timestamp()
                                        AS expired

                                FROM public.orders

                                WHERE id = $1
                                  AND idempotency_key = $2
                                `,

                                [
                                    expiredFixture.orderId,

                                    expiredFixture.marker
                                ]
                            );

                        assert.equal(
                            result.rows.length,
                            1
                        );

                        assert.equal(
                            result.rows[0].expired,
                            true
                        );

                    } finally {

                        client.release();
                    }

                    assert.equal(

                        data.order.reservation_status,

                        "active"
                    );

                    assert.equal(
                        data.plant.reserved_stock,
                        1
                    );
                }
            );


            // ======================================
            // RF08: EXPIRE EXISTING RESERVATION
            // ======================================

            await t.test(

                "RF08: expires existing reservation safely",

                async () => {

                    const before =
                        await manager.readReconciliationFixture(
                            primaryFixture
                        );

                    await manager.expireReconciliationFixture(
                        primaryFixture
                    );

                    const after =
                        await manager.readReconciliationFixture(
                            primaryFixture
                        );

                    assert.ok(

                        Date.parse(
                            after.order.reservation_expires_at
                        )

                        <

                        Date.parse(
                            before.order.reservation_expires_at
                        )
                    );

                    assert.equal(

                        after.order.reservation_status,

                        "active"
                    );

                    assert.deepEqual(

                        after.attempt,

                        before.attempt
                    );

                    assert.deepEqual(

                        after.plant,

                        before.plant
                    );

                    assert.equal(
                        after.transactionCount,
                        0
                    );

                    assert.equal(
                        after.fulfillmentCount,
                        0
                    );
                }
            );


            // ======================================
            // RF09: UNAUTHORIZED FIXTURE ACCESS
            // ======================================

            await t.test(

                "RF09: rejects unauthorized fixture access",

                async () => {

                    const unauthorized = {

                        ...primaryFixture
                    };

                    const historical = {

                        ...primaryFixture,

                        orderId: 391,

                        attemptId: "142",

                        plantId: 1
                    };

                    for (
                        const fixture of [
                            unauthorized,
                            historical
                        ]
                    ) {

                        await assert.rejects(

                            () =>
                                manager.readReconciliationFixture(
                                    fixture
                                ),

                            /Unknown or unauthorized fixture/
                        );

                        await assert.rejects(

                            () =>
                                manager.expireReconciliationFixture(
                                    fixture
                                ),

                            /Unknown or unauthorized fixture/
                        );

                        await assert.rejects(

                            () =>
                                manager.cleanupReconciliationFixture(
                                    fixture
                                ),

                            /Unknown or unauthorized fixture/
                        );

                        assert.throws(

                            () =>
                                manager.buildProviderOrder(
                                    fixture
                                ),

                            /Unknown or unauthorized fixture/
                        );
                    }
                }
            );


            // ======================================
            // RF10: INVALID CONFIGURATION
            // ======================================

            await t.test(

                "RF10: rejects invalid fixture configuration",

                async () => {

                    for (
                        const state of [

                            "awaiting_payment",

                            "captured",

                            "completed",

                            "review_required",

                            "closed",

                            "invalid"
                        ]
                    ) {

                        await assert.rejects(

                            () =>
                                manager.createReconciliationFixture({
                                    state
                                }),

                            /Invalid fixture attempt state/
                        );
                    }

                    await assert.rejects(

                        () =>
                            manager.createReconciliationFixture({

                                expired: "yes"
                            }),

                        { code: "ERR_ASSERTION" }
                    );
                }
            );


            // ======================================
            // RF11: CONTROLLED CLEANUP
            // ======================================

            await t.test(

                "RF11: removes only owned synthetic fixtures",

                async () => {

                    assert.equal(
                        activeFixtures.size,
                        4
                    );

                    for (
                        const fixture of
                        [...activeFixtures].reverse()
                    ) {

                        await cleanupFixture(fixture);
                    }

                    assert.equal(
                        activeFixtures.size,
                        0
                    );

                    await assert.rejects(

                        () =>
                            manager.readReconciliationFixture(
                                primaryFixture
                            ),

                        /Unknown or unauthorized fixture/
                    );
                }
            );


            // ======================================
            // RF12: HISTORICAL INTEGRITY
            // ======================================

            await t.test(

                "RF12: preserves all 18 historical table fingerprints",

                async () => {

                    assert.equal(

                        await manager.assertHistoricalIntegrity(),

                        true
                    );
                }
            );

        } finally {

            // ======================================
            // 5. EMERGENCY CONTROLLED CLEANUP
            // ======================================

            const errors = [];

            for (
                const fixture of
                [...activeFixtures].reverse()
            ) {

                try {

                    await cleanupFixture(fixture);

                } catch (error) {

                    errors.push(error);

                    console.error(

                        "Fixture cleanup failed:",

                        fixture.marker,

                        error.code || error.name
                    );
                }
            }


            // Always verify historical data after
            // cleanup, including when tests fail.

            if (baselineVerified) {

                try {

                    await manager.assertHistoricalIntegrity();

                } catch (error) {

                    errors.push(error);
                }
            }


            // Always close the database pool.

            try {

                await manager.close();

            } catch (error) {

                errors.push(error);
            }


            if (errors.length > 0) {

                throw new AggregateError(

                    errors,

                    "Fixture cleanup or integrity verification failed."
                );
            }
        }
    }
);
