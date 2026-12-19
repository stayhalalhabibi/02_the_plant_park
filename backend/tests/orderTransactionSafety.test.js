"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");

const {
    runTransaction,
    UncertainCommitError,
    isUncertainCommitError
} = require("../utils/orderLifecycle");

// ======================================================
// 1. TRANSACTION MOCK DATABASE
// ======================================================

function createDatabase(commitResponse) {

    const queries = [];
    const releases = [];

    const client = {

        async query(sql) {

            const normalized = sql
                .replace(/\s+/g, " ")
                .trim();

            queries.push(normalized);

            if (normalized === "COMMIT") {
                return commitResponse;
            }

            return {
                rows: [],
                rowCount: 0
            };
        },

        release(discard) {

            releases.push(discard);
        }
    };

    return {
        queries,
        releases,

        pool: {
            async connect() {
                return client;
            }
        }
    };
}

// ======================================================
// 2. EXPECTED TRANSACTION COMMANDS
// ======================================================

const EXPECTED_QUERIES = [
    "BEGIN ISOLATION LEVEL READ COMMITTED",
    "SET LOCAL lock_timeout = '5s'",
    "SET LOCAL statement_timeout = '15s'",
    "COMMIT"
];

// ======================================================
// 3. CONFIRMED COMMIT
// ======================================================

test("TS01: accepts confirmed COMMIT", async () => {

    const db = createDatabase({
        command: "COMMIT",
        rows: [],
        rowCount: null
    });

    let operationCount = 0;

    const result = await runTransaction(
        db.pool,
        async () => {

            operationCount++;

            return {
                success: true
            };
        }
    );

    assert.deepEqual(result, {
        success: true
    });

    assert.equal(operationCount, 1);

    assert.deepEqual(
        db.queries,
        EXPECTED_QUERIES
    );

    assert.deepEqual(db.releases, [false]);
});

// ======================================================
// 4. INVALID COMMIT ACKNOWLEDGMENTS
// ======================================================

const invalidCommitResponses = [

    {
        name: "undefined response",
        response: undefined
    },

    {
        name: "null response",
        response: null
    },

    {
        name: "empty response",
        response: {}
    },

    {
        name: "missing command property",
        response: {
            rows: [],
            rowCount: 0
        }
    },

    {
        name: "null command",
        response: {
            command: null
        }
    },

    {
        name: "empty command",
        response: {
            command: ""
        }
    },

    {
        name: "ROLLBACK command",
        response: {
            command: "ROLLBACK"
        }
    },

    {
        name: "unexpected command",
        response: {
            command: "SELECT"
        }
    },

    {
        name: "incorrect command type",
        response: {
            command: true
        }
    }
];

// ======================================================
// 5. UNCERTAIN COMMIT SAFETY TESTS
// ======================================================

for (const [index, scenario] of
    invalidCommitResponses.entries()) {

    const testId = `TS${String(index + 2).padStart(2, "0")}`;

    test(
        `${testId}: rejects ${scenario.name}`,
        async () => {

            const db = createDatabase(
                scenario.response
            );

            let operationCount = 0;

            await assert.rejects(

                runTransaction(
                    db.pool,
                    async () => {

                        operationCount++;

                        return {
                            success: true
                        };
                    }
                ),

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

                    assert.ok(
                        error.cause instanceof Error
                    );

                    assert.equal(
                        error.cause.message,
                        "Database COMMIT was not confirmed."
                    );

                    return true;
                }
            );

            // Never repeat the financial operation.

            assert.equal(operationCount, 1);

            // Never explicitly roll back an uncertain COMMIT.

            assert.deepEqual(
                db.queries,
                EXPECTED_QUERIES
            );

            assert.equal(
                db.queries.includes("ROLLBACK"),
                false
            );

            // Discard the uncertain connection exactly once.

            assert.deepEqual(
                db.releases,
                [true]
            );
        }
    );
}

// ======================================================
// END OF TRANSACTION SAFETY TESTS
// ======================================================