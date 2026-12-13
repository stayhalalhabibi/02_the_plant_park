
const jwt = require("jsonwebtoken");
const pool = require("../config/db");

async function adminAuthMiddleware(req, res, next) {
    const authHeader = req.headers.authorization;

    if (typeof authHeader !== "string") {
        return res.status(401).json({
            message: "Admin authentication token required."
        });
    }

    const match = /^Bearer ([^\s]+)$/i.exec(authHeader);

    if (!match) {
        return res.status(401).json({
            message: "Admin authentication token required."
        });
    }

    const secret = process.env.ADMIN_JWT_SECRET;

    if (!secret) {
        console.error("Admin authentication configuration missing.");

        return res.status(500).json({
            message: "Authentication service unavailable."
        });
    }

    let decoded;

    // Validate JWT signature, algorithm and expiry.
    try {
        decoded = jwt.verify(match[1], secret, {
            algorithms: ["HS256"]
        });
    } catch {
        return res.status(401).json({
            message: "Invalid or expired admin token."
        });
    }

    if (
        !decoded ||
        typeof decoded !== "object" ||
        !Number.isSafeInteger(decoded.exp)
    ) {
        return res.status(401).json({
            message: "Invalid admin authentication token."
        });
    }

    // Prevent cross-role token misuse.
    if (decoded.type !== "admin") {
        return res.status(403).json({
            message: "Admin access only."
        });
    }

    // Validate administrator identity and session version.
    if (
        typeof decoded.adminId !== "string" ||
        !/^[1-9]\d{0,18}$/.test(decoded.adminId) ||
        BigInt(decoded.adminId) > 9223372036854775807n ||
        !Number.isSafeInteger(decoded.tokenVersion) ||
decoded.tokenVersion < 0 ||
decoded.tokenVersion > 2147483647
    ) {
        return res.status(401).json({
            message: "Invalid admin identity."
        });
    }

    let result;

    // Database failures must not be treated as invalid JWTs.
    try {
        result = await pool.query(
            `SELECT id, name, email, role, status, token_version
             FROM admins
             WHERE id = $1`,
            [decoded.adminId]
        );
    } catch (error) {
        console.error(
            "Admin authentication database error:",
            error.code || error.name
        );

        return res.status(503).json({
            message: "Authentication service unavailable."
        });
    }

    if (result.rows.length === 0) {
        return res.status(401).json({
            message: "Admin account not found."
        });
    }

    const admin = result.rows[0];

    if (admin.status !== "active") {
        return res.status(403).json({
            message: "Admin account is suspended."
        });
    }

    if (admin.token_version !== decoded.tokenVersion) {
        return res.status(401).json({
            message: "Admin session has expired. Please log in again."
        });
    }

    req.admin = admin;

    return next();
}

module.exports = adminAuthMiddleware;
