"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");

const {
    OrderError,
    UncertainCommitError,
    isUncertainCommitError,
    runTransaction,
    serializeOrder,
    lockOrder,
    getOrderItems,
    createOrder,
    getOrder
} = require("../utils/orderLifecycle");

// ======================================================
// 1. MOCK DATABASE
// ======================================================

function createMockDatabase(handler = async () => ({
    rows: [],
    rowCount: 0
})) {

    const queries = [];
    const releases = [];

    const client = {

        async query(sql, params = []) {

            const normalized = sql
                .replace(/\s+/g, " ")
                .trim();

            queries.push({
                sql: normalized,
                params
            });

            const result = await handler(normalized, params);

            if (
                normalized === "COMMIT" &&
                result &&
                result.command === undefined
            ) {
                return {
                    ...result,
                    command: "COMMIT"
                };
            }

            return result;
        },

        release(discard) {
            releases.push(discard);
        }
    };

    return {
        client,
        queries,
        releases,

        pool: {
            async connect() {
                return client;
            }
        }
    };
}

function storedOrder(overrides = {}) {

    return {
        id: 1,
        user_id: 10,
        total_amount: "548.00",
        subtotal_amount: "499.00",
        bundle_discount: "0.00",
        percentage_discount: "0.00",
        shipping_fee: "49.00",
        status: "pending",
        payment_status: "pending",
        inventory_deducted: false,
        shipping_address: "Synthetic address",
        reservation_status: "active",
        reserved_at: new Date(),
        reservation_expires_at: new Date(
            Date.now() + 900000
        ),
        reservation_released_at: null,
        created_at: new Date(),

        idempotency_key: "synthetic_checkout_key",
        checkout_fingerprint: "a".repeat(64),
        razorpay_order_id: "order_test",
        razorpay_payment_id: "pay_test",
        razorpay_signature: "private_signature",

        ...overrides
    };
}

// ======================================================
// 2. CUSTOM ERROR TESTS
// ======================================================

test("O01: creates structured order error", () => {

    const error = new OrderError(
        "TEST_ERROR",
        "Synthetic error",
        409
    );

    assert.equal(error.name, "OrderError");
    assert.equal(error.code, "TEST_ERROR");
    assert.equal(error.message, "Synthetic error");
    assert.equal(error.status, 409);
    assert.ok(error instanceof Error);
});

test("O02: defaults to internal error status", () => {

    const error = new OrderError(
        "TEST_ERROR",
        "Synthetic error"
    );

    assert.equal(error.status, 500);
});

// ======================================================
// 3. TRANSACTION TESTS
// ======================================================

test("O03: commits successful transaction", async () => {

    const db = createMockDatabase();

    const result = await runTransaction(
        db.pool,
        async client => {

            assert.equal(client, db.client);

            return { success: true };
        }
    );

    assert.deepEqual(result, { success: true });

    assert.deepEqual(
        db.queries.map(q => q.sql),
        [
            "BEGIN ISOLATION LEVEL READ COMMITTED",
            "SET LOCAL lock_timeout = '5s'",
            "SET LOCAL statement_timeout = '15s'",
            "COMMIT"
        ]
    );

    assert.deepEqual(db.releases, [false]);
});

test("O04: rolls back failed operation", async () => {

    const db = createMockDatabase();

    await assert.rejects(
        runTransaction(db.pool, async () => {
            throw new Error("Synthetic failure");
        }),
        /Synthetic failure/
    );

    assert.equal(
        db.queries.at(-1).sql,
        "ROLLBACK"
    );

    assert.equal(
        db.queries.some(q => q.sql === "COMMIT"),
        false
    );

    assert.deepEqual(db.releases, [false]);
});

test("O05: discards connection after rollback failure", async () => {

    const db = createMockDatabase(async sql => {

        if (sql === "ROLLBACK") {
            throw new Error("Rollback failed");
        }

        return { rows: [] };
    });

    await assert.rejects(
        runTransaction(db.pool, async () => {
            throw new Error("Operation failed");
        }),
        /Operation failed/
    );

    assert.deepEqual(db.releases, [true]);
});

