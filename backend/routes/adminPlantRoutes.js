
const express = require("express");
const pool = require("../config/db");

const adminAuthMiddleware = require("../middleware/adminAuthMiddleware");
const requireAdminPermission = require("../middleware/adminPermissionMiddleware");
const writeAdminAuditLog = require("../utils/adminAuditLog");

const {
    isValidIntId,
    isValidPrice,
    isValidText,
    isPlainObject,
    parsePagination,
    parseSearch
} = require("../utils/inputValidation");

const router = express.Router();

// ========================================
// AUTHENTICATION AND AUTHORIZATION
// ========================================

router.use(
    adminAuthMiddleware,
    requireAdminPermission("manage_plants")
);

// ========================================
// VALIDATION FUNCTIONS
// ========================================

// Validate PostgreSQL INTEGER plant IDs.
function isValidId(id) {
    return isValidIntId(id);
}

// Validate optional plant image URLs.
function isValidPlantImage(value) {
    if (
        value === undefined ||
        value === null ||
        value === ""
    ) {
        return true;
    }

    if (typeof value !== "string") {
        return false;
    }

    const image = value.trim();

    if (
        image.length > 255 ||
        /[\u0000-\u001f\u007f\\]/.test(value)
    ) {
        return false;
    }

    if (image === "") {
        return true;
    }

    // Support existing root-relative image paths.
    if (image.startsWith("/")) {
        return (
            !image.startsWith("//") &&
            /^\/[a-zA-Z0-9_./-]+$/.test(image) &&
            !image.split("/").some(
                segment => segment === "." || segment === ".."
            )
        );
    }

    // Support absolute HTTP and HTTPS URLs.
    if (!/^https?:\/\//i.test(image)) {
        return false;
    }

    try {
        const url = new URL(image);

        return (
            ["http:", "https:"].includes(url.protocol) &&
            Boolean(url.hostname) &&
            !url.username &&
            !url.password
        );
    } catch {
        return false;
    }
}

// Validate plant creation and update data.
function validatePlantInput(body) {
    if (!isPlainObject(body)) {
        return "Invalid plant request body.";
    }

    const allowedFields = new Set([
        "name",
        "description",
        "price",
        "image_url",
        "category_id"
    ]);

    // Reject unsupported fields, including stock
    // and is_active.
    for (const key of Object.keys(body)) {
        if (!allowedFields.has(key)) {
            return "Unsupported plant field.";
        }
    }

    const {
        name,
        description,
        price,
        image_url,
        category_id
    } = body;

    // Validate plant name.
    if (!isValidText(name, 150)) {
        return "Plant name is required and must not exceed 150 characters.";
    }

    // Validate optional description.
    if (
        description !== undefined &&
        description !== null
    ) {
        if (
            typeof description !== "string" ||
            description.includes("\u0000")
        ) {
            return "Invalid plant description.";
        }

        if (description.length > 5000) {
            return "Plant description must not exceed 5000 characters.";
        }
    }

    // Validate price and decimal precision.
    if (
        !isValidPrice(price) ||
        Number(price) > 10000000
    ) {
        return "Plant price must be greater than zero, within the allowed limit and have at most two decimal places.";
    }

    // Validate optional image URL.
    if (!isValidPlantImage(image_url)) {
        return "Invalid plant image URL.";
    }

    // Validate optional category ID.
    if (
        category_id !== undefined &&
        category_id !== null &&
        category_id !== "" &&
        !isValidIntId(category_id)
    ) {
        return "Invalid category ID.";
    }

    return null;
}

// ========================================
// 1. GET ALL PLANTS
// GET /api/admin/plants
// ========================================

router.get("/", async (req, res) => {
    try {
        // Validate pagination.
        const pagination = parsePagination(req.query);

        if (!pagination) {
            return res.status(400).json({
                success: false,
                message: "Invalid pagination parameters."
            });
        }

        const { page, limit, offset } = pagination;

        // Validate search.
        const search = parseSearch(req.query.search);

        if (search === null) {
            return res.status(400).json({
                success: false,
                message: "Invalid search parameter."
            });
        }

        // Validate status filter.
        const status =
            req.query.status === undefined
                ? "all"
                : req.query.status;

        if (
            typeof status !== "string" ||
            !["all", "active", "archived"].includes(status)
        ) {
            return res.status(400).json({
                success: false,
                message: "Invalid plant status filter."
            });
        }

        const searchPattern = `%${search}%`;

        const plantsResult = await pool.query(
            `SELECT
                plants.id,
                plants.name,
                plants.description,
                plants.price,
                plants.image_url,
                plants.stock,
                plants.category_id,
                categories.name AS category,
                plants.is_active,
                plants.created_at
             FROM plants
             LEFT JOIN categories
                ON plants.category_id = categories.id
             WHERE (
                $1 = 'all'
                OR ($1 = 'active' AND plants.is_active = TRUE)
                OR ($1 = 'archived' AND plants.is_active = FALSE)
             )
             AND (
                $2 = ''
                OR plants.name ILIKE $3
                OR categories.name ILIKE $3
             )
             ORDER BY plants.id DESC
             LIMIT $4 OFFSET $5`,
            [status, search, searchPattern, limit, offset]
        );

        const countResult = await pool.query(
            `SELECT COUNT(*)::int AS total
             FROM plants
             LEFT JOIN categories
                ON plants.category_id = categories.id
             WHERE (
                $1 = 'all'
                OR ($1 = 'active' AND plants.is_active = TRUE)
                OR ($1 = 'archived' AND plants.is_active = FALSE)
             )
             AND (
                $2 = ''
                OR plants.name ILIKE $3
                OR categories.name ILIKE $3
             )`,
            [status, search, searchPattern]
        );

        const total = countResult.rows[0].total;

        return res.status(200).json({
            success: true,
            plants: plantsResult.rows,
            pagination: {
                page,
                limit,
                total,
                totalPages: Math.ceil(total / limit)
            }
        });

    } catch (error) {
        console.error(
            "Admin plant list error:",
            error.code || error.name
        );

        return res.status(500).json({
            success: false,
            message: "Unable to fetch plants."
        });
    }
});

