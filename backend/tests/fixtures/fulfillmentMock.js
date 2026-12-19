"use strict";

const assert = require("node:assert/strict");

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



module.exports = {
    createFixtures,
    createMockPool
};