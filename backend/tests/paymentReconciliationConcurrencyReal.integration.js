
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
    validateReconciliationEnvironment
} = require("../utils/reconciliationDbSafety");

const {
    createReconciliationFixtureManager
} = require("./helpers/reconciliationFixtures");

const {
    createPaymentReconciliationService
} = require("../utils/paymentReconciliation");

const {
    linkProviderOrder
} = require("../utils/paymentAttempts");

const {
    runTransaction
} = require("../utils/orderLifecycle");


// ==================================================
// 1. EXPLICIT INTEGRATION APPROVAL
// ==================================================

const ENABLED =
    process.env.RUN_RECONCILIATION_INTEGRATION === "yes";


// ==================================================
// 2. DETERMINISTIC CONCURRENCY BARRIER
// ==================================================

function createBarrier(participants, timeoutMs = 15000) {

    assert.ok(Number.isInteger(participants));
    assert.ok(participants > 0);

    let arrived = 0;
    let timer;

    let resolveBarrier;
    let rejectBarrier;

    const gate = new Promise((resolve, reject) => {

        resolveBarrier = resolve;
        rejectBarrier = reject;
    });

    gate.catch(() => {});

    async function wait() {

        arrived++;

        if (arrived === 1) {

            timer = setTimeout(() => {

                rejectBarrier(
                    new Error("Concurrency barrier timed out.")
                );

            }, timeoutMs);
        }

        if (arrived === participants) {

            clearTimeout(timer);

            resolveBarrier();
        }

        await gate;
    }

    function close() {

        clearTimeout(timer);

        rejectBarrier(
            new Error("Concurrency barrier closed.")
        );
    }

    return Object.freeze({

        wait,

        close,

        get arrived() {

            return arrived;
        }
    });
}


// ==================================================
// 3. SYNCHRONIZED MOCK RECONCILIATION SERVICE
// ==================================================

function createConcurrentService({

    pool,

    barrier,

    providerOrder

}) {

    const adapter = {

        async discoverOrder(snapshot) {

            assert.ok(Object.isFrozen(snapshot));

            assert.equal(
                snapshot.receipt,
                providerOrder.receipt
            );

            await barrier.wait();

            return Object.freeze({

                outcome: "matched",

                attemptId: snapshot.id,

                order: providerOrder
            });
        }
    };

    return createPaymentReconciliationService({

        pool,

        adapter
    });
}


// ==================================================
// 4. EXECUTE RECONCILIATION
// ==================================================

function reconcile(service, fixture) {

    return service.reconcileAttempt(

        fixture.customerId,

        fixture.orderId,

        fixture.attemptId
    );
}


// ==================================================
// 5. VERIFY FINANCIAL INTEGRITY
// ==================================================

function assertFinancialIntegrity(before, after) {

    assert.deepEqual(
        after.order,
        before.order
    );

    assert.deepEqual(
        after.plant,
        before.plant
    );

    assert.deepEqual(
        after.item,
        before.item
    );

    assert.equal(before.transactionCount, 0);

    assert.equal(after.transactionCount, 0);

    assert.equal(before.fulfillmentCount, 0);

    assert.equal(after.fulfillmentCount, 0);

    assert.equal(
        after.order.status,
        "pending"
    );

    assert.equal(
        after.order.payment_status,
        "pending"
    );

    assert.equal(
        after.order.reservation_status,
        "active"
    );

    assert.equal(
        after.order.inventory_deducted,
        false
    );

    assert.equal(after.plant.stock, 10);

    assert.equal(after.plant.reserved_stock, 1);

    for (const field of [

        "id",

        "order_id",

        "receipt",

        "amount_paise",

        "currency",

        "created_at"

    ]) {

        assert.equal(

            after.attempt[field],

            before.attempt[field],

            `Unexpected attempt change: ${field}`
        );
    }
}


// ==================================================
// 6. VERIFY RECONCILIATION RESULT
// ==================================================

function assertLinkedResult(

    result,

    fixture,

    expectedState

) {

    assert.deepEqual(result, {

        outcome: "linked",

        attemptId: fixture.attemptId,

        state: expectedState,

        requiresReview:
            expectedState === "review_required"
    });
}


