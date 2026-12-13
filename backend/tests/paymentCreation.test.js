"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
    PaymentError,
    isValidReceipt
} = require("../utils/paymentValidation");

const {
    validateAttemptId,
    generateReceipt,
    assertAttemptMatchesOrder
} = require("../utils/paymentAttempts");

const {
    createRazorpayOrderAdapter,
    buildProviderOrderRequest,
    ProviderCreationError,
    validateTimeout
} = require("../utils/razorpayOrderAdapter");

const {
    createPaymentCreationService,
    serializeCheckout
} = require("../utils/paymentCreation");


// ==================================================
// 1. SYNTHETIC FIXTURES
// ==================================================

const pool = {

    connect() {

        throw new Error(
            "Real database access prohibited."
        );
    }
};

const baseAttempt = Object.freeze({

    id: "1",

    order_id: 42,

    amount_paise: "49900",

    currency: "INR",

    receipt: "tpp_payment_test_001",

    state: "creating",

    razorpay_order_id: null
});

const providerId = "order_IntegrationTest001";

function providerResponse(request) {

    return {

        entity: "order",

        id: providerId,

        amount: request.amount,

        currency: request.currency,

        receipt: request.receipt,

        status: "created",

        partial_payment: false
    };
}

function linkedAttempt(changes = {}) {

    return {

        ...baseAttempt,

        state: "awaiting_payment",

        razorpay_order_id: providerId,

        ...changes
    };
}

function rejectsCode(operation, code) {

    return assert.rejects(
        operation,
        error => error.code === code
    );
}


// ==================================================
// 2. PAYMENT ATTEMPT HELPERS
// ==================================================

for (const value of [
    "1",
    "42",
    "9223372036854775807"
]) {

    test(`Valid attempt ID: ${value}`, () => {

        assert.equal(
            validateAttemptId(value),
            value
        );
    });
}

[
    undefined, null, true, false,
    {}, [], 1, 0, -1,
    "", "0", "-1", "01",
    "1.5", "1e3", "0x10",
    " 1", "1 ", "1\n", "1\r",
    "9223372036854775808"

].forEach((value, index) => {

    test(`Invalid attempt ID ${index}`, () => {

        assert.throws(
            () => validateAttemptId(value),
            { code: "INVALID_ATTEMPT_ID" }
        );
    });
});

test("10000 generated receipts are valid and distinct", () => {

    const receipts = new Set();

    for (let i = 0; i < 10000; i++) {

        const receipt = generateReceipt();

        assert.equal(receipt.length, 36);

        assert.equal(
            isValidReceipt(receipt),
            true
        );

        assert.equal(
            receipts.has(receipt),
            false
        );

        receipts.add(receipt);
    }

    assert.equal(receipts.size, 10000);
});

test("Stored attempt matches trusted amount", () => {

    assert.equal(
        assertAttemptMatchesOrder(
            baseAttempt,
            49900
        ),
        true
    );
});

for (const changes of [
    { amount_paise: "1" },
    { currency: "USD" },
    { receipt: "invalid receipt" }
]) {

    test(
        `Stored attempt mismatch: ${Object.keys(changes)[0]}`,
        () => {

            assert.throws(
                () => assertAttemptMatchesOrder(
                    {
                        ...baseAttempt,
                        ...changes
                    },
                    49900
                ),
                { code: "STORED_ATTEMPT_MISMATCH" }
            );
        }
    );
}


// ==================================================
// 3. PROVIDER REQUEST CONSTRUCTION
// ==================================================

test("Exact trusted provider request", () => {

    const request =
        buildProviderOrderRequest(baseAttempt);

    assert.deepEqual(request, {

        amount: 49900,

        currency: "INR",

        receipt: baseAttempt.receipt,

        partial_payment: false
    });

    assert.equal(
        Object.isFrozen(request),
        true
    );
});

