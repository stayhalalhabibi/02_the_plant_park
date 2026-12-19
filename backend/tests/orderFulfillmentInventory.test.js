"use strict";

// ==================================================
// THE PLANT PARK
// H.7.4(C): Atomic Fulfillment Inventory Tests
// Stateful mock database only
// ==================================================

const test = require("node:test");
const assert = require("node:assert/strict");

const {
    fulfillOrder
} = require("../utils/orderFulfillment");

const CUSTOMER_ID = 1;

const REFERENCE = Object.freeze({
    orderId: 10,
    attemptId: "20",
    transactionId: "30",
    providerPaymentId: "pay_TestPayment123"
});

// ==================================================
// 1. SYNTHETIC FIXTURES
// ==================================================

function createFixtures() {

    return {
        order: {
            id: 10,
            user_id: 1,
            total_amount: "548.00",
            subtotal_amount: "499.00",
            bundle_discount: "0.00",
            percentage_discount: "0.00",
            shipping_fee: "49.00",
            shipping_address: "Synthetic test address",
            status: "pending",
            payment_status: "pending",
            inventory_deducted: false,
            reservation_status: "active",
            razorpay_order_id: "order_TestOrder123",
            razorpay_payment_id: null,
            reserved_at: new Date(),
            reservation_expires_at: new Date(
                Date.now() + 900000
            ),
            created_at: new Date()
        },

        attempt: {
            id: "20",
            order_id: 10,
            amount_paise: "54800",
            currency: "INR",
            razorpay_order_id: "order_TestOrder123",
            state: "captured"
        },

        payment: {
            id: "30",
            payment_attempt_id: "20",
            razorpay_payment_id: "pay_TestPayment123",
            amount_paise: "54800",
            currency: "INR",
            provider_status: "captured",
            processing_status: "observed",
            amount_refunded_paise: "0"
        },

        items: [
            {
                id: 100,
                plant_id: 1,
                quantity: 3
            }
        ],

        plants: [
            {
                id: 1,
                name: "Synthetic Monstera",
                stock: 10,
                reserved_stock: 3,
                is_active: true
            },
            {
                id: 2,
                name: "Synthetic Snake Plant",
                stock: 8,
                reserved_stock: 0,
                is_active: true
            }
        ],

        cart: [
            {
                user_id: 1,
                plant_id: 1,
                quantity: 5
            },
            {
                user_id: 1,
                plant_id: 2,
                quantity: 2
            },
            {
                user_id: 2,
                plant_id: 1,
                quantity: 4
            }
        ],

        otherReservations: [],

        markers: []
    };
}

// ==================================================
// 2. STATEFUL MOCK DATABASE
// ==================================================

