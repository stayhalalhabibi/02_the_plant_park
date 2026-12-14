
"use strict";

const test = require("node:test");

const assert = require("node:assert/strict");

const {
    createRazorpayReconciliationAdapter,
    SEARCH_PAGE_SIZE,
    MAX_SEARCH_PAGES
} = require("../utils/razorpayReconciliationAdapter");


// ==================================================
// 1. SYNTHETIC FIXTURES
// ==================================================

const RECEIPT = "tpp_reconciliation_test_001";

const ORDER_ID = "order_TestOrder00001";

const AMOUNT = 54800;


function makeAttempt(overrides = {}) {

    return {

        id: "142",

        state: "creating",

        razorpay_order_id: null,

        receipt: RECEIPT,

        amount_paise: AMOUNT,

        currency: "INR",

        ...overrides
    };
}


function makeOrder(overrides = {}) {

    return {

        entity: "order",

        id: ORDER_ID,

        amount: AMOUNT,

        currency: "INR",

        receipt: RECEIPT,

        status: "created",

        partial_payment: false,

        ...overrides
    };
}


function collection(items) {

    return {

        entity: "collection",

        count: items.length,

        items
    };
}


// ==================================================
// 2. MOCK PROVIDER
// ==================================================

function makeProvider({

    all = async () => collection([
        makeOrder()
    ]),

    fetch = async () => makeOrder()

} = {}) {

    const calls = {

        all: [],

        fetch: [],

        create: 0,

        capture: 0,

        refund: 0
    };

    const client = {

        orders: {

            async all(params) {

                calls.all.push({
                    ...params
                });

                return all(params);
            },

            async fetch(orderId) {

                calls.fetch.push(orderId);

                return fetch(orderId);
            },

            async create() {

                calls.create++;

                throw new Error(
                    "Unexpected provider creation"
                );
            }
        },

        payments: {

            async capture() {

                calls.capture++;

                throw new Error(
                    "Unexpected payment capture"
                );
            },

            async refund() {

                calls.refund++;

                throw new Error(
                    "Unexpected payment refund"
                );
            }
        }
    };

    return {

        client,

        calls,

        adapter:
            createRazorpayReconciliationAdapter(
                client,
                {
                    timeoutMs: 100
                }
            )
    };
}


// ==================================================
// 3. VALID ORDER DISCOVERY
// ==================================================

test("RA01: discovers and verifies exact receipt", async () => {

    const { adapter, calls } = makeProvider();

    const result = await adapter.discoverOrder(
        makeAttempt()
    );

    assert.equal(result.outcome, "matched");

    assert.equal(result.attemptId, "142");

    assert.equal(result.order.id, ORDER_ID);

    assert.equal(result.order.amount, AMOUNT);

    assert.equal(result.order.currency, "INR");

    assert.equal(result.order.receipt, RECEIPT);

    assert.deepEqual(calls.all, [
        {
            receipt: RECEIPT,
            count: SEARCH_PAGE_SIZE,
            skip: 0
        }
    ]);

    assert.deepEqual(calls.fetch, [
        ORDER_ID
    ]);

    assert.equal(calls.create, 0);
});


// ==================================================
// 4. EMPTY PROVIDER SEARCH
// ==================================================

test("RA02: empty search preserves uncertainty", async () => {

    const { adapter, calls } = makeProvider({

        all: async () => collection([])
    });

    const result = await adapter.discoverOrder(
        makeAttempt()
    );

    assert.equal(result.outcome, "not_found");

    assert.equal(calls.fetch.length, 0);

    assert.equal(calls.create, 0);

    assert.equal(
        Object.hasOwn(result, "order"),
        false
    );
});


// ==================================================
// 5. UNRELATED RECEIPT
// ==================================================

test("RA03: ignores unrelated receipts", async () => {

    const { adapter, calls } = makeProvider({

        all: async () => collection([

            makeOrder({
                receipt: "unrelated_receipt"
            })
        ])
    });

    const result = await adapter.discoverOrder(
        makeAttempt()
    );

    assert.equal(result.outcome, "not_found");

    assert.equal(calls.fetch.length, 0);
});


// ==================================================
// 6. AMBIGUOUS RECEIPT
// ==================================================

test("RA04: rejects multiple exact matches", async () => {

    const { adapter, calls } = makeProvider({

        all: async () => collection([

            makeOrder(),

            makeOrder({
                id: "order_TestOrder00002"
            })
        ])
    });

    const result = await adapter.discoverOrder(
        makeAttempt()
    );

    assert.equal(result.outcome, "ambiguous");

    assert.equal(calls.fetch.length, 0);

    assert.equal(calls.create, 0);
});


// ==================================================
// 7. AMOUNT MISMATCH
// ==================================================

test("RA05: rejects incorrect provider amount", async () => {

    const { adapter, calls } = makeProvider({

        all: async () => collection([

            makeOrder({
                amount: AMOUNT + 1
            })
        ])
    });

    const result = await adapter.discoverOrder(
        makeAttempt()
    );

    assert.equal(result.outcome, "conflict");

    assert.equal(calls.fetch.length, 0);
});