[
    null,
    [],
    {},
    { ...baseAttempt, id: "0" },
    { ...baseAttempt, amount_paise: "0" },
    { ...baseAttempt, amount_paise: "1.5" },
    { ...baseAttempt, amount_paise: "10000000000" },
    { ...baseAttempt, currency: "USD" },
    { ...baseAttempt, receipt: "" },
    { ...baseAttempt, state: "creation_unknown" },
    { ...baseAttempt, state: "awaiting_payment" },
    { ...baseAttempt, state: "completed" },
    { ...baseAttempt, state: "closed" },
    {
        ...baseAttempt,
        razorpay_order_id: providerId
    }

].forEach((value, index) => {

    test(`Invalid provider request ${index}`, async () => {

        let calls = 0;

        const adapter =
            createRazorpayOrderAdapter({

                orders: {

                    async create() {

                        calls++;
                    }
                }
            });

        await assert.rejects(
            () => adapter.createOrder(value)
        );

        assert.equal(calls, 0);
    });
});

for (const value of [100, 15000, 60000]) {

    test(`Valid timeout ${value}`, () => {

        assert.equal(
            validateTimeout(value),
            value
        );
    });
}

[
    undefined, null, true, "100",
    0, -1, 99, 60001,
    100.5, NaN, Infinity

].forEach((value, index) => {

    test(`Invalid timeout ${index}`, () => {

        assert.throws(
            () => validateTimeout(value),
            { code: "INVALID_PROVIDER_TIMEOUT" }
        );
    });
});


// ==================================================
// 4. RAZORPAY ADAPTER
// ==================================================

test("Valid provider response", async () => {

    let calls = 0;

    const adapter =
        createRazorpayOrderAdapter({

            orders: {

                async create(request) {

                    calls++;

                    return providerResponse(request);
                }
            }
        });

    const result =
        await adapter.createOrder(baseAttempt);

    assert.equal(result.id, providerId);

    assert.equal(result.amount, 49900);

    assert.equal(result.currency, "INR");

    assert.equal(calls, 1);

    assert.equal(Object.isFrozen(result), true);
});

const invalidResponses = [

    { id: "invalid" },

    { entity: "payment" },

    { amount: 1 },

    { amount: "49900" },

    { currency: "USD" },

    { receipt: "incorrect_receipt" },

    { status: "unknown" },

    { partial_payment: true },

    { partial_payment: "false" }
];

invalidResponses.forEach((changes, index) => {

    test(`Invalid provider response ${index}`, async () => {

        let calls = 0;

        const adapter =
            createRazorpayOrderAdapter({

                orders: {

                    async create(request) {

                        calls++;

                        return {

                            ...providerResponse(request),

                            ...changes
                        };
                    }
                }
            });

        await assert.rejects(

            () => adapter.createOrder(baseAttempt),

            error =>

                error instanceof ProviderCreationError &&

                error.outcomeUncertain === true
        );

        assert.equal(calls, 1);
    });
});

test("Provider error sanitized without retry", async () => {

    let calls = 0;

    const adapter =
        createRazorpayOrderAdapter({

            orders: {

                async create() {

                    calls++;

                    throw new Error(
                        "PRIVATE_PROVIDER_ERROR"
                    );
                }
            }
        });

    await assert.rejects(

        () => adapter.createOrder(baseAttempt),

        error => {

            assert.equal(
                error.code,
                "PROVIDER_CREATION_UNCERTAIN"
            );

            assert.equal(
                error.message.includes(
                    "PRIVATE_PROVIDER_ERROR"
                ),
                false
            );

            return true;
        }
    );

    assert.equal(calls, 1);
});

test("Provider timeout does not trigger retry", async () => {

    let calls = 0;

    const adapter =
        createRazorpayOrderAdapter(

            {

                orders: {

                    create() {

                        calls++;

                        return new Promise(() => {});
                    }
                }
            },

            { timeoutMs: 100 }
        );

    await rejectsCode(

        () => adapter.createOrder(baseAttempt),

        "PROVIDER_CREATION_UNCERTAIN"
    );

    assert.equal(calls, 1);
});