function createMockPool(
    fixtures = createFixtures(),
    options = {}
) {

    let committed = structuredClone(fixtures);

    let working = null;

    let connections = 0;
    let releases = 0;

    const queries = [];
    const operations = [];

    function result(rows = []) {
        return {
            rows: structuredClone(rows),
            rowCount: rows.length
        };
    }

    function operation(name) {

        operations.push(name);

        if (options.failAt === name) {
            throw new Error(
                `INJECTED_FAILURE:${name}`
            );
        }
    }

    const client = {

        async query(sql, params = []) {

            const q = String(sql)
                .replace(/\s+/g, " ")
                .trim()
                .toLowerCase();

            queries.push({
                sql: q,
                params: structuredClone(params)
            });

            // Transaction controls.

            if (q.startsWith("begin")) {

                assert.equal(working, null);

                working = structuredClone(committed);

                operation("begin");

                return result();
            }

            if (q.startsWith("set local")) {
                return result();
            }

            if (q === "rollback") {

                working = null;

                operations.push("rollback");

                return result();
            }

                        if (q === "commit") {

                operation("commit");

                assert.ok(working);

                committed = structuredClone(working);

                working = null;

                return {
                    command: "COMMIT",
                    rows: [],
                    rowCount: null
                };
            }

            // Customer advisory lock.

            if (q.includes("pg_advisory_xact_lock")) {

                assert.deepEqual(params, [90211, 1]);

                operation("customer_lock");

                return result([{}]);
            }

            // Competing financial payment check.

            if (
                q.includes("select exists") &&
                q.includes("payment_transactions") &&
                q.includes("payment_attempts")
            ) {

                assert.deepEqual(params, [10, "30"]);

                operation("competing_payment_check");

                return result([{ found: false }]);
            }

            // Reservation expiry.

            if (
                q.includes("select exists") &&
                q.includes("public.orders") &&
                q.includes("reservation_expires_at")
            ) {

                assert.deepEqual(params, [10]);

                operation("reservation_check");

                return result([{
                    valid: options.expired !== true
                }]);
            }

            // Reservation consistency audit.

            if (q.startsWith("with active_reservations")) {

                operation("consistency_check");

                const expected = new Map();

                const activeItems = [
                    ...working.otherReservations
                ];

                if (
                    working.order.reservation_status
                    === "active"
                ) {
                    activeItems.push(...working.items);
                }

                for (const item of activeItems) {

                    expected.set(
                        item.plant_id,
                        (expected.get(item.plant_id) || 0)
                        + item.quantity
                    );
                }

                const inconsistent = working.plants
                    .filter(plant =>

                        plant.reserved_stock !==
                            (expected.get(plant.id) || 0) ||

                        plant.reserved_stock < 0 ||

                        plant.reserved_stock > plant.stock
                    )
                    .map(plant => ({
                        plant_id: plant.id,
                        stock: plant.stock,
                        reserved_stock:
                            plant.reserved_stock,
                        expected_reserved:
                            expected.get(plant.id) || 0
                    }));

                return result(inconsistent);
            }

            // Existing fulfillment marker.

            if (
                q.startsWith("select") &&
                q.includes("from public.order_fulfillments")
            ) {

                assert.deepEqual(params, [10]);

                operation("marker_lookup");

                return result(
                    working.markers.filter(
                        marker => marker.order_id === 10
                    )
                );
            }

            // Lock customer-owned order.

            if (
                /\bfrom (public\.)?orders\b/.test(q) &&
                q.includes("for update")
            ) {

                assert.ok(params.includes(10));
                assert.ok(params.includes(1));

                operation("order_lock");

                return result(
                    working.order.user_id === 1
                        ? [working.order]
                        : []
                );
            }

            // Lock payment attempt.

            if (
                q.includes("from public.payment_attempts") &&
                q.includes("for update")
            ) {

                assert.deepEqual(params, ["20", 10]);

                operation("attempt_lock");

                return result([working.attempt]);
            }

            // Lock payment transaction.

            if (
                q.includes("from public.payment_transactions") &&
                q.includes("for update")
            ) {

                assert.deepEqual(params, ["30", "20"]);

                operation("payment_lock");

                return result([working.payment]);
            }

            // Load persisted order items.

            if (
                q.includes("from public.order_items") &&
                q.includes("for update")
            ) {

                assert.deepEqual(params, [10]);

                operation("order_items_lock");

                return result(
                    [...working.items].sort(
                        (a, b) =>
                            a.plant_id - b.plant_id ||
                            a.id - b.id
                    )
                );
            }

            // Lock inventory in ascending ID order.

            if (
                q.includes("from public.plants") &&
                q.includes("for update")
            ) {

                operation("inventory_lock");

                assert.equal(params.length, 1);
                assert.ok(Array.isArray(params[0]));

                const ids = params[0];

                assert.deepEqual(
                    ids,
                    [...ids].sort((a, b) => a - b)
                );

                assert.ok(
                    /order by (p\.)?id asc/.test(q),
                    "Inventory SQL must lock in ID order"
                );

                return result(
                    working.plants
                        .filter(plant =>
                            ids.includes(plant.id)
                        )
                        .sort((a, b) => a.id - b.id)
                );
            }

            // Consume inventory.

            if (q.startsWith("update public.plants")) {

                const [quantity, plantId] = params;

                operation(`consume_${plantId}`);

                assert.ok(
                    q.includes("stock = stock - $1")
                );

                assert.ok(
                    /reserved_stock\s*=\s*reserved_stock - \$1/
                        .test(q)
                );

                const plant = working.plants.find(
                    row => row.id === plantId
                );

                if (
                    !plant ||
                    plant.stock < quantity ||
                    plant.reserved_stock < quantity ||
                    options.rejectConsume === plantId
                ) {
                    return result();
                }

                plant.stock -= quantity;
                plant.reserved_stock -= quantity;

                return result([plant]);
            }

            // Insert immutable fulfillment marker.

            if (
                q.startsWith(
                    "insert into public.order_fulfillments"
                )
            ) {

                operation("insert_marker");

                assert.equal(params.length, 4);

                const [
                    orderId,
                    attemptId,
                    transactionId,
                    amount
                ] = params;

                assert.equal(orderId, 10);
                assert.equal(attemptId, "20");
                assert.equal(transactionId, "30");
                assert.equal(String(amount), "54800");

                assert.equal(
                    working.markers.length,
                    0,
                    "Duplicate marker insertion"
                );

                const marker = {
                    id: "1",
                    order_id: orderId,
                    payment_attempt_id: attemptId,
                    payment_transaction_id: transactionId,
                    amount_paise: String(amount),
                    currency: "INR",
                    fulfilled_at: new Date()
                };

                working.markers.push(marker);

                return result([marker]);
            }

            // Complete payment transaction.

            if (
                q.startsWith(
                    "update public.payment_transactions"
                )
            ) {

                operation("complete_payment");

                assert.deepEqual(params, ["30"]);

                assert.ok(
                    q.includes(
                        "processing_status = 'completed'"
                    )
                );

                if (
                    working.payment.provider_status
                        !== "captured" ||

                    working.payment.processing_status
                        !== "observed" ||

                    String(
                        working.payment.amount_refunded_paise
                    ) !== "0"
                ) {
                    return result();
                }

                working.payment.processing_status =
                    "completed";

                working.payment.processed_at = new Date();

                return result([{ id: "30" }]);
            }

            // Complete payment attempt.

            if (
                q.startsWith(
                    "update public.payment_attempts"
                )
            ) {

                operation("complete_attempt");

                assert.deepEqual(params, ["20"]);

                assert.ok(
                    q.includes("state = 'completed'")
                );

                if (
                    working.attempt.state !== "captured"
                ) {
                    return result();
                }

                working.attempt.state = "completed";

                working.attempt.last_error_code = null;

                return result([{ id: "20" }]);
            }

            // Confirm order.

            if (q.startsWith("update public.orders")) {

                operation("confirm_order");

                assert.deepEqual(params, [
                    10,
                    "order_TestOrder123",
                    "pay_TestPayment123"
                ]);

                assert.ok(
                    q.includes("status = 'confirmed'")
                );

                assert.ok(
                    q.includes("payment_status = 'paid'")
                );

                assert.ok(
                    q.includes("inventory_deducted = true")
                );

                assert.ok(
                    q.includes(
                        "reservation_status = 'consumed'"
                    )
                );

                if (
                    options.expireAtConfirmation ||
                    working.order.status !== "pending" ||
                    working.order.payment_status !== "pending" ||
                    working.order.inventory_deducted ||
                    working.order.reservation_status !== "active"
                ) {
                    return result();
                }

                Object.assign(working.order, {
                    status: "confirmed",
                    payment_status: "paid",
                    inventory_deducted: true,
                    reservation_status: "consumed",
                    razorpay_order_id: params[1],
                    razorpay_payment_id: params[2]
                });

                return result([working.order]);
            }

            // Remove fully purchased cart quantities.

            if (
                q.startsWith(
                    "delete from public.cart_items"
                )
            ) {

                operation("cart_delete");

                const [
                    userId,
                    plantId,
                    quantity
                ] = params;

                assert.equal(userId, 1);

                assert.ok(
                    q.includes("user_id = $1")
                );

                assert.ok(
                    q.includes("plant_id = $2")
                );

                assert.ok(
                    q.includes("quantity <= $3")
                );

                working.cart = working.cart.filter(
                    row => !(
                        row.user_id === userId &&
                        row.plant_id === plantId &&
                        row.quantity <= quantity
                    )
                );

                return result();
            }

            // Reduce excess cart quantities.

            if (
                q.startsWith(
                    "update public.cart_items"
                )
            ) {

                operation("cart_update");

                const [
                    userId,
                    plantId,
                    quantity
                ] = params;

                assert.equal(userId, 1);

                assert.ok(
                    q.includes("quantity = quantity - $3")
                );

                assert.ok(
                    q.includes("user_id = $1")
                );

                assert.ok(
                    q.includes("plant_id = $2")
                );

                assert.ok(
                    q.includes("quantity > $3")
                );

                for (const row of working.cart) {

                    if (
                        row.user_id === userId &&
                        row.plant_id === plantId &&
                        row.quantity > quantity
                    ) {
                        row.quantity -= quantity;
                    }
                }

                return result();
            }

            throw new Error(
                `UNEXPECTED_TEST_QUERY: ${q}`
            );
        },

                release(discard = false) {

            releases++;

            if (discard) {
                working = null;
            }
        }
    };

    return {

        pool: {

            async connect() {
                connections++;
                return client;
            },

            async query() {
                throw new Error(
                    "UNEXPECTED_POOL_QUERY"
                );
            }
        },

        queries,
        operations,

        snapshot() {
            return structuredClone(committed);
        },

        getConnections() {
            return connections;
        },

        getReleases() {
            return releases;
        }
    };
}

