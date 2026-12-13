
const {
  loadLocalOwnerEnvironment,
  verifyLocalDatabase,
} = require("../utils/ownerSafety");

loadLocalOwnerEnvironment({
  requireOwnerCredentials: true,
});

const bcrypt = require("bcryptjs");
const crypto = require("crypto");
const readline = require("readline/promises");
const pool = require("../config/db");

const OTP_EXPIRY_MS = 5 * 60 * 1000;

async function createOwner() {
  let client;
  let rl;
  let transactionStarted = false;

  try {
    if (process.env.LOCAL_ADMIN_OTP !== "true") {
      throw new Error(
        "Local owner provisioning is not explicitly enabled."
      );
    }

    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      throw new Error(
        "An interactive local terminal is required."
      );
    }

    const name = process.env.OWNER_NAME.trim();

    const email = process.env.OWNER_EMAIL
      .trim()
      .toLowerCase();

    const password = process.env.OWNER_PASSWORD;

    if (!name || name.length > 100) {
      throw new Error("Invalid OWNER_NAME.");
    }

    // Only synthetic email addresses are allowed.
    if (
      !/^[a-z0-9._+-]+@example\.test$/.test(email)
    ) {
      throw new Error(
        "Use a synthetic owner email ending in @example.test."
      );
    }

    if (
      typeof password !== "string" ||
      password.length < 12 ||
      Buffer.byteLength(password, "utf8") > 72
    ) {
      throw new Error(
        "Password must contain at least 12 characters and at most 72 UTF-8 bytes."
      );
    }

    client = await pool.connect();

    const identity = await verifyLocalDatabase(client);

    console.log("\n===== LOCAL OWNER SETUP =====");
    console.log("Database:", identity.database_name);
    console.log("Server:", identity.server_address);
    console.log("Port:", identity.server_port);
    console.log("Owner:", name);
    console.log("Test email:", email);
    console.log("Mode: LOCAL TESTING ONLY");

    const existingOwner = await client.query(
      "SELECT id FROM admins WHERE role = 'owner' LIMIT 1"
    );

    if (existingOwner.rows.length > 0) {
      throw new Error("An Owner account already exists.");
    }

    const existingAdmin = await client.query(
      "SELECT id FROM admins WHERE LOWER(email) = $1",
      [email]
    );

    if (existingAdmin.rows.length > 0) {
      throw new Error(
        "This email already belongs to an admin."
      );
    }

    rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });

    const approval = await rl.question(
      "\nType CREATE LOCAL OWNER to continue: "
    );

    if (approval.trim() !== "CREATE LOCAL OWNER") {
      throw new Error("Owner setup cancelled.");
    }

    const otp = crypto
      .randomInt(100000, 1000000)
      .toString();

    const otpCreatedAt = Date.now();

    console.log("\n===== LOCAL TEST OTP =====");
    console.log("OTP:", otp);
    console.log("Expires in 5 minutes.");
    console.log("No email has been sent.");

    const enteredOtp = await rl.question(
      "Enter the six-digit local test OTP: "
    );

    if (Date.now() - otpCreatedAt >= OTP_EXPIRY_MS) {
      throw new Error("OTP expired.");
    }

    if (enteredOtp.trim() !== otp) {
      throw new Error("Incorrect verification code.");
    }

    const passwordHash = await bcrypt.hash(
      password,
      12
    );

    await verifyLocalDatabase(client);

    await client.query("BEGIN");
    transactionStarted = true;

    await client.query(
      "SELECT pg_advisory_xact_lock($1)",
      [20261105]
    );

    const finalOwnerCheck = await client.query(
      "SELECT id FROM admins WHERE role = 'owner' LIMIT 1"
    );

    if (finalOwnerCheck.rows.length > 0) {
      throw new Error("An Owner account already exists.");
    }

    const result = await client.query(
      `INSERT INTO admins (
         name,
         email,
         password_hash,
         role,
         status,
         email_verified_at
       )
       VALUES (
         $1,
         $2,
         $3,
         'owner',
         'active',
         NOW()
       )
       RETURNING id, name, email, role, status`,
      [name, email, passwordHash]
    );

    await client.query("COMMIT");
    transactionStarted = false;

    console.log("\n===== LOCAL OWNER CREATED =====");

    console.table(result.rows);

    console.log("Synthetic account: YES");
    console.log("Actual email verification: NO");
    console.log("Production changes: NONE");
    console.log("Password stored as bcrypt hash.");

  } catch (error) {
    if (client && transactionStarted) {
      try {
        await client.query("ROLLBACK");
      } catch {
        client.release(true);
        client = null;
      }
    }

    console.error(
      "Owner setup failed:",
      error.message
    );

    process.exitCode = 1;

  } finally {
    if (rl) {
      rl.close();
    }

    if (client) {
      client.release();
    }

    await pool.end();
  }
}

createOwner();