// ========================================
// 2. GET SINGLE PLANT
// GET /api/admin/plants/:id
// ========================================

router.get("/:id", async (req, res) => {
    try {
        const { id } = req.params;

        if (!isValidId(id)) {
            return res.status(400).json({
                success: false,
                message: "Invalid plant ID."
            });
        }

        const result = await pool.query(
            `SELECT
                plants.id,
                plants.name,
                plants.description,
                plants.price,
                plants.image_url,
                plants.stock,
                plants.category_id,
                categories.name AS category,
                plants.is_active,
                plants.created_at
             FROM plants
             LEFT JOIN categories
                ON plants.category_id = categories.id
             WHERE plants.id = $1`,
            [Number(id)]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Plant not found."
            });
        }

        return res.status(200).json({
            success: true,
            plant: result.rows[0]
        });

    } catch (error) {
        console.error(
            "Admin plant details error:",
            error.code || error.name
        );

        return res.status(500).json({
            success: false,
            message: "Unable to fetch plant details."
        });
    }
});

// ========================================
// 3. CREATE PLANT
// POST /api/admin/plants
// ========================================

router.post("/", async (req, res) => {
    try {
        const validationError = validatePlantInput(req.body);

        if (validationError) {
            return res.status(400).json({
                success: false,
                message: validationError
            });
        }

        const {
            name,
            description = null,
            price,
            image_url = null,
            category_id = null
        } = req.body;

        const numericPrice = Number(price);

        const numericCategoryId =
            category_id === undefined ||
            category_id === null ||
            category_id === ""
                ? null
                : Number(category_id);

        // Verify category exists.
        if (numericCategoryId !== null) {
            const categoryResult = await pool.query(
                "SELECT id FROM categories WHERE id = $1",
                [numericCategoryId]
            );

            if (categoryResult.rows.length === 0) {
                return res.status(400).json({
                    success: false,
                    message: "Selected category does not exist."
                });
            }
        }

        // New plants always start with zero stock.
        const result = await pool.query(
            `INSERT INTO plants (
                name,
                description,
                price,
                image_url,
                category_id,
                stock,
                is_active
            )
            VALUES ($1, $2, $3, $4, $5, 0, TRUE)
            RETURNING
                id,
                name,
                description,
                price,
                image_url,
                stock,
                category_id,
                is_active,
                created_at`,
            [
                name.trim(),
                description?.trim() || null,
                numericPrice,
                image_url?.trim() || null,
                numericCategoryId
            ]
        );

        const newPlant = result.rows[0];

        // Record administrative activity.
        await writeAdminAuditLog({
            actorAdminId: req.admin.id,
            action: "plant_created",
            details: {
                plantId: newPlant.id,
                plantName: newPlant.name
            },
            ipAddress: req.ip,
            userAgent: req.get("user-agent")
        });

        return res.status(201).json({
            success: true,
            message: "Plant created successfully.",
            plant: newPlant
        });

    } catch (error) {
        console.error(
            "Admin plant creation error:",
            error.code || error.name
        );

        return res.status(500).json({
            success: false,
            message: "Unable to create plant."
        });
    }
});

// ========================================
// 4. UPDATE PLANT
// PUT /api/admin/plants/:id
// ========================================

