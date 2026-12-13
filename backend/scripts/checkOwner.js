
const {
  loadLocalOwnerEnvironment,
  verifyLocalDatabase,
} = require("../utils/ownerSafety");

// Validate the local environment before connecting.
loadLocalOwnerEnvironment();

const pool = require("../config/db");

async function checkOwner() {
  let client;

  try {
    // Establish a database connection.
    client = await pool.connect();

    // Verify the actual database identity.
    const identity = await verifyLocalDatabase(client);

    console.log("Database:", identity.database_name);
    console.log("Server:", identity.server_address);
    console.log("Port:", identity.server_port);

    // Count existing Owner accounts.
    const result = await client.query(
      `SELECT COUNT(*)::int AS owner_count
       FROM admins
       WHERE role = $1`,
      ["owner"]
    );

    const ownerCount = result.rows[0].owner_count;

    console.log("Existing Owner accounts:", ownerCount);

    if (ownerCount === 0) {
      console.log("No Owner account exists.");
    } else if (ownerCount === 1) {
      console.log("Owner account exists.");
    } else {
      throw new Error("Multiple Owner accounts detected.");
    }

  } catch (error) {
    console.error("Owner check failed:", error.message);
    process.exitCode = 1;

  } finally {
    if (client) {
      client.release();
    }

    await pool.end();
  }
}

checkOwner();