test("Late provider response cannot reverse timeout", async () => {

    let calls = 0;

    let finish;

    const adapter =
        createRazorpayOrderAdapter(

            {

                orders: {

                    create(request) {

                        calls++;

                        return new Promise(resolve => {

                            finish = () => resolve(
                                providerResponse(request)
                            );
                        });
                    }
                }
            },

            { timeoutMs: 100 }
        );

    await rejectsCode(

        () => adapter.createOrder(baseAttempt),

        "PROVIDER_CREATION_UNCERTAIN"
    );

    finish();

    await new Promise(resolve => setImmediate(resolve));

    assert.equal(calls, 1);
});

for (const status of ["attempted", "paid"]) {

    test(`Provider status preserved: ${status}`, async () => {

        const adapter =
            createRazorpayOrderAdapter({

                orders: {

                    async create(request) {

                        return {

                            ...providerResponse(request),

                            status
                        };
                    }
                }
            });

        const result =
            await adapter.createOrder(baseAttempt);

        assert.equal(result.status, status);
    });
}

test("Private provider fields excluded", async () => {

    const adapter =
        createRazorpayOrderAdapter({

            orders: {

                async create(request) {

                    return {

                        ...providerResponse(request),

                        private_data: "synthetic_private_data"
                    };
                }
            }
        });

    const result =
        await adapter.createOrder(baseAttempt);

    assert.equal(
        Object.hasOwn(result, "private_data"),
        false
    );
});


// ==================================================
// 5. MOCK DATABASE AND PROVIDER
// ==================================================

function fixture(options = {}) {

    let stored = options.initial

        ? { ...options.initial }

        : null;

    const calls = {

        prepare: 0,

        provider: 0,

        link: 0,

        unknown: 0
    };

    const attempts = {

        async preparePaymentAttempt(
            db,
            customerId,
            orderId
        ) {

            calls.prepare++;

            assert.equal(db, pool);

            assert.equal(customerId, 7);

            assert.equal(orderId, 42);

            if (options.prepareError) {

                throw options.prepareError;
            }

            if (stored) {

                if (stored.state === "awaiting_payment") {

                    return {

                        action: "reuse",

                        attempt: { ...stored }
                    };
                }

                throw new PaymentError(

                    "PAYMENT_ATTEMPT_UNRESOLVED",

                    "Payment requires resolution.",

                    409
                );
            }

            // Mock atomic preparation.
            // This is NOT a PostgreSQL locking test.

            stored = { ...baseAttempt };

            return {

                action: "create",

                attempt: { ...stored }
            };
        },

        async linkProviderOrder(
            db,
            customerId,
            orderId,
            attemptId,
            provider
        ) {

            calls.link++;

            assert.equal(db, pool);

            assert.equal(customerId, 7);

            assert.equal(orderId, 42);

            assert.equal(attemptId, "1");

            if (options.failLink) {

                throw new Error(
                    "PRIVATE_DATABASE_ERROR"
                );
            }

            stored = {

                ...stored,

                razorpay_order_id: provider.id,

                state:

                    options.review ||

                    provider.status !== "created"

                        ? "review_required"

                        : "awaiting_payment"
            };

            // Simulate a committed update followed
            // by a lost database acknowledgement.

            if (options.ambiguousLinkCommit) {

                throw new Error(
                    "PRIVATE_COMMIT_ERROR"
                );
            }

            return { ...stored };
        },

        async markCreationUnknown(
            db,
            customerId,
            orderId,
            attemptId
        ) {

            calls.unknown++;

            assert.equal(db, pool);

            assert.equal(customerId, 7);

            assert.equal(orderId, 42);

            assert.equal(attemptId, "1");

            if (options.failUnknown) {

                throw new Error(
                    "PRIVATE_RECOVERY_ERROR"
                );
            }

            if (stored.state === "creating") {

                stored.state = "creation_unknown";
            }

            return { ...stored };
        }
    };

    const providerClient = {

        orders: {

            async create(request) {

                calls.provider++;

                if (options.delay) {

                    await new Promise(

                        resolve => setTimeout(

                            resolve,

                            options.delay
                        )
                    );
                }

                if (options.failProvider) {

                    throw new Error(
                        "PRIVATE_PROVIDER_ERROR"
                    );
                }

                if (options.timeout) {

                    return new Promise(() => {});
                }

                return {

                    ...providerResponse(request),

                    ...options.providerChanges
                };
            }
        }
    };

    function newService() {

        return createPaymentCreationService({

            pool,

            attempts,

            providerClient,

            adapterOptions: {

                timeoutMs: options.timeout

                    ? 100

                    : 15000
            }
        });
    }

    return {

        service: newService(),

        newService,

        calls,

        state: () => stored?.state
    };
}