test("O06: rejects invalid pool", async () => {

    await assert.rejects(
        runTransaction(null, async () => {}),
        { code: "INVALID_TRANSACTION" }
    );
});

test("O07: rejects invalid operation", async () => {

    const db = createMockDatabase();

    await assert.rejects(
        runTransaction(db.pool, null),
        { code: "INVALID_TRANSACTION" }
    );

    assert.equal(db.queries.length, 0);
});

test("O08: propagates connection failure", async () => {

    const pool = {
        async connect() {
            throw new Error("Connection failed");
        }
    };

    await assert.rejects(
        runTransaction(pool, async () => {}),
        /Connection failed/
    );
});

test("O09: handles BEGIN failure", async () => {

    const beginFailure = new Error("BEGIN failed");

    let operationExecuted = false;

    const db = createMockDatabase(async sql => {

        if (sql.startsWith("BEGIN")) {
            throw beginFailure;
        }

        return { rows: [] };
    });

    await assert.rejects(
        runTransaction(db.pool, async () => {
            operationExecuted = true;
        }),
        error => {
            assert.equal(error, beginFailure);
            return true;
        }
    );

    assert.equal(operationExecuted, false);

    assert.deepEqual(
        db.queries.map(q => q.sql),
        [
            "BEGIN ISOLATION LEVEL READ COMMITTED"
        ]
    );

    // Failed BEGIN must discard the connection.

    assert.deepEqual(db.releases, [true]);
});

test("O10: rolls back after timeout setup failure", async () => {

    const db = createMockDatabase(async sql => {

        if (sql.includes("lock_timeout")) {
            throw new Error("Timeout setup failed");
        }

        return { rows: [] };
    });

    await assert.rejects(
        runTransaction(db.pool, async () => {}),
        /Timeout setup failed/
    );

    assert.equal(
        db.queries.at(-1).sql,
        "ROLLBACK"
    );
});

test("O11: uncertain COMMIT discards connection and requires recovery", async () => {

    const commitFailure = new Error("Commit failed");

    const db = createMockDatabase(async sql => {

        if (sql === "COMMIT") {
            throw commitFailure;
        }

        return {
            rows: [],
            rowCount: 0
        };
    });

    await assert.rejects(

        runTransaction(db.pool, async () => {

            return { success: true };
        }),

        error => {

            assert.ok(
                error instanceof UncertainCommitError
            );

            assert.equal(
                isUncertainCommitError(error),
                true
            );

            assert.equal(
                error.code,
                "DATABASE_COMMIT_UNCERTAIN"
            );

            assert.equal(error.status, 503);

            assert.equal(
                error.commitOutcome,
                "unknown"
            );

            assert.equal(
                error.recoveryRequired,
                true
            );

            assert.equal(
                error.safeToRetryAutomatically,
                false
            );

            assert.equal(
                error.cause,
                commitFailure
            );

            return true;
        }
    );

    assert.deepEqual(
        db.queries.map(q => q.sql),
        [
            "BEGIN ISOLATION LEVEL READ COMMITTED",
            "SET LOCAL lock_timeout = '5s'",
            "SET LOCAL statement_timeout = '15s'",
            "COMMIT"
        ]
    );

    // Never issue ROLLBACK after an uncertain COMMIT.

    assert.equal(
        db.queries.some(q => q.sql === "ROLLBACK"),
        false
    );

    // Destroy the uncertain connection exactly once.

    assert.deepEqual(db.releases, [true]);
});

// ======================================================
// 4. RESPONSE SANITIZATION
// ======================================================

test("O12: preserves customer-safe order fields", () => {

    const result = serializeOrder(storedOrder());

    assert.equal(result.id, 1);
    assert.equal(result.total_amount, "548.00");
    assert.equal(result.subtotal_amount, "499.00");
    assert.equal(result.shipping_fee, "49.00");
    assert.equal(result.status, "pending");
    assert.equal(result.payment_status, "pending");
    assert.equal(result.reservation_status, "active");
    assert.equal(result.inventory_deducted, false);
});

