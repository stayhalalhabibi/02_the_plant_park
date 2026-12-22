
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
    createRazorpayReconciliationAdapter
} = require("../utils/razorpayReconciliationAdapter");

const {
    createPaymentReconciliationService
} = require("../utils/paymentReconciliation");


// ==================================================
// 1. EXPLICIT INTEGRATION APPROVAL
// ==================================================

const ENABLED =
    process.env.RUN_RECONCILIATION_INTEGRATION === "yes";


// ==================================================
// 2. MOCK PROVIDER COLLECTION
// ==================================================

function collection(items) {

    return {

        entity: "collection",

        count: items.length,

        items
    };
}


// ==================================================
// 3. MOCK RAZORPAY PROVIDER
// ==================================================

function createMockProvider({

    orders = [],

    fetchedOrder,

    timeout = false

} = {}) {

    const calls = {

        search: 0,

        fetch: 0,

        create: 0,

        capture: 0,

        refund: 0
    };


    function forbidden(operation) {

        calls[operation]++;

        throw new Error(
            `Forbidden provider operation: ${operation}`
        );
    }


    const client = {

        orders: {

            async all(query) {

                calls.search++;

                assert.equal(
                    typeof query.receipt,
                    "string"
                );

                assert.equal(
                    query.count,
                    100
                );

                assert.equal(
                    query.skip,
                    0
                );

                if (timeout) {

                    // No timer or network connection
                    // is created by this pending promise.

                    return new Promise(() => {});
                }

                return collection(orders);
            },


            async fetch(orderId) {

                calls.fetch++;

                assert.equal(
                    typeof orderId,
                    "string"
                );

                return fetchedOrder === undefined

                    ? orders.find(
                        order => order.id === orderId
                    )

                    : fetchedOrder;
            },


            async create() {

                return forbidden("create");
            }
        },


        payments: {

            async capture() {

                return forbidden("capture");
            },


            async refund() {

                return forbidden("refund");
            }
        }
    };


    return {

        client,

        calls
    };
}


// ==================================================
// 4. ASSERT NO PROVIDER MUTATIONS
// ==================================================

function assertNoProviderMutations(calls) {

    assert.equal(calls.create, 0);

    assert.equal(calls.capture, 0);

    assert.equal(calls.refund, 0);
}


// ==================================================
// 5. ASSERT FINANCIAL AND INVENTORY INTEGRITY
// ==================================================