// ==================================================
// 3. TEST HELPERS
// ==================================================

async function execute(mock) {

    return fulfillOrder(
        mock.pool,
        CUSTOMER_ID,
        REFERENCE
    );
}

async function successfulFulfillment(
    fixtures = createFixtures()
) {

    const mock = createMockPool(fixtures);

    const response = await execute(mock);

    assert.equal(response.fulfilled, true);
    assert.equal(response.replayed, false);

    assert.equal(mock.getConnections(), 1);
    assert.equal(mock.getReleases(), 1);

    assert.equal(
        mock.operations.filter(
            name => name === "commit"
        ).length,
        1
    );

    assert.equal(
        mock.operations.includes("rollback"),
        false
    );

    return {
        mock,
        response,
        state: mock.snapshot()
    };
}

async function assertRollback(
    fixtures,
    options,
    expectedError
) {

    const mock = createMockPool(
        fixtures,
        options
    );

    const before = mock.snapshot();

    await assert.rejects(
        () => execute(mock),
        expectedError
    );

    assert.deepEqual(
        mock.snapshot(),
        before,
        "Committed state must remain unchanged"
    );

    assert.equal(
        mock.operations.filter(
            name => name === "rollback"
        ).length,
        1
    );

    assert.equal(mock.getConnections(), 1);
    assert.equal(mock.getReleases(), 1);

    return mock;
}

