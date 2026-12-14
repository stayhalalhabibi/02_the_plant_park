
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
    RECOVERY_DATABASE,
    ReconciliationDbSafetyError,
    validateReconciliationEnvironment,
    buildReconciliationPoolConfig,
    assertReconciliationDatabaseIdentity,
    verifyReconciliationConnection,
    createReconciliationPool
} = require("../utils/reconciliationDbSafety");


// ==================================================
// 1. SYNTHETIC TEST FIXTURES
// ==================================================

function makeEnvironment(overrides = {}) {

    return {

        NODE_ENV: "test",

        RUN_RECONCILIATION_INTEGRATION: "yes",

        RUN_REAL_INTEGRATION: "no",

        RUN_BOUNDARY_INTEGRATION: "no",

        RUN_FULFILLMENT_INTEGRATION: "no",

        RECONCILIATION_DB_PASSWORD:
            "synthetic_test_password",

        ...overrides
    };
}


function makeIdentity(overrides = {}) {

    return {

        database_name:
            "plant_park_fulfillment_recovery_test",

        server_address: "127.0.0.1",

        server_port: 5432,

        session_user_name: "postgres",

        current_user_name: "postgres",

        server_version_num: "180004",

        transaction_read_only: "off",

        search_path: "public",

        ...overrides
    };
}


function assertSafetyError(operation, code) {

    assert.throws(operation, error => {

        assert.equal(
            error instanceof ReconciliationDbSafetyError,
            true
        );

        assert.equal(error.code, code);

        return true;
    });
}


// ==================================================
// 2. ENVIRONMENT VALIDATION
// ==================================================

test("DS01: accepts valid recovery environment", () => {

    assert.equal(

        validateReconciliationEnvironment(
            makeEnvironment()
        ),

        true
    );
});


test("DS02: rejects production environment", () => {

    assertSafetyError(

        () => validateReconciliationEnvironment(
            makeEnvironment({
                NODE_ENV: "production"
            })
        ),

        "INVALID_NODE_ENV"
    );
});


test("DS03: rejects development environment", () => {

    assertSafetyError(

        () => validateReconciliationEnvironment(
            makeEnvironment({
                NODE_ENV: "development"
            })
        ),

        "INVALID_NODE_ENV"
    );
});


test("DS04: requires explicit recovery approval", () => {

    for (const value of [undefined, "", "no", "true"]) {

        assertSafetyError(

            () => validateReconciliationEnvironment(
                makeEnvironment({
                    RUN_RECONCILIATION_INTEGRATION: value
                })
            ),

            "RECONCILIATION_NOT_ENABLED"
        );
    }
});


test("DS05: rejects overlapping real integration", () => {

    assertSafetyError(

        () => validateReconciliationEnvironment(
            makeEnvironment({
                RUN_REAL_INTEGRATION: "yes"
            })
        ),

        "CONFLICTING_INTEGRATION_MODE"
    );
});


test("DS06: rejects overlapping boundary integration", () => {

    assertSafetyError(

        () => validateReconciliationEnvironment(
            makeEnvironment({
                RUN_BOUNDARY_INTEGRATION: "yes"
            })
        ),

        "CONFLICTING_INTEGRATION_MODE"
    );
});


test("DS07: rejects overlapping fulfillment integration", () => {

    assertSafetyError(

        () => validateReconciliationEnvironment(
            makeEnvironment({
                RUN_FULFILLMENT_INTEGRATION: "yes"
            })
        ),

        "CONFLICTING_INTEGRATION_MODE"
    );
});


test("DS08: requires explicit disabling of other modes", () => {

    const modes = [

        "RUN_REAL_INTEGRATION",

        "RUN_BOUNDARY_INTEGRATION",

        "RUN_FULFILLMENT_INTEGRATION"
    ];

    for (const mode of modes) {

        assertSafetyError(

            () => validateReconciliationEnvironment(
                makeEnvironment({
                    [mode]: undefined
                })
            ),

            "CONFLICTING_INTEGRATION_MODE"
        );
    }
});


test("DS09: rejects external database URL", () => {

    assertSafetyError(

        () => validateReconciliationEnvironment(
            makeEnvironment({
                DATABASE_URL:
                    "postgresql://example.invalid/database"
            })
        ),

        "DATABASE_URL_FORBIDDEN"
    );
});


test("DS10: accepts absent or empty database URL", () => {

    for (const value of [undefined, ""]) {

        assert.equal(

            validateReconciliationEnvironment(
                makeEnvironment({
                    DATABASE_URL: value
                })
            ),

            true
        );
    }
});


test("DS11: rejects missing recovery password", () => {

    assertSafetyError(

        () => validateReconciliationEnvironment(
            makeEnvironment({
                RECONCILIATION_DB_PASSWORD: undefined
            })
        ),

        "RECOVERY_PASSWORD_REQUIRED"
    );
});


test("DS12: rejects empty or invalid passwords", () => {

    for (const value of ["", "   ", null, 123]) {

        assertSafetyError(

            () => validateReconciliationEnvironment(
                makeEnvironment({
                    RECONCILIATION_DB_PASSWORD: value
                })
            ),

            "RECOVERY_PASSWORD_REQUIRED"
        );
    }
});


