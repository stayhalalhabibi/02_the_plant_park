"use strict";

// ==================================================
// THE PLANT PARK
// Fulfillment Database Safety Tests
// MOCK CONNECTIONS ONLY
// ==================================================

const test = require("node:test");
const assert = require("node:assert/strict");

const {

    DATABASE_IDENTITY,

    FulfillmentSafetyError,

    validateEnvironment,

    buildPoolConfig,

    verifyFulfillmentDatabase,

    createGuardedPool

} = require("../utils/fulfillmentDbSafety");

// ==================================================
// 1. SYNTHETIC FIXTURES
// ==================================================

function validEnvironment(overrides = {}) {

    return {

        NODE_ENV: "test",

        RUN_FULFILLMENT_INTEGRATION: "yes",

        FULFILLMENT_DB_PASSWORD:
            "synthetic-test-password",

        ...overrides
    };
}

function validIdentity(overrides = {}) {

    return {

        database_name:
            "plant_park_fulfillment_test",

        server_host: "127.0.0.1",

        server_port: 5432,

        session_username: "postgres",

        effective_username: "postgres",

        server_version: 180004,

        read_only: "off",

        ...overrides
    };
}

function mockClient(identity = validIdentity()) {

    const queries = [];

    const releases = [];

    return {

        queries,

        releases,

        async query(sql) {

            queries.push(sql);

            return {
                rows: [identity]
            };
        },

        release(error) {

            releases.push(error);
        }
    };
}

async function withTestEnvironment(operation) {

    const keys = [

        "NODE_ENV",

        "RUN_FULFILLMENT_INTEGRATION",

        "FULFILLMENT_DB_PASSWORD",

        "DATABASE_URL"
    ];

    const previous = Object.fromEntries(

        keys.map(
            key => [key, process.env[key]]
        )
    );

    try {

        process.env.NODE_ENV = "test";

        process.env.RUN_FULFILLMENT_INTEGRATION =
            "yes";

        process.env.FULFILLMENT_DB_PASSWORD =
            "synthetic-test-password";

        delete process.env.DATABASE_URL;

        return await operation();

    } finally {

        for (const key of keys) {

            if (previous[key] === undefined) {

                delete process.env[key];

            } else {

                process.env[key] = previous[key];
            }
        }
    }
}

// ==================================================
// 2. ENVIRONMENT VALIDATION
// ==================================================

test("Accept valid test environment", () => {

    assert.equal(
        validateEnvironment(validEnvironment()),
        true
    );
});

for (const value of [

    "production",
    "development",
    "",
    "TEST",
    undefined,
    null

]) {

    test(
        `Reject unsafe NODE_ENV: ${value}`,
        () => {

            assert.throws(

                () => validateEnvironment(
                    validEnvironment({
                        NODE_ENV: value
                    })
                ),

                { code: "UNSAFE_NODE_ENV" }
            );
        }
    );
}

for (const value of [

    "no",
    "true",
    "1",
    "YES",
    "",
    undefined,
    null

]) {

    test(
        `Reject missing authorization: ${value}`,
        () => {

            assert.throws(

                () => validateEnvironment(
                    validEnvironment({
                        RUN_FULFILLMENT_INTEGRATION:
                            value
                    })
                ),

                { code: "TEST_NOT_AUTHORIZED" }
            );
        }
    );
}

for (const value of [

    "postgresql://example.test/database",

    "postgres://localhost/plant_park",

    "postgres://127.0.0.1/plant_park_fulfillment_test",

    " ",

    null

]) {

    test(
        `Reject DATABASE_URL: ${value}`,
        () => {

            assert.throws(

                () => validateEnvironment(
                    validEnvironment({
                        DATABASE_URL: value
                    })
                ),

                { code: "DATABASE_URL_PROHIBITED" }
            );
        }
    );
}

for (const value of [

    undefined,
    null,
    "",
    " ",
    123,
    false

]) {

    test(
        `Reject missing password: ${value}`,
        () => {

            assert.throws(

                () => validateEnvironment(
                    validEnvironment({
                        FULFILLMENT_DB_PASSWORD:
                            value
                    })
                ),

                { code: "TEST_PASSWORD_REQUIRED" }
            );
        }
    );
}