router.put("/:id", async (req, res) => {
    try {
        const { id } = req.params;

        // Validate plant ID.
        if (!isValidId(id)) {
            return res.status(400).json({
                success: false,
                message: "Invalid plant ID."
            });
        }

        // Validate request body before plant queries.
        const validationError = validatePlantInput(req.body);

        if (validationError) {
            return res.status(400).json({
                success: false,
                message: validationError
            });
        }

        const {
            name,
            description = null,
            price,
            image_url = null,
            category_id
        } = req.body;

        const numericCategoryId =
            category_id === undefined ||
            category_id === null ||
            category_id === ""
                ? null
                : Number(category_id);

        // Verify plant exists.
        const existingPlant = await pool.query(
            "SELECT id FROM plants WHERE id = $1",
            [Number(id)]
        );

        if (existingPlant.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Plant not found."
            });
        }

        // Verify category exists.
        if (numericCategoryId !== null) {
            const categoryResult = await pool.query(
                "SELECT id FROM categories WHERE id = $1",
                [numericCategoryId]
            );

            if (categoryResult.rows.length === 0) {
                return res.status(400).json({
                    success: false,
                    message: "Selected category does not exist."
                });
            }
        }

        // Stock and archive status cannot be modified
        // through this endpoint.
        const result = await pool.query(
            `UPDATE plants
             SET
                name = $1,
                description = $2,
                price = $3,
                image_url = $4,
                category_id = $5
             WHERE id = $6
             RETURNING
                id,
                name,
                description,
                price,
                image_url,
                stock,
                category_id,
                is_active`,
            [
                name.trim(),
                description?.trim() || null,
                Number(price),
                image_url?.trim() || null,
                numericCategoryId,
                Number(id)
            ]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Plant not found."
            });
        }

        const updatedPlant = result.rows[0];

        await writeAdminAuditLog({
            actorAdminId: req.admin.id,
            action: "plant_updated",
            details: {
                plantId: updatedPlant.id,
                plantName: updatedPlant.name
            },
            ipAddress: req.ip,
            userAgent: req.get("user-agent")
        });

        return res.status(200).json({
            success: true,
            message: "Plant updated successfully.",
            plant: updatedPlant
        });

    } catch (error) {
        console.error(
            "Admin plant update error:",
            error.code || error.name
        );

        return res.status(500).json({
            success: false,
            message: "Unable to update plant."
        });
    }
});

// ========================================
// 5. ARCHIVE PLANT
// PATCH /api/admin/plants/:id/archive
// ========================================

router.patch("/:id/archive", async (req, res) => {
    try {
        const { id } = req.params;

        if (!isValidId(id)) {
            return res.status(400).json({
                success: false,
                message: "Invalid plant ID."
            });
        }

        // Soft archive without deleting order history.
        const result = await pool.query(
            `UPDATE plants
             SET is_active = FALSE
             WHERE id = $1 AND is_active = TRUE
             RETURNING id, name, is_active`,
            [Number(id)]
        );

        if (result.rows.length === 0) {
            const existingPlant = await pool.query(
                "SELECT id FROM plants WHERE id = $1",
                [Number(id)]
            );

            if (existingPlant.rows.length === 0) {
                return res.status(404).json({
                    success: false,
                    message: "Plant not found."
                });
            }

            return res.status(409).json({
                success: false,
                message: "Plant is already archived."
            });
        }

        const archivedPlant = result.rows[0];

        await writeAdminAuditLog({
            actorAdminId: req.admin.id,
            action: "plant_archived",
            details: {
                plantId: archivedPlant.id,
                plantName: archivedPlant.name
            },
            ipAddress: req.ip,
            userAgent: req.get("user-agent")
        });

        return res.status(200).json({
            success: true,
            message: "Plant archived successfully.",
            plant: archivedPlant
        });

    } catch (error) {
        console.error(
            "Admin plant archive error:",
            error.code || error.name
        );

        return res.status(500).json({
            success: false,
            message: "Unable to archive plant."
        });
    }
});

// ========================================
// 6. RESTORE PLANT
// PATCH /api/admin/plants/:id/restore
// ========================================

router.patch("/:id/restore", async (req, res) => {
    try {
        const { id } = req.params;

        if (!isValidId(id)) {
            return res.status(400).json({
                success: false,
                message: "Invalid plant ID."
            });
        }

        // Restore without modifying inventory.
        const result = await pool.query(
            `UPDATE plants
             SET is_active = TRUE
             WHERE id = $1 AND is_active = FALSE
             RETURNING id, name, is_active`,
            [Number(id)]
        );

        if (result.rows.length === 0) {
            const existingPlant = await pool.query(
                "SELECT id FROM plants WHERE id = $1",
                [Number(id)]
            );

            if (existingPlant.rows.length === 0) {
                return res.status(404).json({
                    success: false,
                    message: "Plant not found."
                });
            }

            return res.status(409).json({
                success: false,
                message: "Plant is already active."
            });
        }

        const restoredPlant = result.rows[0];

        await writeAdminAuditLog({
            actorAdminId: req.admin.id,
            action: "plant_restored",
            details: {
                plantId: restoredPlant.id,
                plantName: restoredPlant.name
            },
            ipAddress: req.ip,
            userAgent: req.get("user-agent")
        });

        return res.status(200).json({
            success: true,
            message: "Plant restored successfully.",
            plant: restoredPlant
        });

    } catch (error) {
        console.error(
            "Admin plant restore error:",
            error.code || error.name
        );

        return res.status(500).json({
            success: false,
            message: "Unable to restore plant."
        });
    }
});

// ========================================
// EXPORT ROUTER
// ========================================

module.exports = router;