// ==================================================
// 3. FIXED CONNECTION CONFIGURATION
// ==================================================

test("DS13: builds exact recovery configuration", () => {

    const config = buildReconciliationPoolConfig(
        makeEnvironment()
    );

    assert.equal(config.host, "127.0.0.1");

    assert.equal(config.port, 5432);

    assert.equal(
        config.database,
        "plant_park_fulfillment_recovery_test"
    );

    assert.equal(config.user, "postgres");

    assert.equal(config.ssl, false);

    assert.equal(config.max, 5);

    assert.equal(config.connectionTimeoutMillis, 5000);

    assert.equal(config.idleTimeoutMillis, 10000);

    assert.equal(config.statement_timeout, 30000);

    assert.equal(config.options, "-c search_path=public");

    assert.equal(
        config.password,
        "synthetic_test_password"
    );
});


test("DS14: ignores alternative database configuration", () => {

    const config = buildReconciliationPoolConfig(

        makeEnvironment({

            PGHOST: "example.invalid",

            PGPORT: "9999",

            PGDATABASE: "plant_park",

            PGUSER: "another_user",

            PGPASSWORD: "another_password",

            DB_HOST: "example.invalid",

            DB_NAME: "plant_park",

            DB_PORT: "9999"
        })
    );

    assert.equal(config.host, RECOVERY_DATABASE.host);

    assert.equal(config.port, RECOVERY_DATABASE.port);

    assert.equal(config.database, RECOVERY_DATABASE.database);

    assert.equal(config.user, RECOVERY_DATABASE.user);

    assert.equal(
        config.password,
        "synthetic_test_password"
    );
});


test("DS15: freezes database configuration", () => {

    const config = buildReconciliationPoolConfig(
        makeEnvironment()
    );

    assert.equal(Object.isFrozen(config), true);

    assert.equal(
        Object.isFrozen(RECOVERY_DATABASE),
        true
    );

    assert.throws(() => {

        config.database = "plant_park";

    }, TypeError);

    assert.throws(() => {

        RECOVERY_DATABASE.database = "plant_park";

    }, TypeError);
});


// ==================================================
// 4. DATABASE IDENTITY VALIDATION
// ==================================================

test("DS16: accepts exact database identity", () => {

    assert.equal(

        assertReconciliationDatabaseIdentity(
            makeIdentity()
        ),

        true
    );
});


test("DS17: rejects main application database", () => {

    assertSafetyError(

        () => assertReconciliationDatabaseIdentity(
            makeIdentity({
                database_name: "plant_park"
            })
        ),

        "UNSAFE_DATABASE_NAME"
    );
});


test("DS18: rejects other integration databases", () => {

    const databases = [

        "plant_park_integration_test",

        "plant_park_boundary_test",

        "plant_park_fulfillment_test",

        "postgres",

        "template1"
    ];

    for (const database of databases) {

        assertSafetyError(

            () => assertReconciliationDatabaseIdentity(
                makeIdentity({
                    database_name: database
                })
            ),

            "UNSAFE_DATABASE_NAME"
        );
    }
});


test("DS19: rejects unexpected database host", () => {

    for (const host of ["192.0.2.1", "::1", null]) {

        assertSafetyError(

            () => assertReconciliationDatabaseIdentity(
                makeIdentity({
                    server_address: host
                })
            ),

            "UNSAFE_DATABASE_HOST"
        );
    }
});


test("DS20: rejects unexpected database port", () => {

    assertSafetyError(

        () => assertReconciliationDatabaseIdentity(
            makeIdentity({
                server_port: 5433
            })
        ),

        "UNSAFE_DATABASE_PORT"
    );
});


test("DS21: rejects unexpected session user", () => {

    assertSafetyError(

        () => assertReconciliationDatabaseIdentity(
            makeIdentity({
                session_user_name: "another_user"
            })
        ),

        "UNSAFE_DATABASE_USER"
    );
});


test("DS22: rejects unexpected effective user", () => {

    assertSafetyError(

        () => assertReconciliationDatabaseIdentity(
            makeIdentity({
                current_user_name: "another_user"
            })
        ),

        "UNSAFE_DATABASE_USER"
    );
});


test("DS23: rejects unexpected PostgreSQL version", () => {

    const versions = [

        "170004",

        "190000",

        "invalid",

        undefined,

        null
    ];

    for (const version of versions) {

        assertSafetyError(

            () => assertReconciliationDatabaseIdentity(
                makeIdentity({
                    server_version_num: version
                })
            ),

            "UNSAFE_POSTGRES_VERSION"
        );
    }
});


test("DS24: accepts PostgreSQL 18 minor releases", () => {

    for (const version of ["180000", "180004", "180099"]) {

        assert.equal(

            assertReconciliationDatabaseIdentity(
                makeIdentity({
                    server_version_num: version
                })
            ),

            true
        );
    }
});


test("DS25: rejects read-only database", () => {

    assertSafetyError(

        () => assertReconciliationDatabaseIdentity(
            makeIdentity({
                transaction_read_only: "on"
            })
        ),

        "DATABASE_READ_ONLY"
    );
});


