
const express = require("express");
const pool = require("../config/db");
const adminAuthMiddleware = require("../middleware/adminAuthMiddleware");
const requireAdminPermission = require("../middleware/adminPermissionMiddleware");

const {
    isValidIntId,
    parsePagination,
    parseSearch
} = require("../utils/inputValidation");

const router = express.Router();

// Authentication and authorization.
router.use(
    adminAuthMiddleware,
    requireAdminPermission("manage_customers")
);

// GET /api/admin/customers
router.get("/", async (req, res) => {
    try {
        const pagination = parsePagination(req.query);

        if (!pagination) {
            return res.status(400).json({
                success: false,
                message: "Invalid pagination parameters."
            });
        }

        const search = parseSearch(req.query.search);

        if (search === null) {
            return res.status(400).json({
                success: false,
                message: "Invalid search parameter."
            });
        }

        const { page, limit, offset } = pagination;
        const searchPattern = `%${search}%`;

        const customersQuery = await pool.query(
            `SELECT
                id,
                name,
                email,
                phone,
                age,
                sex,
                created_at
             FROM users
             WHERE (
                 $1 = ''
                 OR name ILIKE $2
                 OR email ILIKE $2
                 OR phone ILIKE $2
             )
             ORDER BY created_at DESC NULLS LAST, id DESC
             LIMIT $3 OFFSET $4`,
            [search, searchPattern, limit, offset]
        );

        const countQuery = await pool.query(
            `SELECT COUNT(*)::int AS total
             FROM users
             WHERE (
                 $1 = ''
                 OR name ILIKE $2
                 OR email ILIKE $2
                 OR phone ILIKE $2
             )`,
            [search, searchPattern]
        );

        const total = countQuery.rows[0].total;

        return res.status(200).json({
            success: true,
            customers: customersQuery.rows,
            pagination: {
                page,
                limit,
                total,
                totalPages: Math.ceil(total / limit)
            }
        });
    } catch (error) {
        console.error(
            "Admin customer list error:",
            error.code || error.name
        );

        return res.status(500).json({
            success: false,
            message: "Unable to fetch customers."
        });
    }
});

// GET /api/admin/customers/:id
router.get("/:id", async (req, res) => {
    try {
        const { id } = req.params;

        if (!isValidIntId(id)) {
            return res.status(400).json({
                success: false,
                message: "Invalid customer ID."
            });
        }

        const result = await pool.query(
            `SELECT
                id,
                name,
                email,
                phone,
                age,
                sex,
                created_at
             FROM users
             WHERE id = $1`,
            [Number(id)]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Customer not found."
            });
        }

        return res.status(200).json({
            success: true,
            customer: result.rows[0]
        });
    } catch (error) {
        console.error(
            "Admin customer details error:",
            error.code || error.name
        );

        return res.status(500).json({
            success: false,
            message: "Unable to fetch customer details."
        });
    }
});

// GET /api/admin/customers/:id/orders
router.get("/:id/orders", async (req, res) => {
    try {
        const { id } = req.params;

        if (!isValidIntId(id)) {
            return res.status(400).json({
                success: false,
                message: "Invalid customer ID."
            });
        }

        // Validate pagination before accessing customer data.
        const pagination = parsePagination(req.query);

        if (!pagination) {
            return res.status(400).json({
                success: false,
                message: "Invalid pagination parameters."
            });
        }

        const { page, limit, offset } = pagination;

        const customerResult = await pool.query(
            "SELECT id FROM users WHERE id = $1",
            [Number(id)]
        );

        if (customerResult.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Customer not found."
            });
        }

        const ordersResult = await pool.query(
            `SELECT
                id,
                total_amount,
                subtotal_amount,
                bundle_discount,
                percentage_discount,
                shipping_fee,
                status,
                payment_status,
                created_at
             FROM orders
             WHERE user_id = $1
             ORDER BY created_at DESC NULLS LAST, id DESC
             LIMIT $2 OFFSET $3`,
            [Number(id), limit, offset]
        );

        const countResult = await pool.query(
            "SELECT COUNT(*)::int AS total FROM orders WHERE user_id = $1",
            [Number(id)]
        );

        const total = countResult.rows[0].total;

        return res.status(200).json({
            success: true,
            customerId: Number(id),
            orders: ordersResult.rows,
            pagination: {
                page,
                limit,
                total,
                totalPages: Math.ceil(total / limit)
            }
        });
    } catch (error) {
        console.error(
            "Admin customer orders error:",
            error.code || error.name
        );

        return res.status(500).json({
            success: false,
            message: "Unable to fetch customer orders."
        });
    }
});

module.exports = router;
