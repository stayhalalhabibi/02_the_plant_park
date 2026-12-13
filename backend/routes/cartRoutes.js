
"use strict";

const express = require("express");
const pool = require("../config/db");
const authMiddleware = require("../middleware/authMiddleware");
const { calculatePricing } = require("../utils/pricing");

const {
    POSTGRES_INT_MAX,
    isValidIntId,
    isValidQuantity,
    isValidStock,
    isPlainObject
} = require("../utils/inputValidation");

const router = express.Router();

// ========================================
// 1. SHARED HELPERS
// ========================================

function hasAllowedFields(body, allowedFields) {
    return (
        isPlainObject(body) &&
        Object.keys(body).every(
            key => allowedFields.includes(key)
        )
    );
}

function logError(message, error) {
    console.error(
        message,
        error?.code || error?.name || "UnknownError"
    );
}

// Execute a transaction and release its connection.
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
                    "Cart rollback failed:",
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
// 2. GET CART PRICING PREVIEW
// ========================================

router.get("/pricing", authMiddleware, async (req, res) => {
    try {
        const query = await pool.query(
            `
            SELECT
                p.price,
                ci.quantity,
                (p.price * ci.quantity) AS subtotal
            FROM cart_items ci
            JOIN plants p ON ci.plant_id = p.id
            WHERE ci.user_id = $1
            ORDER BY ci.id ASC
            `,
            [req.user.id]
        );

        const pricing = calculatePricing(query.rows);

        return res.json({ pricing });

    } catch (error) {
        logError("Error calculating cart pricing:", error);

        return res.status(500).json({
            message: "Failed to calculate cart pricing"
        });
    }
});

// ========================================
// 3. GET USER CART
// ========================================

router.get("/", authMiddleware, async (req, res) => {
    try {
        const query = await pool.query(
            `
            SELECT
                ci.id,
                ci.plant_id,
                p.name,
                p.description,
                p.price,
                p.image_url,
                ci.quantity,
                (p.price * ci.quantity) AS subtotal,
                p.stock,
                p.is_active
            FROM cart_items ci
            JOIN plants p ON ci.plant_id = p.id
            WHERE ci.user_id = $1
            ORDER BY ci.id ASC
            `,
            [req.user.id]
        );

        return res.json(query.rows);

    } catch (error) {
        logError("Error fetching cart:", error);

        return res.status(500).json({
            message: "Failed to fetch cart"
        });
    }
});

// ========================================
// 4. ADD ITEM TO CART
// ========================================

