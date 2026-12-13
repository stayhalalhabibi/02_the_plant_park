"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");

const {
    setTimeout: sleep
} = require("node:timers/promises");

const {
    startReservationExpiryWorker
} = require("../utils/reservationExpiry");

// ==================================================
// TEST HELPERS
// ==================================================

function deferred() {

    let resolve;
    let reject;

    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });

    return { promise, resolve, reject };
}

async function waitFor(condition, timeoutMs = 5000) {

    const deadline = Date.now() + timeoutMs;

    while (!condition()) {

        if (Date.now() >= deadline) {
            throw new Error("Test condition timed out.");
        }

        await sleep(10);
    }
}

function createMockPool(handler) {

    const state = {
        calls: 0,
        active: 0,
        maxActive: 0,
        parameters: []
    };

    const pool = {

        async query(sql, params) {

            assert.match(
                sql.trim(),
                /^SELECT\b/i
            );

            state.calls++;
            state.active++;

            state.maxActive = Math.max(
                state.maxActive,
                state.active
            );

            state.parameters.push(params);

            try {

                if (handler) {

                    return await handler(
                        state.calls
                    );
                }

                return { rows: [] };

            } finally {

                state.active--;
            }
        },

        async connect() {

            throw new Error(
                "Unexpected transaction in empty-batch test."
            );
        }
    };

    return { pool, state };
}

// ==================================================
// W01: INVALID BATCH CONFIGURATION
// ==================================================

test("W01: Reject invalid batch configuration", () => {

    const { pool, state } = createMockPool();

    for (const batchSize of [
        0, -1, 101, 1.5, "50", NaN, Infinity
    ]) {

        assert.throws(
            () => startReservationExpiryWorker(
                pool,
                { batchSize }
            ),
            /Invalid expiry batch size/
        );
    }

    assert.equal(state.calls, 0);
});

// ==================================================
// W02: INVALID INTERVAL
// ==================================================

test("W02: Reject invalid worker interval", () => {

    const { pool, state } = createMockPool();

    for (const intervalMs of [
        0, -1, 999, 1000.5,
        3600001, "1000", NaN, Infinity
    ]) {

        assert.throws(
            () => startReservationExpiryWorker(
                pool,
                { intervalMs }
            ),
            /Invalid expiry worker interval/
        );
    }

    assert.equal(state.calls, 0);
});

// ==================================================
// W03: IMMEDIATE STARTUP
// ==================================================

test("W03: Worker scans immediately", async () => {

    const { pool, state } = createMockPool();

    const worker = startReservationExpiryWorker(
        pool,
        {
            intervalMs: 1000,
            batchSize: 50
        }
    );

    try {

        await waitFor(() => state.calls === 1);

        await waitFor(
            () => !worker.getStatus().processing
        );

        assert.equal(
            worker.getStatus().running,
            true
        );

        assert.equal(state.calls, 1);

    } finally {

        await worker.stop();
    }
});

// ==================================================
// W04: PREVENT OVERLAPPING SCANS
// ==================================================

test("W04: Slow scan cannot overlap", async () => {

    const gate = deferred();

    const { pool, state } = createMockPool(
        async () => {

            await gate.promise;

            return { rows: [] };
        }
    );

    const worker = startReservationExpiryWorker(
        pool,
        { intervalMs: 1000 }
    );

    try {

        await waitFor(() => state.active === 1);

        await sleep(1250);

        assert.equal(state.calls, 1);
        assert.equal(state.maxActive, 1);

        assert.equal(
            worker.getStatus().processing,
            true
        );

        gate.resolve();

        await waitFor(
            () => !worker.getStatus().processing
        );

    } finally {

        gate.resolve();

        await worker.stop();
    }
});

// ==================================================
// W05: GRACEFUL SHUTDOWN
// ==================================================

test("W05: Shutdown waits for active scan", async () => {

    const gate = deferred();

    const { pool, state } = createMockPool(
        async () => {

            await gate.promise;

            return { rows: [] };
        }
    );

    const worker = startReservationExpiryWorker(
        pool,
        { intervalMs: 1000 }
    );

    try {

        await waitFor(() => state.active === 1);

        let stopped = false;

        const stopping = worker.stop().then(() => {
            stopped = true;
        });

        await sleep(50);

        assert.equal(stopped, false);

        assert.equal(
            worker.getStatus().running,
            false
        );

        gate.resolve();

        await stopping;

        assert.equal(stopped, true);
        assert.equal(state.active, 0);

        assert.equal(
            worker.getStatus().processing,
            false
        );

    } finally {

        gate.resolve();

        await worker.stop();
    }
});

// ==================================================
// W06: NO SCANS AFTER SHUTDOWN
// ==================================================

test("W06: Stopped worker performs no further scans", async () => {

    const { pool, state } = createMockPool();

    const worker = startReservationExpiryWorker(
        pool,
        { intervalMs: 1000 }
    );

    try {

        await waitFor(() => state.calls === 1);

        await waitFor(
            () => !worker.getStatus().processing
        );

        await worker.stop();

        const callsAtShutdown = state.calls;

        await sleep(1250);

        assert.equal(
            state.calls,
            callsAtShutdown
        );

        assert.equal(
            worker.getStatus().running,
            false
        );

    } finally {

        await worker.stop();
    }
});

// ==================================================
// W07: RECOVER FROM DATABASE FAILURE
// ==================================================

test("W07: Worker recovers after database failure", async () => {

    const { pool, state } = createMockPool(
        async callNumber => {

            if (callNumber === 1) {

                const error = new Error(
                    "Synthetic database failure"
                );

                error.code = "ECONNREFUSED";

                throw error;
            }

            return { rows: [] };
        }
    );

    const worker = startReservationExpiryWorker(
        pool,
        { intervalMs: 1000 }
    );

    try {

        await waitFor(() => state.calls >= 2);

        await waitFor(
            () => !worker.getStatus().processing
        );

        assert.equal(state.maxActive, 1);

        assert.equal(
            worker.getStatus().running,
            true
        );

    } finally {

        await worker.stop();
    }
});

// ==================================================
// W08: REPEATED SHUTDOWN
// ==================================================

test("W08: Repeated shutdown is safe", async () => {

    const { pool } = createMockPool();

    const worker = startReservationExpiryWorker(
        pool,
        { intervalMs: 1000 }
    );

    await Promise.all([
        worker.stop(),
        worker.stop(),
        worker.stop()
    ]);

    await worker.stop();

    assert.equal(
        worker.getStatus().running,
        false
    );

    assert.equal(
        worker.getStatus().processing,
        false
    );
});

// ==================================================
// W09: CONFIGURATION FORWARDING
// ==================================================

test("W09: Configured batch size reaches database query", async () => {

    const { pool, state } = createMockPool();

    const worker = startReservationExpiryWorker(
        pool,
        {
            intervalMs: 2000,
            batchSize: 25
        }
    );

    try {

        await waitFor(() => state.calls === 1);

        assert.deepEqual(
            state.parameters[0],
            [25]
        );

        const status = worker.getStatus();

        assert.equal(status.intervalMs, 2000);
        assert.equal(status.batchSize, 25);

    } finally {

        await worker.stop();
    }
});