// ==================================================
// 7. REAL POSTGRESQL CONCURRENCY TESTS
// ==================================================

test(

    "Real PostgreSQL concurrent payment reconciliation",

    { skip: !ENABLED },

    async t => {

        validateReconciliationEnvironment();

        const manager =
            createReconciliationFixtureManager();

        const activeFixtures = new Set();

        let cleanupFailed = false;

        let baselineVerified = false;


        // ==========================================
        // 8. ISOLATED FIXTURE EXECUTION
        // ==========================================

        async function withFixture(operation) {

            assert.equal(

                cleanupFailed,

                false,

                "Previous fixture cleanup failed."
            );

            const fixture =
                await manager.createReconciliationFixture();

            activeFixtures.add(fixture);

            let operationError;

            try {

                await operation(fixture);

            } catch (error) {

                operationError = error;

                throw error;

            } finally {

                try {

                    await manager.cleanupReconciliationFixture(
                        fixture
                    );

                    activeFixtures.delete(fixture);

                } catch (cleanupError) {

                    cleanupFailed = true;

                    console.error(

                        "Unresolved synthetic fixture:",

                        fixture.marker
                    );

                    if (operationError) {

                        throw new AggregateError(

                            [
                                operationError,
                                cleanupError
                            ],

                            "Test and fixture cleanup failed."
                        );
                    }

                    throw cleanupError;
                }
            }
        }


        // ==========================================
        // 9. CREATE INTERLEAVED RECONCILIATION
        // SERVICE
        // ==========================================

        function createInterleavedService(operation) {

            return createPaymentReconciliationService({

                pool: manager.pool,

                adapter: {

                    async discoverOrder(snapshot) {

                        assert.ok(
                            Object.isFrozen(snapshot)
                        );

                        return operation(snapshot);
                    }
                }
            });
        }


        // ==========================================
        // 10. VERIFY SAME PROVIDER CONCURRENCY
        // ==========================================

        async function verifyConcurrentRecovery(count) {

            await withFixture(async fixture => {

                const before =
                    await manager.readReconciliationFixture(
                        fixture
                    );

                const provider =
                    manager.buildProviderOrder(fixture);

                const barrier =
                    createBarrier(count);

                try {

                    const service =
                        createConcurrentService({

                            pool: manager.pool,

                            barrier,

                            providerOrder: provider
                        });

                    const requests = Array.from(

                        { length: count },

                        () => reconcile(service, fixture)
                    );

                    const results =
                        await Promise.allSettled(requests);

                    assert.equal(
                        barrier.arrived,
                        count
                    );

                    for (const result of results) {

                        assert.equal(

                            result.status,

                            "fulfilled",

                            result.reason?.message
                        );

                        assertLinkedResult(

                            result.value,

                            fixture,

                            "awaiting_payment"
                        );
                    }

                    const after =
                        await manager.readReconciliationFixture(
                            fixture
                        );

                    assert.equal(

                        after.attempt.state,

                        "awaiting_payment"
                    );

                    assert.equal(

                        after.attempt.razorpay_order_id,

                        fixture.providerOrderId
                    );

                    assert.equal(

                        after.attempt.last_error_code,

                        null
                    );

                    assert.ok(

                        Number.isFinite(

                            Date.parse(
                                after.attempt.provider_linked_at
                            )
                        )
                    );

                    assertFinancialIntegrity(

                        before,

                        after
                    );

                } finally {

                    barrier.close();
                }
            });
        }


        // ==========================================
        // 11. CHANGE SYNTHETIC ATTEMPT RECEIPT
        // ==========================================

        async function replaceReceipt(

            fixture,

            expected,

            replacement

        ) {

            await runTransaction(

                manager.pool,

                async client => {

                    const order =
                        await client.query(
                            `
                            SELECT id

                            FROM public.orders

                            WHERE id = $1

                              AND user_id = $2

                              AND idempotency_key = $3

                            FOR UPDATE
                            `,
                            [
                                fixture.orderId,

                                fixture.customerId,

                                fixture.marker
                            ]
                        );

                    assert.equal(
                        order.rows.length,
                        1
                    );

                    const result =
                        await client.query(
                            `
                            UPDATE public.payment_attempts

                            SET receipt = $1

                            WHERE id = $2

                              AND order_id = $3

                              AND receipt = $4

                              AND state = 'creating'

                              AND razorpay_order_id IS NULL

                            RETURNING id
                            `,
                            [
                                replacement,

                                fixture.attemptId,

                                fixture.orderId,

                                expected
                            ]
                        );

                    assert.equal(
                        result.rows.length,
                        1
                    );
                }
            );
        }


        // ==========================================
        // 12. CHANGE SYNTHETIC ATTEMPT AMOUNT
        // ==========================================

        async function replaceAmount(

            fixture,

            expected,

            replacement

        ) {

            await runTransaction(

                manager.pool,

                async client => {

                    const order =
                        await client.query(
                            `
                            SELECT id

                            FROM public.orders

                            WHERE id = $1

                              AND user_id = $2

                              AND idempotency_key = $3

                            FOR UPDATE
                            `,
                            [
                                fixture.orderId,

                                fixture.customerId,

                                fixture.marker
                            ]
                        );

                    assert.equal(
                        order.rows.length,
                        1
                    );

                    const result =
                        await client.query(
                            `
                            UPDATE public.payment_attempts

                            SET amount_paise = $1

                            WHERE id = $2

                              AND order_id = $3

                              AND receipt = $4

                              AND amount_paise = $5

                              AND state = 'creating'

                              AND razorpay_order_id IS NULL

                            RETURNING id
                            `,
                            [
                                replacement,

                                fixture.attemptId,

                                fixture.orderId,

                                fixture.receipt,

                                expected
                            ]
                        );

                    assert.equal(
                        result.rows.length,
                        1
                    );
                }
            );
        }


        // ==========================================
        // 13. EXECUTE ALL CONCURRENCY TESTS
        // ==========================================

        try {

            await manager.assertHistoricalBaseline();

            baselineVerified = true;


            // ======================================
            // RC01: TWO CONCURRENT REQUESTS
            // ======================================

            await t.test(

                "RC01: two concurrent reconciliation requests",

                async () => {

                    await verifyConcurrentRecovery(2);
                }
            );


            // ======================================
            // RC02: TEN CONCURRENT REQUESTS
            // ======================================

            await t.test(

                "RC02: ten concurrent reconciliation requests",

                async () => {

                    await verifyConcurrentRecovery(10);
                }
            );


            // ======================================
            // RC03: CONFLICTING PROVIDER IDENTITIES
            // ======================================

            await t.test(

                "RC03: rejects conflicting provider identities",

                async () => {

                    await withFixture(async fixture => {

                        const before =
                            await manager.readReconciliationFixture(
                                fixture
                            );

                        const firstProvider =
                            manager.buildProviderOrder(
                                fixture
                            );

                        const secondProvider =
                            manager.buildProviderOrder(

                                fixture,

                                {

                                    id:
                                        `${fixture.providerOrderId}B`
                                }
                            );

                        const barrier =
                            createBarrier(2);

                        try {

                            const firstService =
                                createConcurrentService({

                                    pool: manager.pool,

                                    barrier,

                                    providerOrder:
                                        firstProvider
                                });

                            const secondService =
                                createConcurrentService({

                                    pool: manager.pool,

                                    barrier,

                                    providerOrder:
                                        secondProvider
                                });

                            const results =
                                await Promise.allSettled([

                                    reconcile(
                                        firstService,
                                        fixture
                                    ),

                                    reconcile(
                                        secondService,
                                        fixture
                                    )
                                ]);

                            assert.equal(
                                barrier.arrived,
                                2
                            );

                            const successful =
                                results.filter(

                                    result =>
                                        result.status ===
                                        "fulfilled"
                                );

                            const rejected =
                                results.filter(

                                    result =>
                                        result.status ===
                                        "rejected"
                                );

                            assert.equal(
                                successful.length,
                                1
                            );

                            assert.equal(
                                rejected.length,
                                1
                            );

                            assertLinkedResult(

                                successful[0].value,

                                fixture,

                                "awaiting_payment"
                            );

                            assert.equal(

                                rejected[0].reason.code,

                                "PROVIDER_ORDER_CONFLICT"
                            );

                            const winningIndex =
                                results.findIndex(

                                    result =>
                                        result.status ===
                                        "fulfilled"
                                );

                            const winningProvider =
                                winningIndex === 0

                                    ? firstProvider

                                    : secondProvider;

                            const after =
                                await manager.readReconciliationFixture(
                                    fixture
                                );

                            assert.equal(

                                after.attempt.razorpay_order_id,

                                winningProvider.id
                            );

                            assert.equal(

                                after.attempt.state,

                                "awaiting_payment"
                            );

                            assertFinancialIntegrity(

                                before,

                                after
                            );

                        } finally {

                            barrier.close();
                        }
                    });
                }
            );


            // ======================================
            // RC04: NORMAL LINK VS RECONCILIATION
            // ======================================

            await t.test(

                "RC04: preserves concurrent normal payment link",

                async () => {

                    await withFixture(async fixture => {

                        const before =
                            await manager.readReconciliationFixture(
                                fixture
                            );

                        const provider =
                            manager.buildProviderOrder(
                                fixture
                            );

                        let concurrentLink;

                        let discoveryCalls = 0;

                        const service =
                            createInterleavedService(

                                async snapshot => {

                                    discoveryCalls++;

                                    concurrentLink =
                                        await linkProviderOrder(

                                            manager.pool,

                                            fixture.customerId,

                                            fixture.orderId,

                                            fixture.attemptId,

                                            provider
                                        );

                                    assert.equal(

                                        concurrentLink.state,

                                        "awaiting_payment"
                                    );

                                    return {

                                        outcome: "matched",

                                        attemptId: snapshot.id,

                                        order: provider
                                    };
                                }
                            );

                        const result =
                            await reconcile(
                                service,
                                fixture
                            );

                        const after =
                            await manager.readReconciliationFixture(
                                fixture
                            );

                        assertLinkedResult(

                            result,

                            fixture,

                            "awaiting_payment"
                        );

                        assert.equal(

                            after.attempt.razorpay_order_id,

                            provider.id
                        );

                        assert.equal(

                            Date.parse(
                                after.attempt.provider_linked_at
                            ),

                            new Date(
                                concurrentLink.provider_linked_at
                            ).getTime()
                        );

                        assert.equal(
                            discoveryCalls,
                            1
                        );

                        assertFinancialIntegrity(

                            before,

                            after
                        );
                    });
                }
            );


            // ======================================
            // RC05: RESERVATION EXPIRY DURING
            // PROVIDER DISCOVERY
            // ======================================

            await t.test(

                "RC05: reservation expiry during discovery requires review",

                async () => {

                    await withFixture(async fixture => {

                        const provider =
                            manager.buildProviderOrder(
                                fixture
                            );

                        let expiredBaseline;

                        const service =
                            createInterleavedService(

                                async snapshot => {

                                    await manager.expireReconciliationFixture(
                                        fixture
                                    );

                                    expiredBaseline =
                                        await manager.readReconciliationFixture(
                                            fixture
                                        );

                                    return {

                                        outcome: "matched",

                                        attemptId: snapshot.id,

                                        order: provider
                                    };
                                }
                            );

                        const result =
                            await reconcile(
                                service,
                                fixture
                            );

                        const after =
                            await manager.readReconciliationFixture(
                                fixture
                            );

                        assertLinkedResult(

                            result,

                            fixture,

                            "review_required"
                        );

                        assert.equal(

                            after.attempt.razorpay_order_id,

                            provider.id
                        );

                        assert.equal(

                            after.attempt.last_error_code,

                            "PROVIDER_ORDER_REVIEW_REQUIRED"
                        );

                        assertFinancialIntegrity(

                            expiredBaseline,

                            after
                        );
                    });
                }
            );


            // ======================================
            // RC06: CONCURRENT LINK ESCALATION
            // ======================================

            await t.test(

                "RC06: paid provider evidence escalates concurrent link",

                async () => {

                    await withFixture(async fixture => {

                        const before =
                            await manager.readReconciliationFixture(
                                fixture
                            );

                        const createdProvider =
                            manager.buildProviderOrder(
                                fixture
                            );

                        const paidProvider =
                            manager.buildProviderOrder(

                                fixture,

                                { status: "paid" }
                            );

                        let originalLink;

                        const service =
                            createInterleavedService(

                                async snapshot => {

                                    originalLink =
                                        await linkProviderOrder(

                                            manager.pool,

                                            fixture.customerId,

                                            fixture.orderId,

                                            fixture.attemptId,

                                            createdProvider
                                        );

                                    assert.equal(

                                        originalLink.state,

                                        "awaiting_payment"
                                    );

                                    return {

                                        outcome: "matched",

                                        attemptId: snapshot.id,

                                        order: paidProvider
                                    };
                                }
                            );

                        const result =
                            await reconcile(
                                service,
                                fixture
                            );

                        const after =
                            await manager.readReconciliationFixture(
                                fixture
                            );

                        assertLinkedResult(

                            result,

                            fixture,

                            "review_required"
                        );

                        assert.equal(

                            after.attempt.razorpay_order_id,

                            createdProvider.id
                        );

                        assert.equal(

                            after.attempt.last_error_code,

                            "PROVIDER_ORDER_REVIEW_REQUIRED"
                        );

                        assert.equal(

                            Date.parse(
                                after.attempt.provider_linked_at
                            ),

                            new Date(
                                originalLink.provider_linked_at
                            ).getTime()
                        );

                        assertFinancialIntegrity(

                            before,

                            after
                        );
                    });
                }
            );


            // ======================================
            // RC07: PRESERVE EXISTING REVIEW STATE
            // ======================================

            await t.test(

                "RC07: never downgrades existing review state",

                async () => {

                    await withFixture(async fixture => {

                        const paidProvider =
                            manager.buildProviderOrder(

                                fixture,

                                { status: "paid" }
                            );

                        const createdProvider =
                            manager.buildProviderOrder(
                                fixture
                            );

                        let reviewBaseline;

                        const service =
                            createInterleavedService(

                                async snapshot => {

                                    const linked =
                                        await linkProviderOrder(

                                            manager.pool,

                                            fixture.customerId,

                                            fixture.orderId,

                                            fixture.attemptId,

                                            paidProvider
                                        );

                                    assert.equal(

                                        linked.state,

                                        "review_required"
                                    );

                                    reviewBaseline =
                                        await manager.readReconciliationFixture(
                                            fixture
                                        );

                                    return {

                                        outcome: "matched",

                                        attemptId: snapshot.id,

                                        order: createdProvider
                                    };
                                }
                            );

                        const result =
                            await reconcile(
                                service,
                                fixture
                            );

                        const after =
                            await manager.readReconciliationFixture(
                                fixture
                            );

                        assertLinkedResult(

                            result,

                            fixture,

                            "review_required"
                        );

                        assert.deepEqual(

                            after,

                            reviewBaseline,

                            "Existing review state was modified."
                        );
                    });
                }
            );


            // ======================================
            // RC08: STALE RECEIPT SNAPSHOT
            // ======================================

            await t.test(

                "RC08: rejects stale receipt snapshot",

                async () => {

                    await withFixture(async fixture => {

                        const before =
                            await manager.readReconciliationFixture(
                                fixture
                            );

                        const provider =
                            manager.buildProviderOrder(
                                fixture
                            );

                        const changedReceipt =
                            `${fixture.receipt.slice(0, -1)}${
                                fixture.receipt.endsWith("a")
                                    ? "b"
                                    : "a"
                            }`;

                        let receiptChanged = false;

                        const service =
                            createInterleavedService(

                                async snapshot => {

                                    await replaceReceipt(

                                        fixture,

                                        fixture.receipt,

                                        changedReceipt
                                    );

                                    receiptChanged = true;

                                    return {

                                        outcome: "matched",

                                        attemptId: snapshot.id,

                                        order: provider
                                    };
                                }
                            );

                        try {

                            await assert.rejects(

                                () =>
                                    reconcile(
                                        service,
                                        fixture
                                    ),

                                {

                                    code:
                                        "STALE_RECONCILIATION_SNAPSHOT"
                                }
                            );

                            assert.equal(
                                receiptChanged,
                                true
                            );

                            const client =
                                await manager.pool.connect();

                            try {

                                const result =
                                    await client.query(
                                        `
                                        SELECT

                                            receipt,

                                            state,

                                            razorpay_order_id

                                        FROM public.payment_attempts

                                        WHERE id = $1

                                          AND order_id = $2
                                        `,
                                        [
                                            fixture.attemptId,

                                            fixture.orderId
                                        ]
                                    );

                                assert.equal(
                                    result.rows.length,
                                    1
                                );

                                assert.equal(

                                    result.rows[0].receipt,

                                    changedReceipt
                                );

                                assert.equal(

                                    result.rows[0].state,

                                    "creating"
                                );

                                assert.equal(

                                    result.rows[0].razorpay_order_id,

                                    null
                                );

                            } finally {

                                client.release();
                            }

                        } finally {

                            if (receiptChanged) {

                                await replaceReceipt(

                                    fixture,

                                    changedReceipt,

                                    fixture.receipt
                                );
                            }
                        }

                        const after =
                            await manager.readReconciliationFixture(
                                fixture
                            );

                        assert.deepEqual(

                            after,

                            before
                        );
                    });
                }
            );


            // ======================================
            // RC09: STALE FINANCIAL SNAPSHOT
            // ======================================

            await t.test(

                "RC09: rejects stale financial snapshot",

                async () => {

                    await withFixture(async fixture => {

                        const before =
                            await manager.readReconciliationFixture(
                                fixture
                            );

                        const provider =
                            manager.buildProviderOrder(
                                fixture
                            );

                        const changedAmount =
                            fixture.amountPaise + 1;

                        let amountChanged = false;

                        const service =
                            createInterleavedService(

                                async snapshot => {

                                    await replaceAmount(

                                        fixture,

                                        fixture.amountPaise,

                                        changedAmount
                                    );

                                    amountChanged = true;

                                    return {

                                        outcome: "matched",

                                        attemptId: snapshot.id,

                                        order: provider
                                    };
                                }
                            );

                        try {

                            await assert.rejects(

                                () =>
                                    reconcile(
                                        service,
                                        fixture
                                    ),

                                {

                                    code:
                                        "STALE_RECONCILIATION_SNAPSHOT"
                                }
                            );

                            assert.equal(
                                amountChanged,
                                true
                            );

                            const changed =
                                await manager.readReconciliationFixture(
                                    fixture
                                );

                            assert.equal(

                                Number(
                                    changed.attempt.amount_paise
                                ),

                                changedAmount
                            );

                            assert.equal(

                                changed.attempt.state,

                                "creating"
                            );

                            assert.equal(

                                changed.attempt.razorpay_order_id,

                                null
                            );

                            assert.deepEqual(

                                changed.order,

                                before.order
                            );

                            assert.deepEqual(

                                changed.plant,

                                before.plant
                            );

                            assert.deepEqual(

                                changed.item,

                                before.item
                            );

                            assert.equal(
                                changed.transactionCount,
                                0
                            );

                            assert.equal(
                                changed.fulfillmentCount,
                                0
                            );

                        } finally {

                            if (amountChanged) {

                                await replaceAmount(

                                    fixture,

                                    changedAmount,

                                    fixture.amountPaise
                                );
                            }
                        }

                        const after =
                            await manager.readReconciliationFixture(
                                fixture
                            );

                        assert.deepEqual(

                            after,

                            before
                        );
                    });
                }
            );


            // ======================================
            // RC10-RC14 WILL BE ADDED HERE
            // ======================================


        } finally {

            // ======================================
            // 14. FINAL INTEGRITY VERIFICATION
            // ======================================

            const errors = [];

            if (activeFixtures.size > 0) {

                for (const fixture of activeFixtures) {

                    console.error(

                        "Unresolved synthetic fixture:",

                        fixture.marker
                    );
                }

                errors.push(

                    new Error(

                        "Fixture cleanup remains unresolved."
                    )
                );
            }

            if (baselineVerified) {

                try {

                    await manager.assertHistoricalIntegrity();

                } catch (error) {

                    errors.push(error);
                }
            }

            try {

                await manager.close();

            } catch (error) {

                errors.push(error);
            }

            if (errors.length > 0) {

                throw new AggregateError(

                    errors,

                    "Concurrency integrity verification failed."
                );
            }
        }
    }
);