// ==================================================
// 4. SUCCESSFUL FULFILLMENT
// ==================================================

test("Valid captured payment fulfills order", async () => {

    const { response } =
        await successfulFulfillment();

    assert.equal(response.order.id, 10);
    assert.equal(response.order.status, "confirmed");
    assert.equal(response.order.payment_status, "paid");
});

test("Physical stock is deducted exactly once", async () => {

    const { state } =
        await successfulFulfillment();

    assert.equal(state.plants[0].stock, 7);
});

test("Reserved stock is consumed", async () => {

    const { state } =
        await successfulFulfillment();

    assert.equal(
        state.plants[0].reserved_stock,
        0
    );
});

test("Available stock remains unchanged", async () => {

    const { state } =
        await successfulFulfillment();

    assert.equal(
        state.plants[0].stock -
        state.plants[0].reserved_stock,
        7
    );
});

test("Unrelated inventory remains unchanged", async () => {

    const fixtures = createFixtures();

    const { state } =
        await successfulFulfillment(fixtures);

    assert.deepEqual(
        state.plants[1],
        fixtures.plants[1]
    );
});

test("Fulfillment marker contains correct references", async () => {

    const { state } =
        await successfulFulfillment();

    assert.equal(state.markers.length, 1);

    const marker = state.markers[0];

    assert.equal(marker.order_id, 10);
    assert.equal(marker.payment_attempt_id, "20");
    assert.equal(marker.payment_transaction_id, "30");
    assert.equal(marker.amount_paise, "54800");
    assert.equal(marker.currency, "INR");
});

test("Payment transaction becomes completed", async () => {

    const { state } =
        await successfulFulfillment();

    assert.equal(
        state.payment.processing_status,
        "completed"
    );
});

test("Payment attempt becomes completed", async () => {

    const { state } =
        await successfulFulfillment();

    assert.equal(state.attempt.state, "completed");
});

test("Order reservation becomes consumed", async () => {

    const { state } =
        await successfulFulfillment();

    assert.equal(
        state.order.reservation_status,
        "consumed"
    );

    assert.equal(
        state.order.inventory_deducted,
        true
    );
});

