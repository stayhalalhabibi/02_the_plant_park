
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");

const {
    validateTestConfig,
    verifyTestDatabase
} = require("../utils/integrationDbSafety");

process.env.NODE_ENV = "test";
delete process.env.DATABASE_URL;

const validConfig = {
    host: "localhost",
    port: 5432,
    database: "plant_park_integration_test"
};

test("accepts valid local integration configuration", () => {
    assert.equal(
        validateTestConfig(validConfig),
        true
    );
});

for (const host of ["127.0.0.1", "::1"]) {
    test(`accepts loopback host ${host}`, () => {
        assert.equal(
            validateTestConfig({
                ...validConfig,
                host
            }),
            true
        );
    });
}

for (const database of [
    "plant_park",
    "plant_park_jwxf",
    "postgres",
    "",
    undefined
]) {
    test(`rejects unsafe database ${database}`, () => {
        assert.throws(() => {
            validateTestConfig({
                ...validConfig,
                database
            });
        });
    });
}

for (const host of [
    "example.com",
    "192.168.1.10",
    "0.0.0.0",
    "",
    undefined
]) {
    test(`rejects unsafe host ${host}`, () => {
        assert.throws(() => {
            validateTestConfig({
                ...validConfig,
                host
            });
        });
    });
}

test("rejects unexpected port", () => {
    assert.throws(() => {
        validateTestConfig({
            ...validConfig,
            port: 9999
        });
    });
});

test("rejects connection strings", () => {
    assert.throws(() => {
        validateTestConfig({
            ...validConfig,
            connectionString: "postgresql://example.test/db"
        });
    });
});

test("rejects production environment", () => {
    const previous = process.env.NODE_ENV;

    try {
        process.env.NODE_ENV = "production";

        assert.throws(() => {
            validateTestConfig(validConfig);
        });

    } finally {
        process.env.NODE_ENV = previous;
    }
});

test("rejects hosted database URL", () => {
    try {
        process.env.DATABASE_URL =
            "postgresql://example.test/db";

        assert.throws(() => {
            validateTestConfig(validConfig);
        });

    } finally {
        delete process.env.DATABASE_URL;
    }
});

function mockClient(database) {
    return {
        async query() {
            return {
                rows: database ? [database] : []
            };
        }
    };
}

const validIdentity = {
    database_name: "plant_park_integration_test",
    server_address: "::1",
    server_port: 5432
};

test("verifies correct database identity", async () => {
    const result = await verifyTestDatabase(
        mockClient(validIdentity)
    );

    assert.deepEqual(result, validIdentity);
});

test("rejects main database identity", async () => {
    await assert.rejects(
        verifyTestDatabase(
            mockClient({
                ...validIdentity,
                database_name: "plant_park"
            })
        )
    );
});

test("rejects hosted database identity", async () => {
    await assert.rejects(
        verifyTestDatabase(
            mockClient({
                ...validIdentity,
                database_name: "plant_park_jwxf"
            })
        )
    );
});

test("rejects non-local database identity", async () => {
    await assert.rejects(
        verifyTestDatabase(
            mockClient({
                ...validIdentity,
                server_address: "192.168.1.10"
            })
        )
    );
});

test("rejects unexpected server port", async () => {
    await assert.rejects(
        verifyTestDatabase(
            mockClient({
                ...validIdentity,
                server_port: 9999
            })
        )
    );
});

test("rejects missing database identity", async () => {
    await assert.rejects(
        verifyTestDatabase(mockClient(null))
    );
});