test("O13: excludes internal payment fields", () => {

    const result = serializeOrder(storedOrder());

    const privateFields = [
        "user_id",
        "idempotency_key",
        "checkout_fingerprint",
        "razorpay_order_id",
        "razorpay_payment_id",
        "razorpay_signature"
    ];

    for (const field of privateFields) {

        assert.equal(
            Object.hasOwn(result, field),
            false,
            `Unexpected private field: ${field}`
        );
    }
});

test("O14: rejects null order", () => {

    assert.throws(
        () => serializeOrder(null),
        { code: "INVALID_ORDER" }
    );
});

test("O15: rejects invalid stored order ID", () => {

    assert.throws(
        () => serializeOrder(
            storedOrder({ id: -1 })
        ),
        { code: "INVALID_ORDER" }
    );
});

test("O16: preserves released reservation state", () => {

    const result = serializeOrder(
        storedOrder({
            status: "cancelled",
            reservation_status: "released"
        })
    );

    assert.equal(result.status, "cancelled");

    assert.equal(
        result.reservation_status,
        "released"
    );
});

test("O17: preserves consumed reservation state", () => {

    const result = serializeOrder(
        storedOrder({
            status: "confirmed",
            payment_status: "paid",
            reservation_status: "consumed",
            inventory_deducted: true
        })
    );

    assert.equal(result.status, "confirmed");
    assert.equal(result.payment_status, "paid");

    assert.equal(
        result.reservation_status,
        "consumed"
    );

    assert.equal(result.inventory_deducted, true);
});

// ======================================================
// 5. ORDER OWNERSHIP AND LOCKING
// ======================================================

test("O18: locks customer-owned order", async () => {

    const order = storedOrder();

    const db = createMockDatabase(async () => ({
        rows: [order]
    }));

    const result = await lockOrder(
        db.client,
        10,
        1
    );

    assert.deepEqual(result, order);

    assert.deepEqual(
        db.queries[0].params,
        [1, 10]
    );

    assert.match(
        db.queries[0].sql,
        /WHERE id = \$1 AND user_id = \$2/
    );

    assert.match(
        db.queries[0].sql,
        /FOR UPDATE/
    );
});

test("O19: rejects missing or foreign-owned order", async () => {

    const db = createMockDatabase();

    await assert.rejects(
        lockOrder(db.client, 20, 1),
        {
            code: "ORDER_NOT_FOUND",
            status: 404
        }
    );
});

test("O20: normalizes numeric string IDs", async () => {

    const db = createMockDatabase(async () => ({
        rows: [storedOrder()]
    }));

    await lockOrder(db.client, "10", "1");

    assert.deepEqual(
        db.queries[0].params,
        [1, 10]
    );
});

const invalidIds = [
    null,
    undefined,
    true,
    false,
    0,
    -1,
    1.5,
    NaN,
    Infinity,
    2147483648,
    "",
    "abc",
    "1 OR 1=1",
    "1; DROP TABLE orders",
    [],
    {}
];

for (const [index, value] of invalidIds.entries()) {

    test(
        `O21.${index + 1}: rejects invalid customer ID`,
        async () => {

            const db = createMockDatabase();

            await assert.rejects(
                lockOrder(db.client, value, 1),
                {
                    code: "INVALID_ID",
                    status: 400
                }
            );

            assert.equal(db.queries.length, 0);
        }
    );

    test(
        `O22.${index + 1}: rejects invalid order ID`,
        async () => {

            const db = createMockDatabase();

            await assert.rejects(
                lockOrder(db.client, 10, value),
                {
                    code: "INVALID_ID",
                    status: 400
                }
            );

            assert.equal(db.queries.length, 0);
        }
    );
}

// ======================================================
// 6. PERSISTED ORDER ITEMS
// ======================================================