// ==================================================
// 6. PAYMENT ORCHESTRATION
// ==================================================

test("Successful payment creation", async () => {

    const f = fixture();

    const result =
        await f.service.createPayment(7, 42);

    assert.deepEqual(result, {

        order_id: 42,

        razorpay_order_id: providerId,

        amount: 49900,

        currency: "INR",

        reused: false
    });

    assert.equal(f.calls.provider, 1);

    assert.equal(f.calls.link, 1);

    assert.equal(f.state(), "awaiting_payment");
});

test("Repeated payment reuses provider order", async () => {

    const f = fixture();

    const first =
        await f.service.createPayment(7, 42);

    const second =
        await f.service.createPayment(7, 42);

    assert.equal(second.reused, true);

    assert.equal(
        first.razorpay_order_id,
        second.razorpay_order_id
    );

    assert.equal(f.calls.provider, 1);
});

for (const [code, status] of [

    ["ORDER_NOT_FOUND", 404],

    ["ORDER_NOT_PAYABLE", 409],

    ["RESERVATION_EXPIRED", 409],

    ["PAYMENT_HISTORY_EXISTS", 409],

    ["LEGACY_PAYMENT_EXISTS", 409]

]) {

    test(`Preparation rejection: ${code}`, async () => {

        const f = fixture({

            prepareError: new PaymentError(

                code,

                "Payment rejected.",

                status
            )
        });

        await rejectsCode(

            () => f.service.createPayment(7, 42),

            code
        );

        assert.equal(f.calls.provider, 0);

        assert.equal(f.calls.link, 0);
    });
}

for (const [customerId, orderId] of [

    [0, 42],

    [-1, 42],

    [7, 0],

    [7, -1],

    [7, 2147483648],

    [null, 42],

    [7, null]

]) {

    test(
        `Invalid identity ${customerId}/${orderId}`,
        async () => {

            const f = fixture();

            await assert.rejects(

                () => f.service.createPayment(

                    customerId,

                    orderId
                )
            );

            assert.equal(f.calls.prepare, 0);

            assert.equal(f.calls.provider, 0);
        }
    );
}


// ==================================================
// 7. CONCURRENT MOCK REQUESTS
// ==================================================

for (const count of [2, 10, 20, 50, 100]) {

    test(`${count} concurrent mock requests`, async () => {

        const f = fixture({ delay: 50 });

        const results = await Promise.allSettled(

            Array.from(

                { length: count },

                () => f.newService()
                    .createPayment(7, 42)
            )
        );

        const successful = results.filter(

            result => result.status === "fulfilled"
        );

        const rejected = results.filter(

            result => result.status === "rejected"
        );

        assert.equal(successful.length, 1);

        assert.equal(rejected.length, count - 1);

        for (const result of rejected) {

            assert.equal(

                result.reason.code,

                "PAYMENT_ATTEMPT_UNRESOLVED"
            );
        }

        assert.equal(f.calls.provider, 1);

        assert.equal(f.calls.link, 1);

        assert.equal(f.state(), "awaiting_payment");
    });
}


// ==================================================
// 8. UNCERTAIN CREATION AND RECOVERY
// ==================================================

for (const [name, options] of [

    ["Provider rejection", { failProvider: true }],

    ["Provider timeout", { timeout: true }],

    ["Database link failure", { failLink: true }],

    [
        "Invalid provider amount",
        { providerChanges: { amount: 1 } }
    ]

]) {

    test(`${name} blocks unsafe retry`, async () => {

        const f = fixture(options);

        await rejectsCode(

            () => f.service.createPayment(7, 42),

            "PAYMENT_CREATION_UNCERTAIN"
        );

        assert.equal(f.state(), "creation_unknown");

        assert.equal(f.calls.unknown, 1);

        await rejectsCode(

            () => f.service.createPayment(7, 42),

            "PAYMENT_ATTEMPT_UNRESOLVED"
        );

        assert.equal(f.calls.provider, 1);
    });
}

