
const pool = require("../config/db");

const {
    isValidAdminPermission
} = require("../utils/adminPermissions");

function requireAdminPermission(permissionKey) {
    // Reject invalid route configuration immediately.
    if (!isValidAdminPermission(permissionKey)) {
        throw new Error("Invalid admin permission configuration.");
    }

    return async function (req, res, next) {
        if (!req.admin) {
            return res.status(401).json({
                message: "Admin authentication required."
            });
        }

        if (req.admin.status !== "active") {
            return res.status(403).json({
                message: "Admin account is not active."
            });
        }

        const role = req.admin.role;

        // Reject unsupported administrator roles.
        if (role !== "owner" && role !== "admin") {
            return res.status(403).json({
                message: "Invalid administrator role."
            });
        }

        // Active owners have all recognized permissions.
        if (role === "owner") {
            return next();
        }

        let result;

        try {
            result = await pool.query(
                `SELECT 1
                 FROM admin_permission_assignments apa
                 INNER JOIN admin_permissions ap
                   ON ap.id = apa.permission_id
                 WHERE apa.admin_id = $1
                   AND ap.permission_key = $2
                 LIMIT 1`,
                [req.admin.id, permissionKey]
            );
        } catch (error) {
            console.error(
                "Admin permission database error:",
                error.code || error.name
            );

            return res.status(503).json({
                message: "Unable to verify admin permissions."
            });
        }

        if (result.rows.length === 0) {
            return res.status(403).json({
                message: "You do not have permission to perform this action."
            });
        }

        return next();
    };
}

module.exports = requireAdminPermission;
