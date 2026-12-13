
const {
  loadLocalOwnerEnvironment,
  verifyLocalDatabase,
} = require("../utils/ownerSafety");

// Validate local database configuration.
loadLocalOwnerEnvironment();

const pool = require("../config/db");

const OWNER_LOCK_ID = 20261105;

async function updateOwnerName() {
  let client;
  let transactionStarted = false;

  try {
    // Validate the new owner name.
    const newOwnerName = String(
      process.env.NEW_OWNER_NAME || ""
    ).trim();

    if (!newOwnerName || newOwnerName.length > 100) {
      throw new Error(
        "Set NEW_OWNER_NAME with a valid name (1-100 characters)."
      );
    }

    // Establish a database connection.
    client = await pool.connect();

    // Verify actual database identity.
    await verifyLocalDatabase(client);

    // Start transaction.
    await client.query("BEGIN");
    transactionStarted = true;

    // Acquire transaction-level advisory lock.
    await client.query(
      "SELECT pg_advisory_xact_lock($1)",
      [OWNER_LOCK_ID]
    );

    // Find and lock the existing Owner.
    const ownerResult = await client.query(
      `SELECT id, name, role
       FROM admins
       WHERE role = 'owner'
       FOR UPDATE`
    );

    if (ownerResult.rows.length === 0) {
      throw new Error("No Owner account found.");
    }

    if (ownerResult.rows.length !== 1) {
      throw new Error(
        "Multiple Owner accounts detected. Update cancelled."
      );
    }

    const owner = ownerResult.rows[0];

    // Avoid unnecessary updates.
    if (owner.name === newOwnerName) {
      await client.query("COMMIT");
      transactionStarted = false;

      console.log("Owner name is already up to date.");
      return;
    }

    // Update only the Owner name and timestamp.
    const result = await client.query(
      `UPDATE admins
       SET name = $1,
           updated_at = NOW()
       WHERE id = $2
         AND role = 'owner'
       RETURNING id, name, role, updated_at`,
      [newOwnerName, owner.id]
    );

    if (result.rows.length !== 1) {
      throw new Error("Owner name update failed.");
    }

    // Save the changes.
    await client.query("COMMIT");
    transactionStarted = false;

    console.log("Owner name updated successfully:");
    console.table(result.rows);

  } catch (error) {
    if (client && transactionStarted) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        console.error(
          "Rollback failed:",
          rollbackError.message
        );
      }
    }

    console.error(
      "Owner name update failed:",
      error.message
    );

    process.exitCode = 1;

  } finally {
    if (client) {
      client.release();
    }

    await pool.end();
  }
}

updateOwnerName();
