
const { Pool } = require("pg");

require("dotenv").config();

const databaseUrl = process.env.DATABASE_URL?.trim();

const poolOptions = {
  max: 5,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,
  application_name: "the-plant-park-backend",
};

let databaseConfig;

if (databaseUrl) {
  const parsedUrl = new URL(databaseUrl);

  if (!["postgres:", "postgresql:"].includes(parsedUrl.protocol)) {
    throw new Error("Invalid database URL protocol.");
  }

  const sslMode = process.env.DB_SSL_MODE || "verify-full";

  if (!["require", "verify-full"].includes(sslMode)) {
    throw new Error("Invalid hosted database SSL mode.");
  }

  if (
    sslMode === "require" &&
    !/^dpg-[a-z0-9-]+$/.test(parsedUrl.hostname)
  ) {
    throw new Error(
      "Unverified TLS is restricted to Render internal database hosts."
    );
  }

  // Prevent URL parameters from overriding TLS configuration.
  for (const key of [
    "ssl",
    "sslmode",
    "sslcert",
    "sslkey",
    "sslrootcert",
    "uselibpqcompat",
  ]) {
    parsedUrl.searchParams.delete(key);
  }

  databaseConfig = {
    connectionString: parsedUrl.toString(),
    ssl: {
      rejectUnauthorized: sslMode === "verify-full",
    },
  };
} else {
  if (process.env.NODE_ENV === "production") {
    throw new Error("DATABASE_URL is required in production.");
  }

  databaseConfig = {
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT || 5432),
    database: process.env.DB_NAME,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
  };
}

const pool = new Pool({
  ...databaseConfig,
  ...poolOptions,
});

pool.on("connect", () => {
  console.log("PostgreSQL connected successfully.");
});

pool.on("error", (error) => {
  console.error("PostgreSQL pool error:", error.code || error.name);
});

module.exports = pool;