router.post("/", authMiddleware, async (req, res) => {
    if (
        !hasAllowedFields(
            req.body,
            ["plant_id", "quantity"]
        )
    ) {
        return res.status(400).json({
            message: "Invalid cart request body"
        });
    }

    const { plant_id, quantity } = req.body;

    if (
        !isValidIntId(plant_id) ||
        !isValidQuantity(quantity)
    ) {
        return res.status(400).json({
            message:
                "Plant ID and a positive whole-number quantity are required"
        });
    }

    const userId = req.user.id;
    const plantId = Number(plant_id);
    const requestedQuantity = Number(quantity);

    try {
        const response = await runTransaction(
            async client => {

                // Always lock the plant before the cart item.
                const plantResult = await client.query(
                    `
                    SELECT id, name, price, stock, is_active
                    FROM plants
                    WHERE id = $1
                    FOR UPDATE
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

                const existingResult = await client.query(
                    `
                    SELECT id, quantity
                    FROM cart_items
                    WHERE user_id = $1
                    AND plant_id = $2
                    FOR UPDATE
                    `,
                    [userId, plantId]
                );

                const existingQuantity =
                    existingResult.rows.length > 0
                        ? existingResult.rows[0].quantity
                        : 0;

                if (
                    existingResult.rows.length > 0 &&
                    !isValidQuantity(existingQuantity)
                ) {
                    throw new Error(
                        "Invalid stored cart quantity"
                    );
                }

                const totalQuantity =
                    Number(existingQuantity) +
                    requestedQuantity;

                // Prevent PostgreSQL INTEGER overflow.
                if (totalQuantity > POSTGRES_INT_MAX) {
                    return result(400, {
                        message:
                            "Cart quantity exceeds the allowed limit"
                    });
                }

                const availableStock =
                    isValidStock(plant.stock)
                        ? plant.stock
                        : 0;

                if (totalQuantity > availableStock) {
                    return result(409, {
                        message:
                            `Only ${availableStock} units available in stock`,

                        available_stock: availableStock,

                        cart_quantity:
                            Number(existingQuantity)
                    });
                }

                const inserted = await client.query(
                    `
                    INSERT INTO cart_items
                        (user_id, plant_id, quantity)
                    VALUES ($1, $2, $3)
                    ON CONFLICT (user_id, plant_id)
                    DO UPDATE SET quantity =
                        cart_items.quantity + EXCLUDED.quantity
                    RETURNING *
                    `,
                    [
                        userId,
                        plantId,
                        requestedQuantity
                    ]
                );

                if (inserted.rows.length !== 1) {
                    throw new Error(
                        "Cart insertion returned no item"
                    );
                }

                return result(201, {
                    message: "Item added to cart",
                    cartItem: inserted.rows[0]
                });
            }
        );

        return res
            .status(response.status)
            .json(response.body);

    } catch (error) {
        logError("Error adding item to cart:", error);

        return res.status(500).json({
            message: "Failed to add item to cart"
        });
    }
});

// ========================================
// 5. UPDATE CART ITEM QUANTITY
// ========================================

router.put("/:id", authMiddleware, async (req, res) => {
    if (!hasAllowedFields(req.body, ["quantity"])) {
        return res.status(400).json({
            message: "Invalid cart request body"
        });
    }

    const { quantity } = req.body;

    if (
        !isValidIntId(req.params.id) ||
        !isValidQuantity(quantity)
    ) {
        return res.status(400).json({
            message:
                "Cart item ID and a positive whole-number quantity are required"
        });
    }

    const userId = req.user.id;
    const cartItemId = Number(req.params.id);
    const requestedQuantity = Number(quantity);

    try {
        const response = await runTransaction(
            async client => {

                // Identify the customer's cart item.
                // Do not lock it before locking the plant.
                const lookup = await client.query(
                    `
                    SELECT plant_id
                    FROM cart_items
                    WHERE id = $1
                    AND user_id = $2
                    `,
                    [cartItemId, userId]
                );

                if (lookup.rows.length === 0) {
                    return result(404, {
                        message: "Cart item not found"
                    });
                }

                const plantId = lookup.rows[0].plant_id;

                // Match the lock order used by POST.
                const plantResult = await client.query(
                    `
                    SELECT id, stock, is_active
                    FROM plants
                    WHERE id = $1
                    FOR UPDATE
                    `,
                    [plantId]
                );

                if (plantResult.rows.length === 0) {
                    return result(404, {
                        message: "Plant not found"
                    });
                }

                // Recheck ownership and identity after locking.
                const cartResult = await client.query(
                    `
                    SELECT id, plant_id, quantity
                    FROM cart_items
                    WHERE id = $1
                    AND user_id = $2
                    AND plant_id = $3
                    FOR UPDATE
                    `,
                    [cartItemId, userId, plantId]
                );

                if (cartResult.rows.length === 0) {
                    return result(404, {
                        message: "Cart item not found"
                    });
                }

                const plant = plantResult.rows[0];

                if (plant.is_active !== true) {
                    return result(409, {
                        message:
                            "This plant is archived and cannot be purchased."
                    });
                }

                const availableStock =
                    isValidStock(plant.stock)
                        ? plant.stock
                        : 0;

                if (requestedQuantity > availableStock) {
                    return result(409, {
                        message:
                            `Only ${availableStock} units available in stock`,

                        available_stock: availableStock
                    });
                }

                const updated = await client.query(
                    `
                    UPDATE cart_items
                    SET quantity = $1
                    WHERE id = $2
                    AND user_id = $3
                    AND plant_id = $4
                    RETURNING *
                    `,
                    [
                        requestedQuantity,
                        cartItemId,
                        userId,
                        plantId
                    ]
                );

                if (updated.rows.length === 0) {
                    return result(404, {
                        message: "Cart item not found"
                    });
                }

                return result(200, {
                    message: "Cart quantity updated",
                    cartItem: updated.rows[0]
                });
            }
        );

        return res
            .status(response.status)
            .json(response.body);

    } catch (error) {
        logError("Error updating cart:", error);

        return res.status(500).json({
            message: "Failed to update cart"
        });
    }
});

// ========================================
// 6. REMOVE CART ITEM
// ========================================

router.delete("/:id", authMiddleware, async (req, res) => {
    if (!isValidIntId(req.params.id)) {
        return res.status(400).json({
            message: "Invalid cart item ID"
        });
    }

    try {
        const query = await pool.query(
            `
            DELETE FROM cart_items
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
                message: "Cart item not found"
            });
        }

        return res.json({
            message: "Item removed from cart",
            cartItem: query.rows[0]
        });

    } catch (error) {
        logError("Error removing cart item:", error);

        return res.status(500).json({
            message: "Failed to remove cart item"
        });
    }
});

module.exports = router;