for (const value of [

    null,
    [],
    "invalid",
    123

]) {

    test(
        `Reject invalid environment: ${String(value)}`,
        () => {

            assert.throws(

                () => validateEnvironment(value),

                { code: "INVALID_ENVIRONMENT" }
            );
        }
    );
}

// ==================================================
// 3. FIXED POOL CONFIGURATION
// ==================================================

test("Build exact local connection configuration", () => {

    const config = buildPoolConfig(
        validEnvironment()
    );

    assert.equal(config.host, "127.0.0.1");

    assert.equal(config.port, 5432);

    assert.equal(
        config.database,
        "plant_park_fulfillment_test"
    );

    assert.equal(config.user, "postgres");

    assert.equal(config.ssl, false);

    assert.equal(config.max, 5);

    assert.equal(
        config.connectionTimeoutMillis,
        5000
    );
});

test("Ignore unsafe host and database overrides", () => {

    const config = buildPoolConfig(

        validEnvironment({

            DB_HOST: "remote.example.test",

            DB_PORT: "6543",

            DB_NAME: "plant_park",

            DB_USER: "remote_user",

            PGHOST: "remote.example.test",

            PGPORT: "6543",

            PGDATABASE: "production",

            PGUSER: "remote_user",

            PGSSLMODE: "require"
        })
    );

    assert.equal(config.host, "127.0.0.1");

    assert.equal(config.port, 5432);

    assert.equal(
        config.database,
        "plant_park_fulfillment_test"
    );

    assert.equal(config.user, "postgres");

    assert.equal(config.ssl, false);
});

test("Pool configuration is immutable", () => {

    const config = buildPoolConfig(
        validEnvironment()
    );

    assert.ok(Object.isFrozen(config));

    assert.throws(() => {

        config.database = "plant_park";

    }, TypeError);
});

test("Database identity is immutable", () => {

    assert.ok(
        Object.isFrozen(DATABASE_IDENTITY)
    );

    assert.throws(() => {

        DATABASE_IDENTITY.host =
            "remote.example.test";

    }, TypeError);
});

// ==================================================
// 4. ACTUAL CONNECTION IDENTITY
// ==================================================

test("Accept exact fulfillment database identity", async () => {

    const client = mockClient();

    const identity =
        await verifyFulfillmentDatabase(client);

    assert.equal(

        identity.database_name,

        "plant_park_fulfillment_test"
    );

    assert.equal(client.queries.length, 1);

    assert.ok(Object.isFrozen(identity));
});

const identityCases = [

    [
        "database_name",
        "plant_park",
        "UNSAFE_DATABASE_NAME"
    ],

    [
        "database_name",
        "plant_park_integration_test",
        "UNSAFE_DATABASE_NAME"
    ],

    [
        "database_name",
        "plant_park_jwxf",
        "UNSAFE_DATABASE_NAME"
    ],

    [
        "database_name",
        null,
        "UNSAFE_DATABASE_NAME"
    ],

    [
        "server_host",
        "192.168.1.10",
        "UNSAFE_DATABASE_HOST"
    ],

    [
        "server_host",
        "::1",
        "UNSAFE_DATABASE_HOST"
    ],

    [
        "server_host",
        null,
        "UNSAFE_DATABASE_HOST"
    ],

    [
        "server_port",
        6543,
        "UNSAFE_DATABASE_PORT"
    ],

    [
        "server_port",
        "5432",
        "UNSAFE_DATABASE_PORT"
    ],

    [
        "session_username",
        "remote_user",
        "UNSAFE_DATABASE_USER"
    ],

    [
        "effective_username",
        "remote_user",
        "UNSAFE_DATABASE_USER"
    ],

    [
        "server_version",
        170000,
        "UNSAFE_DATABASE_VERSION"
    ],

    [
        "server_version",
        190000,
        "UNSAFE_DATABASE_VERSION"
    ],

    [
        "server_version",
        "180004",
        "UNSAFE_DATABASE_VERSION"
    ],

    [
        "server_version",
        null,
        "UNSAFE_DATABASE_VERSION"
    ],

    [
        "read_only",
        "on",
        "DATABASE_READ_ONLY"
    ],

    [
        "read_only",
        null,
        "DATABASE_READ_ONLY"
    ]
];

for (const [field, value, code] of identityCases) {

    test(
        `Reject unsafe identity ${field}=${value}`,
        async () => {

            const client = mockClient(

                validIdentity({
                    [field]: value
                })
            );

            await assert.rejects(

                () => verifyFulfillmentDatabase(
                    client
                ),

                { code }
            );
        }
    );
}

