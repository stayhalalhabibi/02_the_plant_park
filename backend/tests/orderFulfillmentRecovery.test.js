"use strict";

// ==================================================
// THE PLANT PARK
// H.7.4(D): Fulfillment Idempotency and Recovery
// Mock database only
// ==================================================

const test = require("node:test");
const assert = require("node:assert/strict");

const {
    fulfillOrder
} = require("../utils/orderFulfillment");

const {
    createFixtures,
    createMockPool
} = require("./fixtures/fulfillmentMock");

const CUSTOMER_ID = 1;

const REFERENCE = Object.freeze({
    orderId: 10,
    attemptId: "20",
    transactionId: "30",
    providerPaymentId: "pay_TestPayment123"
});

// ==================================================
// 1. TEST HELPERS
// ==================================================

async function execute(
    mock,
    reference = REFERENCE
) {

    return fulfillOrder(
        mock.pool,
        CUSTOMER_ID,
        reference
    );
}

function assertFulfilledState(state) {

    assert.equal(state.order.status, "confirmed");

    assert.equal(
        state.order.payment_status,
        "paid"
    );

    assert.equal(
        state.order.inventory_deducted,
        true
    );

    assert.equal(
        state.order.reservation_status,
        "consumed"
    );

    assert.equal(
        state.attempt.state,
        "completed"
    );

    assert.equal(
        state.payment.processing_status,
        "completed"
    );

    assert.equal(state.plants[0].stock, 7);

    assert.equal(
        state.plants[0].reserved_stock,
        0
    );

    assert.equal(state.markers.length, 1);

    assert.equal(
        state.cart.find(
            row =>
                row.user_id === 1 &&
                row.plant_id === 1
        ).quantity,
        2
    );
}

async function completedFixtures() {

    const mock = createMockPool();

    const response = await execute(mock);

    assert.equal(response.fulfilled, true);
    assert.equal(response.replayed, false);

    const state = mock.snapshot();

    assertFulfilledState(state);

    return state;
}

function assertNoWrites(queries) {

    const writes = queries.filter(
        entry =>
            /^(insert|update|delete|truncate)\b/
                .test(entry.sql)
    );

    assert.equal(
        writes.length,
        0,
        "Replay must not perform additional writes"
    );
}

// ==================================================
// 2. IDEMPOTENT REPLAY
// ==================================================

test("Second fulfillment returns replayed result", async () => {

    const mock = createMockPool();

    const first = await execute(mock);

    const second = await execute(mock);

    assert.equal(first.fulfilled, true);
    assert.equal(first.replayed, false);

    assert.equal(second.fulfilled, true);
    assert.equal(second.replayed, true);

    assertFulfilledState(mock.snapshot());
});

test("Replay preserves committed state exactly", async () => {

    const mock = createMockPool();

    await execute(mock);

    const before = mock.snapshot();

    await execute(mock);

    assert.deepEqual(
        mock.snapshot(),
        before
    );
});

test("Replay performs no database writes", async () => {

    const mock = createMockPool();

    await execute(mock);

    const offset = mock.queries.length;

    await execute(mock);

    assertNoWrites(
        mock.queries.slice(offset)
    );
});

test("Replay does not consume inventory again", async () => {

    const mock = createMockPool();

    await execute(mock);
    await execute(mock);

    assert.equal(
        mock.operations.filter(
            operation => operation === "consume_1"
        ).length,
        1
    );
});

test("Replay does not insert another marker", async () => {

    const mock = createMockPool();

    await execute(mock);
    await execute(mock);

    assert.equal(
        mock.operations.filter(
            operation => operation === "insert_marker"
        ).length,
        1
    );

    assert.equal(
        mock.snapshot().markers.length,
        1
    );
});

test("Replay does not modify cart again", async () => {

    const mock = createMockPool();

    await execute(mock);
    await execute(mock);

    assert.equal(
        mock.operations.filter(
            operation => operation === "cart_delete"
        ).length,
        1
    );

    assert.equal(
        mock.operations.filter(
            operation => operation === "cart_update"
        ).length,
        1
    );
});

// ==================================================
// 3. REPEATED CALLBACK SIMULATION
// Sequential requests, not concurrent requests
// ==================================================

for (const count of [2, 5, 10, 25, 50, 100]) {

    test(
        `${count} sequential callbacks fulfill only once`,
        async () => {

            const mock = createMockPool();

            for (let index = 0; index < count; index++) {

                const response = await execute(mock);

                assert.equal(
                    response.fulfilled,
                    true
                );

                assert.equal(
                    response.replayed,
                    index !== 0
                );
            }

            assertFulfilledState(mock.snapshot());

            assert.equal(
                mock.operations.filter(
                    name => name === "insert_marker"
                ).length,
                1
            );

            assert.equal(
                mock.getConnections(),
                count
            );

            assert.equal(
                mock.getReleases(),
                count
            );
        }
    );
}

