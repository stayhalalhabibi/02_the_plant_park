
"use strict";

const { Pool } = require("pg");


// ==================================================
// 1. FIXED RECOVERY DATABASE CONFIGURATION
// ==================================================

const RECOVERY_DATABASE = Object.freeze({

    host: "127.0.0.1",

    port: 5432,

    database: "plant_park_fulfillment_recovery_test",

    user: "postgres",

    postgresMajorVersion: 18
});


// ==================================================
// 2. SAFETY ERROR
// ==================================================

class ReconciliationDbSafetyError extends Error {

    constructor(code, message) {

        super(message);

        this.name = "ReconciliationDbSafetyError";

        this.code = code;
    }
}


// ==================================================
// 3. VALIDATE EXECUTION ENVIRONMENT
// ==================================================

function validateReconciliationEnvironment(
    env = process.env
) {

    if (env.NODE_ENV !== "test") {

        throw new ReconciliationDbSafetyError(

            "INVALID_NODE_ENV",

            "Reconciliation database requires NODE_ENV=test."
        );
    }


    if (
        env.RUN_RECONCILIATION_INTEGRATION !== "yes"
    ) {

        throw new ReconciliationDbSafetyError(

            "RECONCILIATION_NOT_ENABLED",

            "Explicit reconciliation integration approval is required."
        );
    }


    // Prevent overlapping integration test modes.

    const incompatibleModes = [

        "RUN_REAL_INTEGRATION",

        "RUN_BOUNDARY_INTEGRATION",

        "RUN_FULFILLMENT_INTEGRATION"
    ];


    for (const mode of incompatibleModes) {

        if (env[mode] !== "no") {

            throw new ReconciliationDbSafetyError(

                "CONFLICTING_INTEGRATION_MODE",

                `${mode} must explicitly be set to no.`
            );
        }
    }


    // Never accept an external connection URL.

    if (
        env.DATABASE_URL !== undefined &&
        env.DATABASE_URL !== ""
    ) {

        throw new ReconciliationDbSafetyError(

            "DATABASE_URL_FORBIDDEN",

            "DATABASE_URL is forbidden for recovery testing."
        );
    }


    // Require a dedicated password variable.

    if (
        typeof env.RECONCILIATION_DB_PASSWORD !== "string" ||

        env.RECONCILIATION_DB_PASSWORD.trim().length === 0
    ) {

        throw new ReconciliationDbSafetyError(

            "RECOVERY_PASSWORD_REQUIRED",

            "A reconciliation database password is required."
        );
    }


    return true;
}


// ==================================================
// 4. BUILD FIXED CONNECTION CONFIGURATION
// ==================================================

function buildReconciliationPoolConfig(
    env = process.env
) {

    validateReconciliationEnvironment(env);


    return Object.freeze({

        host: RECOVERY_DATABASE.host,

        port: RECOVERY_DATABASE.port,

        database: RECOVERY_DATABASE.database,

        user: RECOVERY_DATABASE.user,

        password: env.RECONCILIATION_DB_PASSWORD,

        ssl: false,

        max: 5,

        connectionTimeoutMillis: 5000,

        idleTimeoutMillis: 10000,

        statement_timeout: 30000,

        application_name:
            "plant_park_reconciliation_integration",

        options: "-c search_path=public"
    });
}


// ==================================================
// 5. VALIDATE ACTUAL DATABASE IDENTITY
// ==================================================

