"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {

    DATABASE_NAME,

    DATABASE_HOST,

    DATABASE_PORT,

    DATABASE_USER,

    validateBoundaryEnvironment,

    verifyBoundaryDatabase

} = require("../utils/boundaryDbSafety");

// ==================================================
// 1. SYNTHETIC ENVIRONMENT
// ==================================================

function validEnvironment() {

    return {

        NODE_ENV: "test",

        RUN_BOUNDARY_INTEGRATION: "yes",

        RUN_REAL_INTEGRATION: "no",

        RUN_FULFILLMENT_INTEGRATION: "no",

        BOUNDARY_DB_PASSWORD: "synthetic-test-password"

    };
}

// ==================================================
// 2. SYNTHETIC DATABASE IDENTITY
// ==================================================

function validIdentity() {

    return {

        database_name: "plant_park_boundary_test",

        host: "127.0.0.1",

        port: 5432,

        session_user: "postgres",

        current_user: "postgres"

    };
}

function mockClient(identity, rowCount = 1) {

    return {

        async query() {

            return {

                rowCount,

                rows: rowCount === 1
                    ? [identity]
                    : []

            };
        }
    };
}

// ==================================================
// 3. CONFIGURATION TEST
// ==================================================

test("B01: Fixed database configuration", () => {

    assert.equal(
        DATABASE_NAME,
        "plant_park_boundary_test"
    );

    assert.equal(DATABASE_HOST, "127.0.0.1");

    assert.equal(DATABASE_PORT, 5432);

    assert.equal(DATABASE_USER, "postgres");
});

// ==================================================
// 4. VALID ENVIRONMENT
// ==================================================

test("B02: Valid environment accepted", () => {

    assert.equal(
        validateBoundaryEnvironment(validEnvironment()),
        true
    );
});

// ==================================================
// 5. INVALID ENVIRONMENTS
// ==================================================

const invalidEnvironments = [

    ["NODE_ENV", "production", "UNSAFE_NODE_ENV"],

    ["NODE_ENV", "development", "UNSAFE_NODE_ENV"],

    ["NODE_ENV", undefined, "UNSAFE_NODE_ENV"],

    [
        "RUN_BOUNDARY_INTEGRATION",
        "no",
        "BOUNDARY_TEST_DISABLED"
    ],

    [
        "RUN_BOUNDARY_INTEGRATION",
        undefined,
        "BOUNDARY_TEST_DISABLED"
    ],

    [
        "RUN_REAL_INTEGRATION",
        "yes",
        "OTHER_INTEGRATION_ENABLED"
    ],

    [
        "RUN_REAL_INTEGRATION",
        undefined,
        "OTHER_INTEGRATION_ENABLED"
    ],

    [
        "RUN_FULFILLMENT_INTEGRATION",
        "yes",
        "FULFILLMENT_INTEGRATION_ENABLED"
    ],

    [
        "RUN_FULFILLMENT_INTEGRATION",
        undefined,
        "FULFILLMENT_INTEGRATION_ENABLED"
    ],

    [
        "DATABASE_URL",
        "postgresql://example.test/db",
        "DATABASE_URL_FORBIDDEN"
    ],

    [
        "DATABASE_URL",
        "",
        "DATABASE_URL_FORBIDDEN"
    ],

    [
        "BOUNDARY_DB_PASSWORD",
        "",
        "MISSING_BOUNDARY_PASSWORD"
    ],

    [
        "BOUNDARY_DB_PASSWORD",
        undefined,
        "MISSING_BOUNDARY_PASSWORD"
    ],

    [
        "BOUNDARY_DB_PASSWORD",
        12345,
        "MISSING_BOUNDARY_PASSWORD"
    ]

];

for (const [key, value, code] of invalidEnvironments) {

    test(`Reject ${key}=${String(value)}`, () => {

        const env = validEnvironment();

        env[key] = value;

        assert.throws(

            () => validateBoundaryEnvironment(env),

            { code }

        );
    });
}

// ==================================================
// 6. VALID DATABASE IDENTITY
// ==================================================

test("Valid database identity accepted", async () => {

    const identity = validIdentity();

    const result = await verifyBoundaryDatabase(
        mockClient(identity)
    );

    assert.deepEqual(result, identity);
});

// ==================================================
// 7. INVALID DATABASE IDENTITIES
// ==================================================

const invalidIdentities = [

    ["database_name", "plant_park"],

    ["database_name", "plant_park_integration_test"],

    ["database_name", "plant_park_fulfillment_test"],

    ["database_name", "postgres"],

    ["database_name", "plant_park_jwxf"],

    ["host", "192.168.1.10"],

    ["host", "::1"],

    ["host", null],

    ["port", 5433],

    ["port", null],

    ["session_user", "unexpected_user"],

    ["current_user", "unexpected_user"]

];

for (const [key, value] of invalidIdentities) {

    test(`Reject database identity ${key}=${value}`, async () => {

        const identity = validIdentity();

        identity[key] = value;

        await assert.rejects(

            () => verifyBoundaryDatabase(
                mockClient(identity)
            ),

            {
                code: "UNSAFE_DATABASE_IDENTITY"
            }

        );
    });
}

// ==================================================
// 8. MISSING DATABASE IDENTITY
// ==================================================

test("Reject missing database identity", async () => {

    await assert.rejects(

        () => verifyBoundaryDatabase(
            mockClient(null, 0)
        ),

        {
            code: "INVALID_DATABASE_IDENTITY"
        }

    );
});