test("DS26: rejects unexpected search path", () => {

    const paths = [

        "private",

        "public, private",

        '"$user", public',

        ""
    ];

    for (const path of paths) {

        assertSafetyError(

            () => assertReconciliationDatabaseIdentity(
                makeIdentity({
                    search_path: path
                })
            ),

            "UNSAFE_SEARCH_PATH"
        );
    }
});


test("DS27: rejects malformed database identity", () => {

    for (const row of [null, undefined, [], "invalid"]) {

        assertSafetyError(

            () => assertReconciliationDatabaseIdentity(row),

            "INVALID_DATABASE_IDENTITY"
        );
    }
});


// ==================================================
// 5. CONNECTION VERIFICATION
// ==================================================

test("DS28: verifies connection using identity query", async () => {

    let queryCount = 0;

    const client = {

        async query(sql) {

            queryCount++;

            assert.match(sql, /current_database\(\)/);

            assert.match(sql, /inet_server_addr\(\)/);

            assert.match(sql, /inet_server_port\(\)/);

            assert.match(sql, /session_user/);

            assert.match(sql, /current_user/);

            assert.match(sql, /server_version_num/);

            assert.match(sql, /transaction_read_only/);

            assert.match(sql, /search_path/);

            return {
                rows: [makeIdentity()]
            };
        }
    };

    const identity =
        await verifyReconciliationConnection(client);

    assert.equal(queryCount, 1);

    assert.equal(
        identity.database,
        RECOVERY_DATABASE.database
    );

    assert.equal(identity.host, "127.0.0.1");

    assert.equal(identity.port, 5432);

    assert.equal(identity.user, "postgres");

    assert.equal(identity.serverVersion, 180004);

    assert.equal(Object.isFrozen(identity), true);
});


test("DS29: rejects invalid database clients", async () => {

    for (const client of [null, undefined, {}, []]) {

        await assert.rejects(

            () => verifyReconciliationConnection(client),

            {
                code: "INVALID_DATABASE_CLIENT"
            }
        );
    }
});


test("DS30: rejects malformed identity query results", async () => {

    const results = [

        null,

        {},

        { rows: null },

        { rows: [] },

        {
            rows: [
                makeIdentity(),
                makeIdentity()
            ]
        }
    ];

    for (const result of results) {

        const client = {

            async query() {
                return result;
            }
        };

        await assert.rejects(

            () => verifyReconciliationConnection(client),

            {
                code: "INVALID_DATABASE_IDENTITY"
            }
        );
    }
});


test("DS31: rejects actual unexpected database identity", async () => {

    const client = {

        async query() {

            return {

                rows: [

                    makeIdentity({
                        database_name: "plant_park"
                    })
                ]
            };
        }
    };

    await assert.rejects(

        () => verifyReconciliationConnection(client),

        {
            code: "UNSAFE_DATABASE_NAME"
        }
    );
});


test("DS32: propagates identity query failure", async () => {

    const failure = new Error(
        "SYNTHETIC_DATABASE_FAILURE"
    );

    const client = {

        async query() {
            throw failure;
        }
    };

    await assert.rejects(

        () => verifyReconciliationConnection(client),

        error => error === failure
    );
});


// ==================================================
// 6. GUARDED POOL TESTING
// ==================================================

async function withTestEnvironment(overrides, operation) {

    const environment = makeEnvironment(overrides);

    const keys = [

        ...new Set([

            ...Object.keys(environment),

            "DATABASE_URL"
        ])
    ];

    const previous = new Map();

    for (const key of keys) {

        previous.set(key, process.env[key]);

        if (environment[key] === undefined) {

            delete process.env[key];

        } else {

            process.env[key] = environment[key];
        }
    }

    try {

        return await operation();

    } finally {

        for (const [key, value] of previous) {

            if (value === undefined) {

                delete process.env[key];

            } else {

                process.env[key] = value;
            }
        }
    }
}


test("DS33: rejects unsafe pool creation", async () => {

    await withTestEnvironment(

        {
            NODE_ENV: "production"
        },

        async () => {

            assertSafetyError(

                () => createReconciliationPool(),

                "INVALID_NODE_ENV"
            );
        }
    );
});


test("DS34: prohibits direct pool queries", async () => {

    await withTestEnvironment(

        {},

        async () => {

            const pool = createReconciliationPool();

            try {

                assert.equal(
                    Object.isFrozen(pool),
                    true
                );

                await assert.rejects(

                    () => pool.query("SELECT 1"),

                    {
                        code:
                            "DIRECT_POOL_QUERY_FORBIDDEN"
                    }
                );

            } finally {

                await pool.end();
            }
        }
    );
});


test("DS35: revalidates environment before connection", async () => {

    await withTestEnvironment(

        {},

        async () => {

            const pool = createReconciliationPool();

            try {

                process.env.RUN_RECONCILIATION_INTEGRATION =
                    "no";

                await assert.rejects(

                    () => pool.connect(),

                    {
                        code:
                            "RECONCILIATION_NOT_ENABLED"
                    }
                );

            } finally {

                await pool.end();
            }
        }
    );
});
