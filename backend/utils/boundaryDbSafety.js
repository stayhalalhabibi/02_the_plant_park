"use strict";

const { Pool } = require("pg");

// ==================================================
// 1. FIXED DATABASE CONFIGURATION
// ==================================================

const DATABASE_NAME = "plant_park_boundary_test";
const DATABASE_HOST = "127.0.0.1";
const DATABASE_PORT = 5432;
const DATABASE_USER = "postgres";

// ==================================================
// 2. SAFETY ERROR
// ==================================================

class BoundarySafetyError extends Error {

    constructor(code, message) {

        super(message);

        this.name = "BoundarySafetyError";
        this.code = code;
    }
}

// ==================================================
// 3. ENVIRONMENT VALIDATION
// ==================================================

function validateBoundaryEnvironment(env = process.env) {

    if (env.NODE_ENV !== "test") {

        throw new BoundarySafetyError(
            "UNSAFE_NODE_ENV",
            "Boundary testing requires NODE_ENV=test."
        );
    }

    if (env.RUN_BOUNDARY_INTEGRATION !== "yes") {

        throw new BoundarySafetyError(
            "BOUNDARY_TEST_DISABLED",
            "Boundary integration testing is disabled."
        );
    }

    if (env.RUN_REAL_INTEGRATION !== "no") {

        throw new BoundarySafetyError(
            "OTHER_INTEGRATION_ENABLED",
            "General integration testing must be disabled."
        );
    }

    if (env.RUN_FULFILLMENT_INTEGRATION !== "no") {

        throw new BoundarySafetyError(
            "FULFILLMENT_INTEGRATION_ENABLED",
            "Fulfillment integration testing must be disabled."
        );
    }

    if (env.DATABASE_URL !== undefined) {

        throw new BoundarySafetyError(
            "DATABASE_URL_FORBIDDEN",
            "DATABASE_URL must be absent."
        );
    }

    if (
        typeof env.BOUNDARY_DB_PASSWORD !== "string" ||
        env.BOUNDARY_DB_PASSWORD.length === 0
    ) {

        throw new BoundarySafetyError(
            "MISSING_BOUNDARY_PASSWORD",
            "Local PostgreSQL password is required."
        );
    }

    return true;
}

// ==================================================
// 4. DATABASE IDENTITY VALIDATION
// ==================================================

async function verifyBoundaryDatabase(client) {

    const result = await client.query(`
        SELECT
            current_database() AS database_name,
            host(inet_server_addr()) AS host,
            inet_server_port() AS port,
            session_user::text AS session_user,
            current_user::text AS current_user
    `);

    if (result.rowCount !== 1) {

        throw new BoundarySafetyError(
            "INVALID_DATABASE_IDENTITY",
            "Database identity could not be established."
        );
    }

    const identity = result.rows[0];

    if (
        identity.database_name !== DATABASE_NAME ||
        identity.host !== DATABASE_HOST ||
        identity.port !== DATABASE_PORT ||
        identity.session_user !== DATABASE_USER ||
        identity.current_user !== DATABASE_USER
    ) {

        throw new BoundarySafetyError(
            "UNSAFE_DATABASE_IDENTITY",
            "Unexpected PostgreSQL database identity."
        );
    }

    return identity;
}

// ==================================================
// 5. CREATE GUARDED CONNECTION POOL
// ==================================================

function createBoundaryPool() {

    validateBoundaryEnvironment();

    const pool = new Pool({

        host: DATABASE_HOST,

        port: DATABASE_PORT,

        database: DATABASE_NAME,

        user: DATABASE_USER,

        password: process.env.BOUNDARY_DB_PASSWORD,

        ssl: false,

        max: 4,

        idleTimeoutMillis: 10000,

        connectionTimeoutMillis: 5000,

        statement_timeout: 15000,

        lock_timeout: 5000,

        idle_in_transaction_session_timeout: 20000,

        application_name: "plant-park-boundary-test"

    });

    pool.on("error", error => {

        console.error(
            "Boundary database idle connection error:",
            error.code || error.name
        );
    });

    // Validate every checked-out connection before
    // exposing it to the test services.

    return Object.freeze({

        async connect() {

            validateBoundaryEnvironment();

            const client = await pool.connect();

            try {

                await verifyBoundaryDatabase(client);

                return client;

            } catch (error) {

                client.release(true);

                throw error;
            }
        },

        async query(text, values) {

            const client = await this.connect();

            try {

                return await client.query(text, values);

            } finally {

                client.release();
            }
        },

        async end() {

            await pool.end();
        }
    });
}

// ==================================================
// 6. EXPORTS
// ==================================================

module.exports = {

    DATABASE_NAME,

    DATABASE_HOST,

    DATABASE_PORT,

    DATABASE_USER,

    BoundarySafetyError,

    validateBoundaryEnvironment,

    verifyBoundaryDatabase,

    createBoundaryPool

};