// ==================================================
// 8. CURRENCY MISMATCH
// ==================================================

test("RA06: rejects incorrect provider currency", async () => {

    const { adapter } = makeProvider({

        all: async () => collection([

            makeOrder({
                currency: "USD"
            })
        ])
    });

    const result = await adapter.discoverOrder(
        makeAttempt()
    );

    assert.equal(result.outcome, "conflict");
});


// ==================================================
// 9. PARTIAL PAYMENT
// ==================================================

test("RA07: rejects partial payment configuration", async () => {

    const { adapter } = makeProvider({

        all: async () => collection([

            makeOrder({
                partial_payment: true
            })
        ])
    });

    const result = await adapter.discoverOrder(
        makeAttempt()
    );

    assert.equal(result.outcome, "conflict");
});


// ==================================================
// 10. INVALID PROVIDER ID
// ==================================================

test("RA08: rejects malformed provider order ID", async () => {

    const { adapter, calls } = makeProvider({

        all: async () => collection([

            makeOrder({
                id: "invalid"
            })
        ])
    });

    await assert.rejects(

        () => adapter.discoverOrder(
            makeAttempt()
        ),

        {
            code:
                "PROVIDER_RECONCILIATION_UNAVAILABLE"
        }
    );

    assert.equal(calls.fetch.length, 0);
});


// ==================================================
// 11. FETCHED IDENTITY MISMATCH
// ==================================================

test("RA09: rejects fetched order identity mismatch", async () => {

    const { adapter } = makeProvider({

        fetch: async () => makeOrder({

            id: "order_TestOrder00002"
        })
    });

    const result = await adapter.discoverOrder(
        makeAttempt()
    );

    assert.equal(result.outcome, "conflict");
});


// ==================================================
// 12. FETCHED RECEIPT MISMATCH
// ==================================================

test("RA10: rejects fetched receipt mismatch", async () => {

    const { adapter } = makeProvider({

        fetch: async () => makeOrder({

            receipt: "incorrect_receipt"
        })
    });

    const result = await adapter.discoverOrder(
        makeAttempt()
    );

    assert.equal(result.outcome, "conflict");
});


// ==================================================
// 13. INVALID COLLECTION
// ==================================================

test("RA11: rejects malformed provider collections", async () => {

    const responses = [

        null,

        [],

        {
            entity: "order",
            count: 0,
            items: []
        },

        {
            entity: "collection",
            count: 2,
            items: []
        },

        {
            entity: "collection",
            count: -1,
            items: []
        },

        {
            entity: "collection",
            count: 1,
            items: null
        }
    ];

    for (const response of responses) {

        const { adapter } = makeProvider({

            all: async () => response
        });

        await assert.rejects(

            () => adapter.discoverOrder(
                makeAttempt()
            ),

            {
                code:
                    "PROVIDER_RECONCILIATION_UNAVAILABLE"
            }
        );
    }
});


// ==================================================
// 14. PROVIDER TIMEOUT
// ==================================================

test("RA12: handles provider timeout safely", async () => {

    const { adapter, calls } = makeProvider({

        all: () => new Promise(() => {})
    });

    await assert.rejects(

        () => adapter.discoverOrder(
            makeAttempt()
        ),

        {
            code:
                "PROVIDER_RECONCILIATION_UNAVAILABLE"
        }
    );

    assert.equal(calls.all.length, 1);

    assert.equal(calls.fetch.length, 0);

    assert.equal(calls.create, 0);
});


// ==================================================
// 15. SANITIZED PROVIDER ERROR
// ==================================================

test("RA13: sanitizes provider rejection", async () => {

    const privateMessage =
        "SYNTHETIC_PRIVATE_PROVIDER_ERROR";

    const { adapter } = makeProvider({

        all: async () => {

            throw new Error(privateMessage);
        }
    });

    await assert.rejects(

        () => adapter.discoverOrder(
            makeAttempt()
        ),

        error => {

            assert.equal(

                error.code,

                "PROVIDER_RECONCILIATION_UNAVAILABLE"
            );

            assert.equal(

                error.message.includes(
                    privateMessage
                ),

                false
            );

            assert.equal(
                error.cause,
                undefined
            );

            return true;
        }
    );
});


// ==================================================
// 16. PAGINATION FIXTURE
// ==================================================

function makePage(pageNumber) {

    return Array.from(

        {
            length: SEARCH_PAGE_SIZE
        },

        (_, index) => {

            const sequence =
                pageNumber * SEARCH_PAGE_SIZE
                + index;

            return makeOrder({

                id: "order_Page" +
                    String(sequence)
                        .padStart(10, "0"),

                receipt: "other_receipt_" +
                    sequence
            });
        }
    );
}


// ==================================================
// 17. MULTIPLE PAGES
// ==================================================