test("Provider identifiers are persisted", async () => {

    const { state } =
        await successfulFulfillment();

    assert.equal(
        state.order.razorpay_order_id,
        "order_TestOrder123"
    );

    assert.equal(
        state.order.razorpay_payment_id,
        "pay_TestPayment123"
    );
});

// ==================================================
// 5. CART ADJUSTMENT
// ==================================================

for (const quantity of [1, 2, 3, 4, 5, 10]) {

    test(
        `Adjust cart containing ${quantity} units`,
        async () => {

            const fixtures = createFixtures();

            fixtures.cart[0].quantity = quantity;

            const { state } =
                await successfulFulfillment(fixtures);

            const row = state.cart.find(
                item =>
                    item.user_id === 1 &&
                    item.plant_id === 1
            );

            if (quantity <= 3) {

                assert.equal(row, undefined);

            } else {

                assert.equal(
                    row.quantity,
                    quantity - 3
                );
            }
        }
    );
}

test("Preserve unrelated customer cart items", async () => {

    const { state } =
        await successfulFulfillment();

    assert.deepEqual(
        state.cart.find(
            row =>
                row.user_id === 1 &&
                row.plant_id === 2
        ),
        {
            user_id: 1,
            plant_id: 2,
            quantity: 2
        }
    );
});

test("Preserve another customer's cart", async () => {

    const { state } =
        await successfulFulfillment();

    assert.deepEqual(
        state.cart.find(
            row => row.user_id === 2
        ),
        {
            user_id: 2,
            plant_id: 1,
            quantity: 4
        }
    );
});

test("Fulfill order when customer cart is empty", async () => {

    const fixtures = createFixtures();

    fixtures.cart = [];

    const { state } =
        await successfulFulfillment(fixtures);

    assert.equal(state.cart.length, 0);
    assert.equal(state.markers.length, 1);
});

// ==================================================
// 6. MULTIPLE PLANTS AND RESERVATIONS
// ==================================================

test("Consume multiple plants in ascending ID order", async () => {

    const fixtures = createFixtures();

    fixtures.items.unshift({
        id: 101,
        plant_id: 2,
        quantity: 2
    });

    fixtures.plants[1].reserved_stock = 2;

    const { state, mock } =
        await successfulFulfillment(fixtures);

    assert.equal(state.plants[0].stock, 7);
    assert.equal(state.plants[1].stock, 6);

    assert.equal(state.plants[0].reserved_stock, 0);
    assert.equal(state.plants[1].reserved_stock, 0);

    assert.deepEqual(
        mock.operations.filter(
            name => name.startsWith("consume_")
        ),
        ["consume_1", "consume_2"]
    );
});

test("Aggregate repeated order items for the same plant", async () => {

    const fixtures = createFixtures();

    fixtures.items = [
        {
            id: 100,
            plant_id: 1,
            quantity: 1
        },
        {
            id: 101,
            plant_id: 1,
            quantity: 2
        }
    ];

    const { state, mock } =
        await successfulFulfillment(fixtures);

    assert.equal(state.plants[0].stock, 7);

    assert.equal(
        mock.operations.filter(
            name => name === "consume_1"
        ).length,
        1
    );
});

test("Preserve reservations belonging to other orders", async () => {

    const fixtures = createFixtures();

    fixtures.plants[0].reserved_stock = 5;

    fixtures.otherReservations = [
        {
            plant_id: 1,
            quantity: 2
        }
    ];

    const { state } =
        await successfulFulfillment(fixtures);

    assert.equal(state.plants[0].stock, 7);
    assert.equal(state.plants[0].reserved_stock, 2);
});

test("Consume all physical stock when fully reserved", async () => {

    const fixtures = createFixtures();

    fixtures.plants[0].stock = 3;

    const { state } =
        await successfulFulfillment(fixtures);

    assert.equal(state.plants[0].stock, 0);
    assert.equal(state.plants[0].reserved_stock, 0);
});

test("Existing reservation on archived plant follows current policy", async () => {

    const fixtures = createFixtures();

    fixtures.plants[0].is_active = false;

    const { state } =
        await successfulFulfillment(fixtures);

    assert.equal(state.plants[0].stock, 7);
    assert.equal(state.plants[0].is_active, false);
});

// ==================================================
// 7. INVENTORY INCONSISTENCY
// ==================================================