// ==================================================
// 4. REPLAY AFTER RESERVATION EXPIRY
// ==================================================

test("Completed fulfillment can replay after expiry", async () => {

    const fixtures = await completedFixtures();

    fixtures.order.reservation_expires_at =
        new Date(Date.now() - 60000);

    const mock = createMockPool(
        fixtures,
        { expired: true }
    );

    const response = await execute(mock);

    assert.equal(response.replayed, true);

    assertNoWrites(mock.queries);

    assert.equal(
        mock.operations.includes("reservation_check"),
        false
    );
});

// ==================================================
// 5. CONFLICTING FULFILLMENT MARKERS
// ==================================================

const markerConflicts = [
    {
        field: "payment_attempt_id",
        value: "999"
    },
    {
        field: "payment_transaction_id",
        value: "999"
    },
    {
        field: "amount_paise",
        value: "54799"
    },
    {
        field: "currency",
        value: "USD"
    }
];

for (const conflict of markerConflicts) {

    test(
        `Reject conflicting marker ${conflict.field}`,
        async () => {

            const fixtures =
                await completedFixtures();

            fixtures.markers[0][conflict.field] =
                conflict.value;

            const mock = createMockPool(fixtures);

            const before = mock.snapshot();

                        await assert.rejects(
                () => execute(mock),
                {
                    code: conflict.field === "currency"
                        ? "PAYMENT_CURRENCY_MISMATCH"
                        : "FULFILLMENT_STATE_CONFLICT",

                    status: 409
                }
            );

            assert.deepEqual(
                mock.snapshot(),
                before
            );

            assertNoWrites(mock.queries);

            assert.ok(
                mock.operations.includes("rollback")
            );
        }
    );
}

// ==================================================
// 6. INCONSISTENT COMPLETED STATES
// ==================================================

const stateConflicts = [
    {
        target: "order",
        field: "inventory_deducted",
        value: false
    },
    {
        target: "order",
        field: "payment_status",
        value: "pending"
    },
    {
        target: "order",
        field: "reservation_status",
        value: "active"
    },
    {
        target: "attempt",
        field: "state",
        value: "captured"
    },
    {
        target: "payment",
        field: "processing_status",
        value: "observed"
    },
    {
        target: "payment",
        field: "processing_status",
        value: "refunded"
    },
    {
        target: "payment",
        field: "processing_status",
        value: "refund_pending"
    }
];

for (const conflict of stateConflicts) {

    test(
        `Reject replay conflict ${conflict.target}.${conflict.field}=${conflict.value}`,
        async () => {

            const fixtures =
                await completedFixtures();

            fixtures[conflict.target][conflict.field] =
                conflict.value;

            const mock = createMockPool(fixtures);

            const before = mock.snapshot();

                         await assert.rejects(
                () => execute(mock),
                {
                    code: "FULFILLMENT_STATE_CONFLICT",
                    status: 409
                }
            );
            assert.deepEqual(
                mock.snapshot(),
                before
            );

            assertNoWrites(mock.queries);
        }
    );
}


// ==================================================
// 7. MISSING FULFILLMENT MARKER
// ==================================================

test("Reject completed order with missing marker", async () => {

    const fixtures = await completedFixtures();

    fixtures.markers = [];

    const mock = createMockPool(fixtures);

    const before = mock.snapshot();

    await assert.rejects(
        () => execute(mock),
        {
            code: "PAYMENT_NOT_FULFILLABLE"
        }
    );

    assert.deepEqual(
        mock.snapshot(),
        before
    );

    assertNoWrites(mock.queries);
});

// ==================================================
// 8. RETRY AFTER TRANSACTION ROLLBACK
// ==================================================

