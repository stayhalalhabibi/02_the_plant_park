"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
    fulfillOrder
} = require("../utils/orderFulfillment");

const {
    createFixtures,
    createMockPool
} = require("./fixtures/fulfillmentMock");


// ==================================================
// 1. RECOVERY FENCE FIXTURE
// ==================================================

const claimToken =
    "12345678-1234-4234-8234-123456789abc";

function createFencedFixture() {

    const fixtures = createFixtures();

    // Simulate a V2 order before fulfillment.
    fixtures.order.razorpay_order_id = null;

    const mock = createMockPool(fixtures);

    const fence = {
        type: "recovery",
        attemptId: fixtures.attempt.id,
        claimToken
    };

    const reference = {
        orderId: fixtures.order.id,

        attemptId: fixtures.attempt.id,

        transactionId: fixtures.payment.id,

        providerPaymentId:
            fixtures.payment.razorpay_payment_id
    };

    const recoveryCalls = [];

    const pool = {

        async connect() {

            const client =
                await mock.pool.connect();

            return {

                async query(sql, params = []) {

                    const query = String(sql)
                        .replace(/\s+/g, " ")
                        .trim();

                    if (
                        /^SELECT\b/i.test(query) &&
                        /FROM public\.payment_recovery_jobs\b/i
                            .test(query)
                    ) {

                        assert.deepEqual(params, [
                            fence.attemptId,
                            fence.claimToken
                        ]);

                        assert.match(
                            query,
                            /payment_attempt_id\s*=\s*\$1/i
                        );

                        assert.match(
                            query,
                            /claim_token\s*=\s*\$2::uuid/i
                        );

                        assert.match(
                            query,
                            /recovery_status\s*=\s*'processing'/i
                        );

                        assert.match(
                            query,
                            /lease_expires_at\s*>\s*clock_timestamp\(\)/i
                        );

                        assert.match(
                            query,
                            /FOR UPDATE/i
                        );

                        const initialLock =
                            /claim_token::text/i
                                .test(query);

                        recoveryCalls.push(
                            initialLock
                                ? "LOCK"
                                : "RECHECK"
                        );

                        return {
                            command: "SELECT",

                            rowCount: 1,

                            rows: [{
                                payment_attempt_id:
                                    fence.attemptId,

                                claim_token:
                                    fence.claimToken,

                                recovery_status:
                                    "processing",

                                lease_expires_at:
                                    "2099-01-01T00:00:00.000Z"
                            }]
                        };
                    }

                    return client.query(
                        sql,
                        params
                    );
                },

                release(discard = false) {

                    return client.release(discard);
                }
            };
        }
    };

    return {
        mock,
        fixtures,
        recoveryCalls,

        execute() {

            return fulfillOrder(
                pool,
                fixtures.order.user_id,
                reference,
                fence
            );
        }
    };
}


// ==================================================
// 2. RC09 — FENCED FULFILLMENT
// ==================================================

test("RC09: valid recovery fence fulfills order exactly once", async () => {

    const f = createFencedFixture();

    const before = f.mock.snapshot();

    const result = await f.execute();

    const after = f.mock.snapshot();

    assert.equal(result.fulfilled, true);

    assert.equal(result.replayed, false);

    assert.equal(
        after.order.status,
        "confirmed"
    );

    assert.equal(
        after.order.payment_status,
        "paid"
    );

    assert.equal(
        after.order.inventory_deducted,
        true
    );

    assert.equal(
        after.order.reservation_status,
        "consumed"
    );

    assert.equal(
        after.order.razorpay_order_id,
        before.attempt.razorpay_order_id
    );

    assert.equal(
        after.order.razorpay_payment_id,
        before.payment.razorpay_payment_id
    );

    assert.equal(
        after.attempt.state,
        "completed"
    );

    assert.equal(
        after.payment.processing_status,
        "completed"
    );

    assert.equal(after.markers.length, 1);

    assert.equal(
        after.plants[0].stock,
        before.plants[0].stock - 3
    );

    assert.equal(
        after.plants[0].reserved_stock,
        before.plants[0].reserved_stock - 3
    );

    assert.deepEqual(
        after.plants[1],
        before.plants[1]
    );

    assert.deepEqual(
        f.recoveryCalls,
        ["LOCK", "RECHECK"]
    );

    assert.equal(
        f.mock.getConnections(),
        1
    );

    assert.equal(
        f.mock.getReleases(),
        1
    );

    assert.equal(
        f.mock.operations.filter(
            operation => operation === "commit"
        ).length,
        1
    );
});


// ==================================================
// 3. RC10 — FENCED FULFILLMENT REPLAY
// ==================================================

test("RC10: recovery replay cannot duplicate fulfillment", async () => {

    const f = createFencedFixture();

    const first = await f.execute();

    assert.equal(first.fulfilled, true);

    assert.equal(first.replayed, false);

    const committed = f.mock.snapshot();

    const second = await f.execute();

    assert.equal(second.fulfilled, true);

    assert.equal(second.replayed, true);

    assert.deepEqual(
        f.mock.snapshot(),
        committed
    );

    assert.equal(
        f.mock.snapshot().markers.length,
        1
    );

    assert.deepEqual(
        f.recoveryCalls,
        [
            "LOCK",
            "RECHECK",
            "LOCK",
            "RECHECK"
        ]
    );

    assert.equal(
        f.mock.getConnections(),
        2
    );

    assert.equal(
        f.mock.getReleases(),
        2
    );

    assert.equal(
        f.mock.operations.filter(
            operation => operation === "commit"
        ).length,
        2
    );

    assert.equal(
        f.mock.operations.includes("rollback"),
        false
    );
});