test("RA14: discovers exact receipt on second page", async () => {

    const { adapter, calls } = makeProvider({

        all: async ({ skip }) => {

            if (skip === 0) {

                return collection(
                    makePage(0)
                );
            }

            return collection([
                makeOrder()
            ]);
        }
    });

    const result = await adapter.discoverOrder(
        makeAttempt()
    );

    assert.equal(result.outcome, "matched");

    assert.equal(calls.all.length, 2);

    assert.equal(
        calls.all[1].skip,
        SEARCH_PAGE_SIZE
    );

    assert.equal(calls.fetch.length, 1);
});


// ==================================================
// 18. REPEATED PROVIDER IDS
// ==================================================

test("RA15: rejects repeated provider IDs", async () => {

    const page = makePage(0);

    const { adapter, calls } = makeProvider({

        all: async () => collection(page)
    });

    const result = await adapter.discoverOrder(
        makeAttempt()
    );

    assert.equal(
        result.outcome,
        "search_incomplete"
    );

    assert.equal(calls.all.length, 2);

    assert.equal(calls.fetch.length, 0);
});


// ==================================================
// 19. PAGINATION LIMIT
// ==================================================

test("RA16: enforces maximum search pages", async () => {

    const { adapter, calls } = makeProvider({

        all: async ({ skip }) => collection(

            makePage(
                skip / SEARCH_PAGE_SIZE
            )
        )
    });

    const result = await adapter.discoverOrder(
        makeAttempt()
    );

    assert.equal(
        result.outcome,
        "search_incomplete"
    );

    assert.equal(
        calls.all.length,
        MAX_SEARCH_PAGES
    );

    assert.equal(calls.fetch.length, 0);
});


// ==================================================
// 20. INVALID STORED ATTEMPT
// ==================================================

test("RA17: rejects invalid attempts before provider access", async () => {

    const { adapter, calls } = makeProvider();

    const invalidAttempts = [

    null,

    [],

    makeAttempt({
        id: 0
    }),

    makeAttempt({
        id: 142
    }),

    makeAttempt({
        id: "0"
    }),

    makeAttempt({
        id: "0142"
    }),

    makeAttempt({
        id: "9223372036854775808"
    }),

    makeAttempt({
        state: "completed"
    }),

    makeAttempt({
        state: "awaiting_payment"
    }),

    makeAttempt({
        razorpay_order_id: ORDER_ID
    }),

    makeAttempt({
        amount_paise: -1
    }),

    makeAttempt({
        currency: "USD"
    }),

    makeAttempt({
        receipt: ""
    })
];

for (const attempt of invalidAttempts) {

    await assert.rejects(
        () => adapter.discoverOrder(attempt)
    );
}

assert.equal(calls.all.length, 0);

assert.equal(calls.fetch.length, 0);

assert.equal(calls.create, 0);
});

// ==================================================
// 21. READ-ONLY PROVIDER GUARANTEE
// ==================================================

test("RA18: never creates, captures or refunds", async () => {

    const { adapter, calls } = makeProvider();

    for (let index = 0; index < 10; index++) {

        const result =
            await adapter.discoverOrder(
                makeAttempt()
            );

        assert.equal(
            result.outcome,
            "matched"
        );
    }

    assert.equal(calls.all.length, 10);

    assert.equal(calls.fetch.length, 10);

    assert.equal(calls.create, 0);

    assert.equal(calls.capture, 0);

    assert.equal(calls.refund, 0);
});


// ==================================================
// 22. SANITIZED IMMUTABLE RESULT
// ==================================================

test("RA19: returns sanitized immutable observations", async () => {

    const { adapter } = makeProvider({

        fetch: async () => makeOrder({

            notes: {
                private: "synthetic_private_value"
            },

            customer_details: {
                email: "fixture@example.invalid"
            },

            unexpected: "private_data"
        })
    });

    const attempt = makeAttempt();

    const before = structuredClone(attempt);

    const result = await adapter.discoverOrder(
        attempt
    );

    assert.equal(result.outcome, "matched");

    assert.equal(Object.isFrozen(result), true);

    assert.equal(
        Object.isFrozen(result.order),
        true
    );

    assert.deepEqual(attempt, before);

    assert.deepEqual(

        Object.keys(result.order).sort(),

        [
            "entity",
            "id",
            "amount",
            "currency",
            "receipt",
            "status"
        ].sort()
    );

    assert.throws(

        () => {
            result.order.amount = 1;
        },

        TypeError
    );
});


// ==================================================
// 23. PROVIDER STATUS OBSERVATIONS
// ==================================================

test("RA20: preserves recognized provider statuses", async () => {

    for (const status of [

        "created",

        "attempted",

        "paid"

    ]) {

        const { adapter, calls } = makeProvider({

            all: async () => collection([

                makeOrder({
                    status
                })
            ]),

            fetch: async () => makeOrder({
                status
            })
        });

        const result = await adapter.discoverOrder(

            makeAttempt({
                state: "creation_unknown"
            })
        );

        assert.equal(
            result.outcome,
            "matched"
        );

        assert.equal(
            result.order.status,
            status
        );

        assert.equal(calls.create, 0);

        assert.equal(calls.capture, 0);

        assert.equal(calls.refund, 0);
    }
});