for (const stage of [
    "consume_1",
    "insert_marker",
    "complete_payment",
    "complete_attempt",
    "confirm_order",
    "cart_delete",
    "cart_update",
    "commit"
]) {

    test(
        `Recover safely after failure at ${stage}`,
        async () => {

            const fixtures = createFixtures();

            const options = {
                failAt: stage
            };

            const mock = createMockPool(
                fixtures,
                options
            );

            const before = mock.snapshot();
                        await assert.rejects(
                () => execute(mock),
                error => {

                    if (stage === "commit") {
                        assert.equal(error.name, "UncertainCommitError");
                        assert.equal(error.code, "DATABASE_COMMIT_UNCERTAIN");
                        assert.equal(error.status, 503);
                        assert.equal(error.commitOutcome, "unknown");
                        assert.equal(error.recoveryRequired, true);
                        assert.equal(error.safeToRetryAutomatically, false);
                        assert.equal(error.cause.message, "INJECTED_FAILURE:commit");
                    } else {
                        assert.equal(
                            error.message,
                            `INJECTED_FAILURE:${stage}`
                        );
                    }

                    return true;
                }
            );

            assert.ok(
                mock.operations.includes(stage)
            );

            assert.equal(
                mock.operations.filter(
                    name => name === "rollback"
                ).length,
                stage === "commit" ? 0 : 1
            );

            assert.equal(mock.getReleases(), 1);

            // Disable the synthetic failure.
            options.failAt = null;

            const response = await execute(mock);

            assert.equal(response.fulfilled, true);
            assert.equal(response.replayed, false);

            assertFulfilledState(mock.snapshot());

            const replay = await execute(mock);

            assert.equal(replay.replayed, true);

            assertFulfilledState(mock.snapshot());
        }
    );
}

// ==================================================
// 9. CONNECTION FAILURE
// ==================================================

test("Database connection failure propagates safely", async () => {

    let attempts = 0;

    const pool = {

        async connect() {

            attempts++;

            throw new Error(
                "SYNTHETIC_CONNECTION_FAILURE"
            );
        },

        async query() {

            assert.fail(
                "Unexpected direct pool query"
            );
        }
    };

    await assert.rejects(
        () => fulfillOrder(
            pool,
            CUSTOMER_ID,
            REFERENCE
        ),
        {
            message: "SYNTHETIC_CONNECTION_FAILURE"
        }
    );

    assert.equal(attempts, 1);
});

// ==================================================
// 10. LOST COMMIT ACKNOWLEDGMENT
// Commit succeeds, but caller receives an error.
// ==================================================

test("Recover after committed transaction loses acknowledgment", async () => {

    const mock = createMockPool();

    const originalConnect =
        mock.pool.connect.bind(mock.pool);

    let loseAcknowledgment = true;

    mock.pool.connect = async function () {

        const client = await originalConnect();

        return {

            async query(sql, params) {

                const result =
                    await client.query(sql, params);

                if (
                    String(sql).trim().toLowerCase()
                        === "commit" &&
                    loseAcknowledgment
                ) {

                    loseAcknowledgment = false;

                    throw new Error(
                        "SYNTHETIC_COMMIT_ACK_LOST"
                    );
                }

                return result;
            },

            release(error) {

                return client.release(error);
            }
        };
    };

       await assert.rejects(
        () => execute(mock),
        error => {

            assert.equal(
                error.name,
                "UncertainCommitError"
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
                error.cause.message,
                "SYNTHETIC_COMMIT_ACK_LOST"
            );

            return true;
        }
    );

    assert.equal(
        mock.operations.includes("rollback"),
        false
    );

    assert.equal(
        mock.getReleases(),
        1
    );

    // Although the caller received an error,
    // the simulated database committed successfully.

    const committed = mock.snapshot();

    assertFulfilledState(committed);

    const offset = mock.queries.length;

    const recovered = await execute(mock);

    assert.equal(recovered.fulfilled, true);
    assert.equal(recovered.replayed, true);

    assert.deepEqual(
        mock.snapshot(),
        committed
    );

    assertNoWrites(
        mock.queries.slice(offset)
    );
});

// ==================================================
// 11. ROLLBACK FAILURE
// ==================================================

test("Failed rollback discards database connection", async () => {

    const mock = createMockPool(
        createFixtures(),
        { failAt: "insert_marker" }
    );

    const originalConnect =
        mock.pool.connect.bind(mock.pool);

    let releaseArgument;
    let rollbackAttempted = false;

    mock.pool.connect = async function () {

        const client = await originalConnect();

        return {

            async query(sql, params) {

                if (
                    String(sql).trim().toLowerCase()
                        === "rollback"
                ) {

                    rollbackAttempted = true;

                    throw new Error(
                        "SYNTHETIC_ROLLBACK_FAILURE"
                    );
                }

                return client.query(sql, params);
            },

            release(error) {

                releaseArgument = error;

                return client.release(error);
            }
        };
    };

    const before = mock.snapshot();

    await assert.rejects(
        () => execute(mock)
    );

    assert.equal(rollbackAttempted, true);

    assert.ok(
        releaseArgument,
        "Broken connection must be discarded"
    );

    assert.deepEqual(
        mock.snapshot(),
        before
    );
});

// ==================================================
// END OF H.7.4(D)
// ==================================================