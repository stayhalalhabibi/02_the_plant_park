
"use strict";

const TEST_DATABASE = "plant_park_integration_test";

const ALLOWED_HOSTS = new Set([
    "localhost",
    "127.0.0.1",
    "::1"
]);

function validateTestConfig(config) {
    if (process.env.NODE_ENV !== "test") {
        throw new Error(
            "Integration tests require NODE_ENV=test"
        );
    }

    if (process.env.DATABASE_URL) {
        throw new Error(
            "DATABASE_URL is forbidden during integration tests"
        );
    }

    if (!config || typeof config !== "object") {
        throw new Error(
            "Missing database configuration"
        );
    }

    if (config.connectionString) {
        throw new Error(
            "Connection strings are forbidden"
        );
    }

    if (!ALLOWED_HOSTS.has(config.host)) {
        throw new Error(
            "Integration tests require a local database"
        );
    }

    if (Number(config.port) !== 5432) {
        throw new Error(
            "Unexpected database port"
        );
    }

    if (config.database !== TEST_DATABASE) {
        throw new Error(
            "Unsafe integration database name"
        );
    }

    return true;
}

async function verifyTestDatabase(client) {
    const result = await client.query(`
        SELECT
            current_database() AS database_name,
            host(inet_server_addr()) AS server_address,
            inet_server_port() AS server_port
    `);

    const database = result.rows[0];

    if (!database) {
        throw new Error(
            "Unable to verify database identity"
        );
    }

    if (database.database_name !== TEST_DATABASE) {
        throw new Error(
            "Connected to an unsafe database"
        );
    }

    if (
        !["127.0.0.1", "::1"].includes(
            database.server_address
        )
    ) {
        throw new Error(
            "Database server is not local"
        );
    }

    if (Number(database.server_port) !== 5432) {
        throw new Error(
            "Unexpected database server port"
        );
    }

    return database;
}

module.exports = {
    TEST_DATABASE,
    validateTestConfig,
    verifyTestDatabase
};