function assertNoFinancialSideEffects(before, after) {

    // Reconciliation must not modify the order,
    // plant inventory or order item.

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


    // Reconciliation does not establish payment
    // capture or fulfillment.

    assert.equal(
        before.transactionCount,
        0
    );

    assert.equal(
        after.transactionCount,
        0
    );

    assert.equal(
        before.fulfillmentCount,
        0
    );

    assert.equal(
        after.fulfillmentCount,
        0
    );


    assert.equal(
        after.order.status,
        "pending"
    );

    assert.equal(
        after.order.payment_status,
        "pending"
    );

    assert.equal(
        after.order.inventory_deducted,
        false
    );

    assert.equal(
        after.order.reservation_status,
        "active"
    );

    assert.equal(
        after.plant.stock,
        10
    );

    assert.equal(
        after.plant.reserved_stock,
        1
    );


    // Trusted payment identity and financial
    // information must remain unchanged.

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
// 6. ASSERT UNRESOLVED ATTEMPT PRESERVATION
// ==================================================

function assertUnchangedAttempt(before, after) {

    assertNoFinancialSideEffects(
        before,
        after
    );

    assert.deepEqual(

        after.attempt,

        before.attempt,

        "Unresolved payment attempt was modified."
    );
}


// ==================================================
// 7. ASSERT SUCCESSFUL PROVIDER LINK
// ==================================================

function assertLinkedAttempt({

    fixture,

    before,

    after,

    result,

    expectedState

}) {

    assert.deepEqual(

        result,

        {

            outcome: "linked",

            attemptId: fixture.attemptId,

            state: expectedState,

            requiresReview:
                expectedState === "review_required"
        }
    );


    assert.equal(

        after.attempt.state,

        expectedState
    );


    assert.equal(

        after.attempt.razorpay_order_id,

        fixture.providerOrderId
    );


    assert.ok(

        Number.isFinite(

            Date.parse(
                after.attempt.provider_linked_at
            )
        ),

        "Provider link timestamp is missing."
    );


    assert.equal(

        after.attempt.last_error_code,

        expectedState === "review_required"

            ? "PROVIDER_ORDER_REVIEW_REQUIRED"

            : null
    );


    assertNoFinancialSideEffects(
        before,
        after
    );
}


// ==================================================
// 8. REAL POSTGRESQL INTEGRATION TESTS
// ==================================================

test(

    "Real PostgreSQL payment reconciliation",

    { skip: !ENABLED },

    async t => {

        validateReconciliationEnvironment();

        const manager =
            createReconciliationFixtureManager();

        const activeFixtures = new Set();

        let baselineVerified = false;

        let cleanupFailed = false;


        // ==========================================
        // 9. CREATE SERVICE WITH MOCK PROVIDER
        // ==========================================

        function createService(providerOptions) {

            const mock =
                createMockProvider(providerOptions);

            const adapter =
                createRazorpayReconciliationAdapter(

                    mock.client,

                    { timeoutMs: 100 }
                );

            const service =
                createPaymentReconciliationService({

                    pool: manager.pool,

                    adapter
                });

            return {

                service,

                calls: mock.calls
            };
        }


        // ==========================================
        // 10. ISOLATED FIXTURE EXECUTION
        // ==========================================

        async function withFixture(options, operation) {

            assert.equal(

                cleanupFailed,

                false,

                "Previous fixture cleanup failed."
            );


            const fixture =
                await manager.createReconciliationFixture(
                    options
                );

            activeFixtures.add(fixture);


            let operationError;


            try {

                return await operation(fixture);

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

                        "Fixture cleanup failed:",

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
        // 11. RECONCILE EXACT OWNED FIXTURE
        // ==========================================

        async function reconcile(service, fixture) {

            return service.reconcileAttempt(

                fixture.customerId,

                fixture.orderId,

                fixture.attemptId
            );
        }


        // ==========================================
        // 12. MATCHED PROVIDER SCENARIO
        // ==========================================

        async function verifyMatched({

            fixtureOptions = {},

            providerStatus = "created",

            expectedState = "awaiting_payment"

        } = {}) {

            await withFixture(

                fixtureOptions,

                async fixture => {

                    const before =
                        await manager.readReconciliationFixture(
                            fixture
                        );

                    const provider =
                        manager.buildProviderOrder(

                            fixture,

                            { status: providerStatus }
                        );

                    const { service, calls } =
                        createService({

                            orders: [provider]
                        });


                    const result =
                        await reconcile(
                            service,
                            fixture
                        );


                    const after =
                        await manager.readReconciliationFixture(
                            fixture
                        );


                    assertLinkedAttempt({

                        fixture,

                        before,

                        after,

                        result,

                        expectedState
                    });


                    assert.equal(calls.search, 1);

                    assert.equal(calls.fetch, 1);

                    assertNoProviderMutations(calls);
                }
            );
        }


        // ==========================================
        // 13. NON-MATCHED PROVIDER SCENARIO
        // ==========================================

        async function verifyNonMatch({

            buildOptions,

            expectedOutcome,

            requiresReview,

            expectedFetches = 0

        }) {

            await withFixture(

                {},

                async fixture => {

                    const before =
                        await manager.readReconciliationFixture(
                            fixture
                        );

                    const options =
                        buildOptions(fixture);

                    const { service, calls } =
                        createService(options);


                    const result =
                        await reconcile(
                            service,
                            fixture
                        );


                    assert.deepEqual(

                        result,

                        {

                            outcome: expectedOutcome,

                            attemptId: fixture.attemptId,

                            requiresReview
                        }
                    );


                    const after =
                        await manager.readReconciliationFixture(
                            fixture
                        );


                    assertUnchangedAttempt(
                        before,
                        after
                    );


                    assert.equal(calls.search, 1);

                    assert.equal(
                        calls.fetch,
                        expectedFetches
                    );

                    assertNoProviderMutations(calls);
                }
            );
        }


        // ==========================================
        // 14. EXECUTE INTEGRATION TESTS
        // ==========================================

        try {

            await manager.assertHistoricalBaseline();

            baselineVerified = true;


            // ======================================
            // RR01: RECOVER CREATING ATTEMPT
            // ======================================

            await t.test(

                "RR01: recovers creating attempt",

                async () => {

                    await verifyMatched();
                }
            );


            // ======================================
            // RR02: RECOVER CREATION_UNKNOWN
            // ======================================

            await t.test(

                "RR02: recovers creation_unknown attempt",

                async () => {

                    await verifyMatched({

                        fixtureOptions: {

                            state: "creation_unknown"
                        }
                    });
                }
            );


            // ======================================
            // RR03: NO PROVIDER MATCH
            // ======================================

            await t.test(

                "RR03: no provider match preserves uncertainty",

                async () => {

                    await verifyNonMatch({

                        buildOptions: () => ({

                            orders: []
                        }),

                        expectedOutcome: "not_found",

                        requiresReview: false
                    });
                }
            );


            // ======================================
            // RR04: MULTIPLE EXACT RECEIPTS
            // ======================================

            await t.test(

                "RR04: rejects multiple matching receipts",

                async () => {

                    await verifyNonMatch({

                        buildOptions: fixture => {

                            const first =
                                manager.buildProviderOrder(
                                    fixture
                                );

                            const second =
                                manager.buildProviderOrder(

                                    fixture,

                                    {
                                        id:
                                            `${fixture.providerOrderId}B`
                                    }
                                );

                            return {

                                orders: [first, second]
                            };
                        },

                        expectedOutcome: "ambiguous",

                        requiresReview: true
                    });
                }
            );


            // ======================================
            // RR05: INCORRECT PROVIDER AMOUNT
            // ======================================

            await t.test(

                "RR05: rejects incorrect provider amount",

                async () => {

                    await verifyNonMatch({

                        buildOptions: fixture => ({

                            orders: [

                                manager.buildProviderOrder(

                                    fixture,

                                    {
                                        amount:
                                            fixture.amountPaise + 1
                                    }
                                )
                            ]
                        }),

                        expectedOutcome: "conflict",

                        requiresReview: true
                    });
                }
            );


            // ======================================
            // RR06: INCORRECT PROVIDER CURRENCY
            // ======================================

            await t.test(

                "RR06: rejects incorrect provider currency",

                async () => {

                    await verifyNonMatch({

                        buildOptions: fixture => ({

                            orders: [

                                manager.buildProviderOrder(

                                    fixture,

                                    { currency: "USD" }
                                )
                            ]
                        }),

                        expectedOutcome: "conflict",

                        requiresReview: true
                    });
                }
            );


            // ======================================
            // RR07: PROVIDER IDENTITY MISMATCH
            // ======================================

            await t.test(

                "RR07: rejects fetched provider identity mismatch",

                async () => {

                    await verifyNonMatch({

                        buildOptions: fixture => ({

                            orders: [

                                manager.buildProviderOrder(
                                    fixture
                                )
                            ],

                            fetchedOrder:
                                manager.buildProviderOrder(

                                    fixture,

                                    {
                                        id:
                                            `${fixture.providerOrderId}B`
                                    }
                                )
                        }),

                        expectedOutcome: "conflict",

                        requiresReview: true,

                        expectedFetches: 1
                    });
                }
            );


            // ======================================
            // RR08: EXPIRED RESERVATION
            // ======================================

            await t.test(

                "RR08: expired reservation requires review",

                async () => {

                    await verifyMatched({

                        fixtureOptions: {

                            expired: true
                        },

                        expectedState: "review_required"
                    });
                }
            );


            // ======================================
            // RR09: ATTEMPTED PROVIDER ORDER
            // ======================================

            await t.test(

                "RR09: attempted provider order requires review",

                async () => {

                    await verifyMatched({

                        providerStatus: "attempted",

                        expectedState: "review_required"
                    });
                }
            );


            // ======================================
            // RR10: PAID PROVIDER ORDER
            // ======================================

            await t.test(

                "RR10: paid provider order requires review",

                async () => {

                    await verifyMatched({

                        providerStatus: "paid",

                        expectedState: "review_required"
                    });
                }
            );


            // ======================================
            // RR11: IDEMPOTENT RECONCILIATION
            // ======================================

            await t.test(

                "RR11: repeated reconciliation is idempotent",

                async () => {

                    await withFixture(

                        {},

                        async fixture => {

                            const before =
                                await manager.readReconciliationFixture(
                                    fixture
                                );

                            const provider =
                                manager.buildProviderOrder(
                                    fixture
                                );

                            const { service, calls } =
                                createService({

                                    orders: [provider]
                                });


                            const first =
                                await reconcile(
                                    service,
                                    fixture
                                );


                            const linked =
                                await manager.readReconciliationFixture(
                                    fixture
                                );


                            assertLinkedAttempt({

                                fixture,

                                before,

                                after: linked,

                                result: first,

                                expectedState:
                                    "awaiting_payment"
                            });


                            // Repeat the reconciliation
                            // ten additional times.

                            for (let i = 0; i < 10; i++) {

                                const repeated =
                                    await reconcile(
                                        service,
                                        fixture
                                    );

                                assert.deepEqual(

                                    repeated,

                                    {

                                        outcome:
                                            "already_processed",

                                        attemptId:
                                            fixture.attemptId,

                                        state:
                                            "awaiting_payment",

                                        requiresReview: false
                                    }
                                );
                            }


                            const after =
                                await manager.readReconciliationFixture(
                                    fixture
                                );


                            assert.deepEqual(

                                after,

                                linked,

                                "Repeated reconciliation modified data."
                            );


                            assert.equal(calls.search, 1);

                            assert.equal(calls.fetch, 1);

                            assertNoProviderMutations(calls);
                        }
                    );
                }
            );


            // ======================================
            // RR12: PROVIDER TIMEOUT
            // ======================================

            await t.test(

                "RR12: provider timeout preserves database state",

                async () => {

                    await withFixture(

                        {},

                        async fixture => {

                            const before =
                                await manager.readReconciliationFixture(
                                    fixture
                                );

                            const { service, calls } =
                                createService({

                                    timeout: true
                                });


                            await assert.rejects(

                                () => reconcile(
                                    service,
                                    fixture
                                ),

                                {

                                    code:
                                        "PROVIDER_RECONCILIATION_UNAVAILABLE"
                                }
                            );


                            const after =
                                await manager.readReconciliationFixture(
                                    fixture
                                );


                            assertUnchangedAttempt(
                                before,
                                after
                            );


                            assert.equal(calls.search, 1);

                            assert.equal(calls.fetch, 0);

                            assertNoProviderMutations(calls);
                        }
                    );
                }
            );


            // ======================================
            // RR13: UNAUTHORIZED CUSTOMER
            // ======================================

            await t.test(

                "RR13: rejects unauthorized customer",

                async () => {

                    await withFixture(

                        {},

                        async fixture => {

                            const before =
                                await manager.readReconciliationFixture(
                                    fixture
                                );

                            const provider =
                                manager.buildProviderOrder(
                                    fixture
                                );

                            const { service, calls } =
                                createService({

                                    orders: [provider]
                                });


                            // Existing synthetic customer 2
                            // does not own this fixture.

                            await assert.rejects(

                                () =>
                                    service.reconcileAttempt(

                                        2,

                                        fixture.orderId,

                                        fixture.attemptId
                                    ),

                                {

                                    code: "ORDER_NOT_FOUND"
                                }
                            );


                            const after =
                                await manager.readReconciliationFixture(
                                    fixture
                                );


                            assertUnchangedAttempt(
                                before,
                                after
                            );


                            assert.equal(calls.search, 0);

                            assert.equal(calls.fetch, 0);

                            assertNoProviderMutations(calls);
                        }
                    );
                }
            );


            // ======================================
            // RR14: FINANCIAL SIDE EFFECT PROTECTION
            // ======================================

            await t.test(

                "RR14: reconciliation never captures or deducts inventory",

                async () => {

                    for (const status of [

                        "created",

                        "attempted",

                        "paid"

                    ]) {

                        await verifyMatched({

                            providerStatus: status,

                            expectedState:

                                status === "created"

                                    ? "awaiting_payment"

                                    : "review_required"
                        });
                    }
                }
            );


            // ======================================
            // RR15: HISTORICAL DATABASE INTEGRITY
            // ======================================

            await t.test(

                "RR15: preserves all 18 historical table fingerprints",

                async () => {

                    assert.equal(

                        activeFixtures.size,

                        0
                    );

                    assert.equal(

                        cleanupFailed,

                        false
                    );

                    assert.equal(

                        await manager.assertHistoricalIntegrity(),

                        true
                    );
                }
            );

        } finally {

            // ======================================
            // 15. FINAL CLEANUP AND VERIFICATION
            // ======================================

            const errors = [];


            // Do not automatically retry a failed
            // cleanup after an uncertain COMMIT.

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

                    "Final reconciliation integrity verification failed."
                );
            }
        }
    }
);
