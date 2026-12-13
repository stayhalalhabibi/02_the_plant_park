const path = require("path");
const fs = require("fs");
const dotenv = require("dotenv");

const LOCAL_HOSTS = ["localhost", "127.0.0.1", "::1"];

function loadLocalOwnerEnvironment({
  requireOwnerCredentials = false,
} = {}) {
  const localConfig = dotenv.config({
    path: path.resolve(__dirname, "../.env"),
    quiet: true,
  });

  if (localConfig.error) {
    throw new Error("Unable to load local .env");
  }

  // Reject unsafe database configurations.
  if (
    process.env.DATABASE_URL ||
    process.env.NODE_ENV !== "development" ||
    !LOCAL_HOSTS.includes(process.env.DB_HOST) ||
    process.env.DB_PORT !== "5432" ||
    process.env.DB_NAME !== "plant_park"
  ) {
    throw new Error(
      "Safety check failed: only the local development database is allowed."
    );
  }

  if (requireOwnerCredentials) {
    const ownerPath = path.resolve(
      __dirname,
      "../.env.owner.local"
    );

    const ownerConfig = dotenv.parse(
      fs.readFileSync(ownerPath)
    );

    const allowedKeys = [
      "OWNER_NAME",
      "OWNER_EMAIL",
      "OWNER_PASSWORD",
    ];

    for (const key of Object.keys(ownerConfig)) {
      if (!allowedKeys.includes(key)) {
        throw new Error(
          `Unexpected variable in local owner configuration: ${key}`
        );
      }
    }

    for (const key of allowedKeys) {
      if (!ownerConfig[key]?.trim()) {
        throw new Error(
          `Missing ${key} in .env.owner.local`
        );
      }

      process.env[key] = ownerConfig[key];
    }
  }

  console.log("Database safety check passed.");
  console.log("Target: Local PostgreSQL - plant_park");
}

async function verifyLocalDatabase(connection) {
  const result = await connection.query(`
    SELECT
      current_database() AS database_name,
      host(inet_server_addr()) AS server_address,
      inet_server_port() AS server_port
  `);

  const identity = result.rows[0];

  if (
    !identity ||
    identity.database_name !== "plant_park" ||
    !["127.0.0.1", "::1"].includes(
      identity.server_address
    ) ||
    Number(identity.server_port) !== 5432
  ) {
    throw new Error(
      "Database identity verification failed."
    );
  }

  console.log("Actual database identity verified.");

  return identity;
}

module.exports = {
  loadLocalOwnerEnvironment,
  verifyLocalDatabase,
};