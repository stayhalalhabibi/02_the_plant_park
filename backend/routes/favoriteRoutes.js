
"use strict";

const express = require("express");
const pool = require("../config/db");
const authMiddleware = require("../middleware/authMiddleware");

const {
    isValidIntId,
    isPlainObject
} = require("../utils/inputValidation");

const router = express.Router();

// ========================================
// 1. SHARED HELPERS
// ========================================

function logError(message, error) {
    console.error(
        message,
        error?.code || error?.name || "UnknownError"
    );
}

async function runTransaction(operation) {
    const client = await pool.connect();

    let transactionStarted = false;
    let releaseError;

    try {
        await client.query("BEGIN");
        transactionStarted = true;

        const result = await operation(client);

        if (result.status >= 400) {
            await client.query("ROLLBACK");
        } else {
            await client.query("COMMIT");
        }

        transactionStarted = false;

        return result;

    } catch (error) {
        if (transactionStarted) {
            try {
                await client.query("ROLLBACK");
            } catch (rollbackError) {
                releaseError = rollbackError;

                logError(
                    "Favorites rollback failed:",
                    rollbackError
                );
            }
        }

        throw error;

    } finally {
        client.release(releaseError);
    }
}

function result(status, body) {
    return { status, body };
}

// ========================================
// 2. GET USER FAVORITES
// ========================================

router.get("/", authMiddleware, async (req, res) => {
    try {
        const query = await pool.query(
            `
            SELECT
                favorites.id,
                favorites.plant_id,
                plants.name,
                plants.description,
                plants.price,
                plants.image_url,
                plants.stock,
                plants.is_active,
                categories.name AS category
            FROM favorites
            JOIN plants
                ON favorites.plant_id = plants.id
            LEFT JOIN categories
                ON plants.category_id = categories.id
            WHERE favorites.user_id = $1
            ORDER BY favorites.id ASC
            `,
            [req.user.id]
        );

        return res.json(query.rows);

    } catch (error) {
        logError("Error fetching favorites:", error);

        return res.status(500).json({
            message: "Failed to fetch favorites"
        });
    }
});

// ========================================
// 3. ADD PLANT TO FAVORITES
// ========================================

router.post("/", authMiddleware, async (req, res) => {
    if (
        !isPlainObject(req.body) ||
        !Object.keys(req.body).every(
            key => key === "plant_id"
        )
    ) {
        return res.status(400).json({
            message: "Invalid favorite request body"
        });
    }

    const { plant_id } = req.body;

    if (!isValidIntId(plant_id)) {
        return res.status(400).json({
            message: "A valid plant ID is required"
        });
    }

    const plantId = Number(plant_id);
    const userId = req.user.id;

    try {
        const response = await runTransaction(
            async client => {

                // Prevent concurrent archive or deletion
                // while the favorite is being created.
                const plantResult = await client.query(
                    `
                    SELECT id, name, is_active
                    FROM plants
                    WHERE id = $1
                    FOR SHARE
                    `,
                    [plantId]
                );

                if (plantResult.rows.length === 0) {
                    return result(404, {
                        message: "Plant not found"
                    });
                }

                const plant = plantResult.rows[0];

                if (plant.is_active !== true) {
                    return result(409, {
                        message:
                            "This plant is currently unavailable."
                    });
                }

                const inserted = await client.query(
                    `
                    INSERT INTO favorites
                        (user_id, plant_id)
                    VALUES ($1, $2)
                    ON CONFLICT (user_id, plant_id)
                    DO NOTHING
                    RETURNING *
                    `,
                    [userId, plantId]
                );

                if (inserted.rows.length === 0) {
                    return result(409, {
                        message:
                            "Plant already in favorites"
                    });
                }

                return result(201, {
                    message:
                        "Plant added to favorites",

                    favorite: inserted.rows[0]
                });
            }
        );

        return res
            .status(response.status)
            .json(response.body);

    } catch (error) {
        logError("Error adding favorite:", error);

        return res.status(500).json({
            message: "Failed to add favorite"
        });
    }
});

// ========================================
// 4. REMOVE PLANT FROM FAVORITES
// ========================================

router.delete("/:id", authMiddleware, async (req, res) => {
    if (!isValidIntId(req.params.id)) {
        return res.status(400).json({
            message: "Invalid favorite ID"
        });
    }

    try {
        const query = await pool.query(
            `
            DELETE FROM favorites
            WHERE id = $1
            AND user_id = $2
            RETURNING *
            `,
            [
                Number(req.params.id),
                req.user.id
            ]
        );

        if (query.rows.length === 0) {
            return res.status(404).json({
                message: "Favorite not found"
            });
        }

        return res.json({
            message:
                "Plant removed from favorites",

            favorite: query.rows[0]
        });

    } catch (error) {
        logError("Error removing favorite:", error);

        return res.status(500).json({
            message: "Failed to remove favorite"
        });
    }
});

module.exports = router;
