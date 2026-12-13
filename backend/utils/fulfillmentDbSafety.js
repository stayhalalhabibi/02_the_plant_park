"use strict";

// ==================================================
// THE PLANT PARK
// Dedicated Fulfillment Integration Database Safety
// LOCAL TEST DATABASE ONLY
// ==================================================

const { Pool } = require("pg");

// ==================================================
// 1. FIXED DATABASE IDENTITY
// ==================================================

const DATABASE_IDENTITY = Object.freeze({
    host: "127.0.0.1",
    port: 5432,
    database: "plant_park_fulfillment_test",
    user: "postgres",
    ssl: false
});

class FulfillmentSafetyError extends Error {

    constructor(code, message) {

        super(message);

        this.name = "FulfillmentSafetyError";

        this.code = code;
    }
}

function reject(code, message) {

    throw new FulfillmentSafetyError(
        code,
        message
    );
}

// ==================================================
// 2. ENVIRONMENT VALIDATION
// ==================================================

function validateEnvironment(env = process.env) {

    if (
        !env ||
        typeof env !== "object" ||
        Array.isArray(env)
    ) {

        reject(
            "INVALID_ENVIRONMENT",
            "Invalid test environment."
        );
    }

    if (env.NODE_ENV !== "test") {

        reject(
            "UNSAFE_NODE_ENV",
            "Fulfillment integration requires NODE_ENV=test."
        );
    }

    if (
        env.RUN_FULFILLMENT_INTEGRATION !== "yes"
    ) {

        reject(
            "TEST_NOT_AUTHORIZED",
            "Explicit fulfillment test authorization is required."
        );
    }

    if (
        env.DATABASE_URL !== undefined &&
        env.DATABASE_URL !== ""
    ) {

        reject(
            "DATABASE_URL_PROHIBITED",
            "DATABASE_URL is prohibited in fulfillment tests."
        );
    }

    if (
        typeof env.FULFILLMENT_DB_PASSWORD !== "string" ||
        env.FULFILLMENT_DB_PASSWORD.trim().length === 0
    ) {

        reject(
            "TEST_PASSWORD_REQUIRED",
            "Local fulfillment database password is required."
        );
    }

    return true;
}

// ==================================================
// 3. BUILD FIXED CONNECTION CONFIGURATION
// ==================================================

function buildPoolConfig(env = process.env) {

    validateEnvironment(env);

    return Object.freeze({

        ...DATABASE_IDENTITY,

        password: env.FULFILLMENT_DB_PASSWORD,

        application_name:
            "the-plant-park-fulfillment-integration",

        max: 5,

        connectionTimeoutMillis: 5000,

        idleTimeoutMillis: 10000,

        statement_timeout: 30000,

        options: "-c search_path=public"
    });
}

// ==================================================
// 4. VERIFY ACTUAL DATABASE CONNECTION
// ==================================================

async function verifyFulfillmentDatabase(client) {

    if (
        !client ||
        typeof client.query !== "function"
    ) {

        reject(
            "INVALID_DATABASE_CLIENT",
            "Invalid fulfillment database client."
        );
    }

    const result = await client.query(`
        SELECT
            current_database() AS database_name,
            host(inet_server_addr()) AS server_host,
            inet_server_port() AS server_port,
            session_user AS session_username,
            current_user AS effective_username,
            current_setting(
                'server_version_num'
            )::integer AS server_version,
            current_setting(
                'transaction_read_only'
            ) AS read_only
    `);

    if (
        !result ||
        !Array.isArray(result.rows) ||
        result.rows.length !== 1
    ) {

        reject(
            "INVALID_DATABASE_IDENTITY",
            "Database identity could not be verified."
        );
    }

    const identity = result.rows[0];

    if (!identity || typeof identity !== "object") {

        reject(
            "INVALID_DATABASE_IDENTITY",
            "Database identity is missing."
        );
    }

    if (
        identity.database_name !==
        DATABASE_IDENTITY.database
    ) {

        reject(
            "UNSAFE_DATABASE_NAME",
            "Unexpected fulfillment database."
        );
    }

    if (
        identity.server_host !==
        DATABASE_IDENTITY.host
    ) {

        reject(
            "UNSAFE_DATABASE_HOST",
            "Unexpected fulfillment database host."
        );
    }

    if (
        identity.server_port !==
        DATABASE_IDENTITY.port
    ) {

        reject(
            "UNSAFE_DATABASE_PORT",
            "Unexpected fulfillment database port."
        );
    }

    if (
        identity.session_username !==
            DATABASE_IDENTITY.user ||
        identity.effective_username !==
            DATABASE_IDENTITY.user
    ) {

        reject(
            "UNSAFE_DATABASE_USER",
            "Unexpected fulfillment database user."
        );
    }

    if (
        !Number.isInteger(identity.server_version) ||
        identity.server_version < 180000 ||
        identity.server_version > 189999
    ) {

        reject(
            "UNSAFE_DATABASE_VERSION",
            "Unexpected PostgreSQL server version."
        );
    }

    if (identity.read_only !== "off") {

        reject(
            "DATABASE_READ_ONLY",
            "Fulfillment database must permit test writes."
        );
    }

    return Object.freeze({
        ...identity
    });
}

// ==================================================
// 5. GUARDED CONNECTION ADAPTER
// ==================================================

function createGuardedPool(pool) {

    if (
        !pool ||
        typeof pool.connect !== "function" ||
        typeof pool.end !== "function"
    ) {

        reject(
            "INVALID_DATABASE_POOL",
            "Invalid fulfillment database pool."
        );
    }

    return Object.freeze({

        async connect() {

            validateEnvironment();

            const client = await pool.connect();

            try {

                await verifyFulfillmentDatabase(
                    client
                );

                return client;

            } catch (error) {

                // Discard any unsafe connection.
                client.release(error);

                throw error;
            }
        },

        async query() {

            reject(
                "DIRECT_QUERY_PROHIBITED",
                "Acquire a verified database connection first."
            );
        },

        async end() {

            await pool.end();
        }
    });
}

// ==================================================
// 6. CREATE DEDICATED FULFILLMENT POOL
// ==================================================

function createFulfillmentPool() {

    const config = buildPoolConfig();

    const pool = new Pool({
        ...config
    });

    pool.on("error", () => {

        console.error(
            "Fulfillment test database idle connection error."
        );
    });

    return createGuardedPool(pool);
}

// ==================================================
// 7. EXPORTS
// ==================================================

module.exports = {

    DATABASE_IDENTITY,

    FulfillmentSafetyError,

    validateEnvironment,

    buildPoolConfig,

    verifyFulfillmentDatabase,

    createGuardedPool,

    createFulfillmentPool
};