for (const reservedStock of [0, 1, 2, 4, 5]) {

    test(
        `Reject inconsistent reserved stock ${reservedStock}`,
        async () => {

            const fixtures = createFixtures();

            fixtures.plants[0].reserved_stock =
                reservedStock;

            await assertRollback(
                fixtures,
                {},
                {
                    code: "RESERVATION_INCONSISTENT"
                }
            );
        }
    );
}

test("Reject missing inventory plant", async () => {

    const fixtures = createFixtures();

    fixtures.plants = fixtures.plants.filter(
        plant => plant.id !== 1
    );

    await assertRollback(
        fixtures,
        {},
        {
            code: "PLANT_NOT_FOUND"
        }
    );
});

test("Rollback when inventory update returns no rows", async () => {

    await assertRollback(
        createFixtures(),
        {
            rejectConsume: 1
        },
        {
            code: "CONSUMPTION_FAILED"
        }
    );
});

test("Rollback first plant when second plant consumption fails", async () => {

    const fixtures = createFixtures();

    fixtures.items.push({
        id: 101,
        plant_id: 2,
        quantity: 2
    });

    fixtures.plants[1].reserved_stock = 2;

    const mock = await assertRollback(
        fixtures,
        {
            rejectConsume: 2
        },
        {
            code: "CONSUMPTION_FAILED"
        }
    );

    assert.ok(
        mock.operations.includes("consume_1")
    );

    assert.ok(
        mock.operations.includes("consume_2")
    );
});

// ==================================================
// 8. TRANSACTION FAILURE INJECTION
// ==================================================

for (const stage of [
    "consume_1",
    "insert_marker",
    "complete_payment",
    "complete_attempt",
    "confirm_order",
    "cart_delete",
    "cart_update"
]) {

    test(
        `Rollback after failure at ${stage}`,
        async () => {

            await assertRollback(
                createFixtures(),
                {
                    failAt: stage
                },
                {
                    message: `INJECTED_FAILURE:${stage}`
                }
            );
        }
    );
}

test("Rollback if reservation expires before confirmation", async () => {

    await assertRollback(
        createFixtures(),
        {
            expireAtConfirmation: true
        },
        {
            code: "ORDER_CONFIRMATION_FAILED"
        }
    );
});

// ==================================================
// 9. LOCK AND OPERATION SEQUENCE
// ==================================================

test("Acquire customer lock before order and payment locks", async () => {

    const { mock } =
        await successfulFulfillment();

    const sequence = mock.operations;

    assert.ok(
        sequence.indexOf("customer_lock") <
        sequence.indexOf("order_lock")
    );

    assert.ok(
        sequence.indexOf("order_lock") <
        sequence.indexOf("attempt_lock")
    );

    assert.ok(
        sequence.indexOf("attempt_lock") <
        sequence.indexOf("payment_lock")
    );

    assert.ok(
        sequence.indexOf("payment_lock") <
        sequence.indexOf("inventory_lock")
    );
});

test("Complete inventory and ledger before order confirmation", async () => {

    const { mock } =
        await successfulFulfillment();

    const sequence = mock.operations;

    const required = [
        "consume_1",
        "insert_marker",
        "complete_payment",
        "complete_attempt",
        "confirm_order",
        "cart_delete",
        "cart_update",
        "commit"
    ];

    for (let i = 1; i < required.length; i++) {

        assert.ok(
            sequence.indexOf(required[i - 1]) <
            sequence.indexOf(required[i])
        );
    }
});

test("Check reservation consistency before and after fulfillment", async () => {

    const { mock } =
        await successfulFulfillment();

    const sequence = mock.operations;

    assert.equal(
        sequence.filter(
            name => name === "consistency_check"
        ).length,
        2
    );

    assert.ok(
        sequence.indexOf("consistency_check") <
        sequence.indexOf("consume_1")
    );

    assert.ok(
        sequence.lastIndexOf("consistency_check") >
        sequence.indexOf("confirm_order")
    );

    assert.ok(
        sequence.lastIndexOf("consistency_check") <
        sequence.indexOf("commit")
    );
});

test("Never update or delete fulfillment ledger", async () => {

    const { mock } =
        await successfulFulfillment();

    const mutations = mock.queries.filter(
        entry =>
            /^(update|delete|truncate)\b/.test(entry.sql) &&
            entry.sql.includes("public.order_fulfillments")
    );

    assert.equal(mutations.length, 0);
});

// ==================================================
// END OF H.7.4(C)
// ==================================================