function assertReconciliationDatabaseIdentity(row) {

    if (
        !row ||

        typeof row !== "object" ||

        Array.isArray(row)
    ) {

        throw new ReconciliationDbSafetyError(

            "INVALID_DATABASE_IDENTITY",

            "Database identity could not be verified."
        );
    }


    if (
        row.database_name !== RECOVERY_DATABASE.database
    ) {

        throw new ReconciliationDbSafetyError(

            "UNSAFE_DATABASE_NAME",

            "Unexpected recovery database."
        );
    }


    if (
        row.server_address !== RECOVERY_DATABASE.host
    ) {

        throw new ReconciliationDbSafetyError(

            "UNSAFE_DATABASE_HOST",

            "Unexpected PostgreSQL server address."
        );
    }


    if (
        Number(row.server_port) !== RECOVERY_DATABASE.port
    ) {

        throw new ReconciliationDbSafetyError(

            "UNSAFE_DATABASE_PORT",

            "Unexpected PostgreSQL server port."
        );
    }


    if (
        row.session_user_name !== RECOVERY_DATABASE.user ||

        row.current_user_name !== RECOVERY_DATABASE.user
    ) {

        throw new ReconciliationDbSafetyError(

            "UNSAFE_DATABASE_USER",

            "Unexpected PostgreSQL database user."
        );
    }


    const version = Number(row.server_version_num);


    if (
        !Number.isSafeInteger(version) ||

        Math.floor(version / 10000) !==
            RECOVERY_DATABASE.postgresMajorVersion
    ) {

        throw new ReconciliationDbSafetyError(

            "UNSAFE_POSTGRES_VERSION",

            "Unexpected PostgreSQL major version."
        );
    }


    if (row.transaction_read_only !== "off") {

        throw new ReconciliationDbSafetyError(

            "DATABASE_READ_ONLY",

            "Recovery database is read-only."
        );
    }


    if (row.search_path !== "public") {

        throw new ReconciliationDbSafetyError(

            "UNSAFE_SEARCH_PATH",

            "Unexpected PostgreSQL search path."
        );
    }


    return true;
}


// ==================================================
// 6. VERIFY EVERY CHECKED-OUT CONNECTION
// ==================================================

async function verifyReconciliationConnection(client) {

    if (
        !client ||

        typeof client.query !== "function"
    ) {

        throw new ReconciliationDbSafetyError(

            "INVALID_DATABASE_CLIENT",

            "Invalid PostgreSQL connection."
        );
    }


    const result = await client.query(
        `
        SELECT
            current_database()
                AS database_name,

            host(inet_server_addr())
                AS server_address,

            inet_server_port()
                AS server_port,

            session_user
                AS session_user_name,

            current_user
                AS current_user_name,

            current_setting('server_version_num')
                AS server_version_num,

            current_setting('transaction_read_only')
                AS transaction_read_only,

            current_setting('search_path')
                AS search_path
        `
    );


    if (
        !result ||

        !Array.isArray(result.rows) ||

        result.rows.length !== 1
    ) {

        throw new ReconciliationDbSafetyError(

            "INVALID_DATABASE_IDENTITY",

            "Database identity query returned an invalid result."
        );
    }


    assertReconciliationDatabaseIdentity(
        result.rows[0]
    );


    return Object.freeze({

        database: result.rows[0].database_name,

        host: result.rows[0].server_address,

        port: Number(result.rows[0].server_port),

        user: result.rows[0].current_user_name,

        serverVersion:
            Number(result.rows[0].server_version_num)
    });
}


// ==================================================
// 7. CREATE GUARDED RECOVERY CONNECTION POOL
// ==================================================

function createReconciliationPool() {

    const config = buildReconciliationPoolConfig();

    const rawPool = new Pool(config);


    // Do not expose the raw pool.

    async function connect() {

        validateReconciliationEnvironment();


        const client = await rawPool.connect();


        try {

            // Verify the real database before
            // returning the connection to application code.

            await verifyReconciliationConnection(client);

            return client;

        } catch (error) {

            // Destroy any connection that fails
            // database identity verification.

            client.release(true);

            throw error;
        }
    }


    // Force every query through a verified connection.

    async function query() {

        throw new ReconciliationDbSafetyError(

            "DIRECT_POOL_QUERY_FORBIDDEN",

            "Use a verified connection through pool.connect()."
        );
    }


    async function end() {

        await rawPool.end();
    }


    return Object.freeze({

        connect,

        query,

        end
    });
}


// ==================================================
// 8. PUBLIC EXPORTS
// ==================================================

module.exports = {

    RECOVERY_DATABASE,

    ReconciliationDbSafetyError,

    validateReconciliationEnvironment,

    buildReconciliationPoolConfig,

    assertReconciliationDatabaseIdentity,

    verifyReconciliationConnection,

    createReconciliationPool
};