for (const result of [

    null,
    {},
    { rows: [] },
    { rows: [null] },
    { rows: [{}, {}] }

]) {

    test(
        `Reject malformed identity response ${JSON.stringify(result)}`,
        async () => {

            await assert.rejects(

                () => verifyFulfillmentDatabase({

                    async query() {

                        return result;
                    }
                }),

                { code: "INVALID_DATABASE_IDENTITY" }
            );
        }
    );
}

test("Reject invalid database client", async () => {

    await assert.rejects(

        () => verifyFulfillmentDatabase(null),

        { code: "INVALID_DATABASE_CLIENT" }
    );
});

// ==================================================
// 5. GUARDED POOL BEHAVIOR
// ==================================================

test("Guarded pool returns verified connection", async () => {

    await withTestEnvironment(async () => {

        const client = mockClient();

        const guarded = createGuardedPool({

            async connect() {

                return client;
            },

            async end() {}
        });

        const connection = await guarded.connect();

        assert.equal(connection, client);

        assert.equal(client.queries.length, 1);

        assert.equal(client.releases.length, 0);

        connection.release();

        assert.equal(client.releases.length, 1);
    });
});

test("Unsafe connection is discarded", async () => {

    await withTestEnvironment(async () => {

        const client = mockClient(

            validIdentity({

                database_name: "plant_park"
            })
        );

        const guarded = createGuardedPool({

            async connect() {

                return client;
            },

            async end() {}
        });

        await assert.rejects(

            () => guarded.connect(),

            { code: "UNSAFE_DATABASE_NAME" }
        );

        assert.equal(client.releases.length, 1);

        assert.ok(

            client.releases[0]
                instanceof FulfillmentSafetyError
        );
    });
});

test("Database identity query failure discards connection", async () => {

    await withTestEnvironment(async () => {

        const releases = [];

        const failure = new Error(
            "SYNTHETIC_QUERY_FAILURE"
        );

        const guarded = createGuardedPool({

            async connect() {

                return {

                    async query() {

                        throw failure;
                    },

                    release(error) {

                        releases.push(error);
                    }
                };
            },

            async end() {}
        });

        await assert.rejects(

            () => guarded.connect(),

            failure
        );

        assert.deepEqual(
            releases,
            [failure]
        );
    });
});

test("Connection failure propagates safely", async () => {

    await withTestEnvironment(async () => {

        const guarded = createGuardedPool({

            async connect() {

                throw new Error(
                    "SYNTHETIC_CONNECTION_FAILURE"
                );
            },

            async end() {}
        });

        await assert.rejects(

            () => guarded.connect(),

            {
                message:
                    "SYNTHETIC_CONNECTION_FAILURE"
            }
        );
    });
});

test("Reject direct pool queries", async () => {

    const guarded = createGuardedPool({

        async connect() {

            assert.fail("Unexpected connection");
        },

        async end() {}
    });

    await assert.rejects(

        () => guarded.query("SELECT 1"),

        { code: "DIRECT_QUERY_PROHIBITED" }
    );
});

test("Guarded pool supports safe shutdown", async () => {

    let shutdowns = 0;

    const guarded = createGuardedPool({

        async connect() {

            assert.fail("Unexpected connection");
        },

        async end() {

            shutdowns++;
        }
    });

    await guarded.end();

    assert.equal(shutdowns, 1);
});

test("Guarded pool checks environment before connecting", async () => {

    await withTestEnvironment(async () => {

        process.env.NODE_ENV = "production";

        let connections = 0;

        const guarded = createGuardedPool({

            async connect() {

                connections++;

                return mockClient();
            },

            async end() {}
        });

        await assert.rejects(

            () => guarded.connect(),

            { code: "UNSAFE_NODE_ENV" }
        );

        assert.equal(connections, 0);
    });
});

test("Reject invalid database pool", () => {

    assert.throws(

        () => createGuardedPool(null),

        { code: "INVALID_DATABASE_POOL" }
    );
});

test("Guarded pool is immutable", () => {

    const guarded = createGuardedPool({

        async connect() {},

        async end() {}
    });

    assert.ok(Object.isFrozen(guarded));
});

// ==================================================
// END OF SAFETY TESTS
// ==================================================