test("Failed uncertainty update leaves creation blocked", async () => {

    const f = fixture({

        failProvider: true,

        failUnknown: true
    });

    await rejectsCode(

        () => f.service.createPayment(7, 42),

        "PAYMENT_CREATION_UNCERTAIN"
    );

    assert.equal(f.state(), "creating");

    await rejectsCode(

        () => f.service.createPayment(7, 42),

        "PAYMENT_ATTEMPT_UNRESOLVED"
    );

    assert.equal(f.calls.provider, 1);
});

test("Ambiguous link commit does not downgrade linked order", async () => {

    const f = fixture({

        ambiguousLinkCommit: true
    });

    await rejectsCode(

        () => f.service.createPayment(7, 42),

        "PAYMENT_CREATION_UNCERTAIN"
    );

    assert.equal(f.state(), "awaiting_payment");

    const result =
        await f.service.createPayment(7, 42);

    assert.equal(result.reused, true);

    assert.equal(f.calls.provider, 1);
});


// ==================================================
// 9. EXISTING ATTEMPT STATES
// ==================================================

for (const state of [

    "creating",

    "creation_unknown",

    "captured",

    "completed",

    "review_required",

    "closed"

]) {

    test(`Existing ${state} attempt blocks creation`, async () => {

        const f = fixture({

            initial: {

                ...baseAttempt,

                state
            }
        });

        await rejectsCode(

            () => f.service.createPayment(7, 42),

            "PAYMENT_ATTEMPT_UNRESOLVED"
        );

        assert.equal(f.calls.provider, 0);
    });
}

for (const options of [

    { review: true },

    { providerChanges: { status: "paid" } },

    { providerChanges: { status: "attempted" } }

]) {

    test(
        `Review required: ${JSON.stringify(options)}`,
        async () => {

            const f = fixture(options);

            await rejectsCode(

                () => f.service.createPayment(7, 42),

                "PAYMENT_NOT_READY"
            );

            assert.equal(f.state(), "review_required");

            assert.equal(f.calls.provider, 1);

            assert.equal(f.calls.unknown, 0);
        }
    );
}


// ==================================================
// 10. CHECKOUT RESPONSE SAFETY
// ==================================================

test("Checkout response allowlist", () => {

    const result = serializeCheckout(

        linkedAttempt({

            private_data: "synthetic_private_data",

            last_error_code: "INTERNAL_ERROR"
        }),

        42,

        false
    );

    assert.deepEqual(

        Object.keys(result).sort(),

        [

            "order_id",

            "razorpay_order_id",

            "amount",

            "currency",

            "reused"

        ].sort()
    );

    assert.equal(Object.isFrozen(result), true);
});

for (const changes of [

    { state: "creating" },

    { state: "review_required" },

    { state: "completed" },

    { currency: "USD" },

    { razorpay_order_id: null },

    { razorpay_order_id: "invalid" }

]) {

    test(
        `Unsafe checkout response: ${JSON.stringify(changes)}`,
        () => {

            assert.throws(

                () => serializeCheckout(

                    linkedAttempt(changes),

                    42,

                    false
                ),

                { code: "PAYMENT_NOT_READY" }
            );
        }
    );
}

test("Attempt cannot be returned for another order", () => {

    assert.throws(

        () => serializeCheckout(

            linkedAttempt({ order_id: 43 }),

            42,

            false
        ),

        { code: "PAYMENT_ATTEMPT_ORDER_MISMATCH" }
    );
});

test("Invalid stored amount cannot reach checkout", () => {

    assert.throws(

        () => serializeCheckout(

            linkedAttempt({ amount_paise: "0" }),

            42,

            false
        ),

        { code: "INVALID_STORED_AMOUNT" }
    );
});