test("O23: retrieves persisted order items", async () => {

    const items = [
        {
            id: 1,
            plant_id: 2,
            name: "Test Plant",
            quantity: 2,
            price: "499.00",
            subtotal: "998.00"
        }
    ];

    const db = createMockDatabase(async () => ({
        rows: items
    }));

    const result = await getOrderItems(
        db.client,
        1
    );

    assert.deepEqual(result, items);

    assert.deepEqual(
        db.queries[0].params,
        [1]
    );

    assert.match(
        db.queries[0].sql,
        /WHERE oi.order_id = \$1/
    );
});

test("O24: rejects invalid order item lookup", async () => {

    const db = createMockDatabase();

    await assert.rejects(
        getOrderItems(db.client, -1),
        { code: "INVALID_ID" }
    );

    assert.equal(db.queries.length, 0);
});

test("O25: propagates order item database failure", async () => {

    const db = createMockDatabase(async () => {
        throw new Error("Database failed");
    });

    await assert.rejects(
        getOrderItems(db.client, 1),
        /Database failed/
    );
});

// ======================================================
// 7. CUSTOMER ORDER DETAILS
// ======================================================

test("O26: retrieves sanitized order and items", async () => {

    const order = storedOrder();

    const items = [
        {
            id: 1,
            plant_id: 2,
            quantity: 1,
            price: "499.00"
        }
    ];

    const db = createMockDatabase(async sql => {

        if (sql.includes("FROM public.orders")) {
            return { rows: [order] };
        }

        if (sql.includes("FROM public.order_items")) {
            return { rows: items };
        }

        return { rows: [] };
    });

    const result = await getOrder(
        db.pool,
        10,
        1
    );

    assert.equal(result.order.id, 1);
    assert.deepEqual(result.items, items);

    assert.equal(
        Object.hasOwn(
            result.order,
            "checkout_fingerprint"
        ),
        false
    );

    assert.equal(
        db.queries.at(-1).sql,
        "COMMIT"
    );
});

test("O27: prevents foreign order item retrieval", async () => {

    const db = createMockDatabase();

    await assert.rejects(
        getOrder(db.pool, 20, 1),
        { code: "ORDER_NOT_FOUND" }
    );

    assert.equal(
        db.queries.some(q =>
            q.sql.includes("FROM public.order_items")
        ),
        false
    );

    assert.equal(
        db.queries.at(-1).sql,
        "ROLLBACK"
    );
});

// ======================================================
// 8. CHECKOUT ENTRY VALIDATION
// ======================================================

test("O28: rejects invalid checkout customer", async () => {

    const db = createMockDatabase();

    await assert.rejects(
        createOrder(
            db.pool,
            -1,
            "synthetic_checkout_key",
            {
                shipping_address: "Synthetic address"
            }
        ),
        { code: "INVALID_ID" }
    );

    assert.equal(db.queries.length, 0);
});

test("O29: rejects invalid checkout key", async () => {

    const db = createMockDatabase();

    await assert.rejects(
        createOrder(
            db.pool,
            10,
            "short",
            {
                shipping_address: "Synthetic address"
            }
        ),
        { code: "INVALID_IDEMPOTENCY_KEY" }
    );

    assert.equal(
        db.queries.at(-1).sql,
        "ROLLBACK"
    );

    assert.equal(
        db.queries.some(q =>
            q.sql.includes("pg_advisory_xact_lock")
        ),
        false
    );
});

test("O30: rejects client-controlled order amount", async () => {

    const db = createMockDatabase();

    await assert.rejects(
        createOrder(
            db.pool,
            10,
            "synthetic_checkout_key",
            {
                shipping_address: "Synthetic address",
                total_amount: "1.00"
            }
        )
    );

    assert.equal(
        db.queries.at(-1).sql,
        "ROLLBACK"
    );

    assert.equal(
        db.queries.some(q =>
            q.sql.includes("INSERT INTO public.orders")
        ),
        false
    );

    assert.equal(
        db.queries.some(q =>
            q.sql.includes("pg_advisory_xact_lock")
        ),
        false
    );
});

// ======================================================
// END OF ORDER LIFECYCLE UNIT TESTS
// ======================================================