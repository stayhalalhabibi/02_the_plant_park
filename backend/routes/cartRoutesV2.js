
"use strict";

const express = require("express");
const pool = require("../config/db");

const authMiddleware = require(
    "../middleware/authMiddleware"
);

const {
    calculatePricing
} = require("../utils/pricing");

const {
    acquireCheckoutLock
} = require("../utils/checkoutIdempotency");

const {
    POSTGRES_INT_MAX,
    isValidIntId,
    isValidQuantity,
    isValidStock,
    isPlainObject
} = require("../utils/inputValidation");

const router = express.Router();

// ======================================================
// 1. SHARED HELPERS
// ======================================================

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
        error?.code ||
        error?.name ||
        "UnknownError"
    );
}

function result(status, body) {

    return { status, body };
}

// ======================================================
// 2. RESERVATION-AWARE INVENTORY
// ======================================================

function getAvailableStock(plant) {

    if (
        !plant ||
        !isValidStock(plant.stock) ||
        !isValidStock(plant.reserved_stock) ||
        plant.reserved_stock > plant.stock
    ) {

        throw new Error(
            "Invalid stored inventory"
        );
    }

    return plant.stock - plant.reserved_stock;
}

// ======================================================
// 3. SHARED CUSTOMER TRANSACTION
// ======================================================

async function runTransaction(
    customerId,
    operation
) {

    if (!isValidIntId(customerId)) {

        throw new Error(
            "Invalid customer identity"
        );
    }

    const client = await pool.connect();

    let transactionStarted = false;
    let discard = false;

    try {

        await client.query(
            "BEGIN ISOLATION LEVEL READ COMMITTED"
        );

        transactionStarted = true;

        await client.query(
            "SET LOCAL lock_timeout = '5s'"
        );

        await client.query(
            "SET LOCAL statement_timeout = '15s'"
        );

        // Same advisory lock used by checkout.
        // Namespace: 90211.

        await acquireCheckoutLock(
            client,
            customerId
        );

        const response = await operation(
            client
        );

        if (response.status >= 400) {

            await client.query("ROLLBACK");

        } else {

            await client.query("COMMIT");
        }

        transactionStarted = false;

        return response;

    } catch (error) {

        // Conservatively discard connections after
        // unexpected transaction failures.

        discard = true;

        if (transactionStarted) {

            try {

                await client.query("ROLLBACK");

            } catch (rollbackError) {

                logError(
                    "Cart rollback failed:",
                    rollbackError
                );
            }
        }

        throw error;

    } finally {

        client.release(discard);
    }
}

// ======================================================
// 4. SAFE ERROR RESPONSE
// ======================================================

function sendError(res, message, error) {

    logError(message, error);

    if (
        error?.code === "55P03" ||
        error?.code === "40P01" ||
        error?.code === "40001" ||
        error?.code === "57014"
    ) {

        return res.status(503).json({
            code: "CART_TEMPORARILY_BUSY",
            message:
                "Your cart is temporarily busy. Please refresh before retrying."
        });
    }

    return res.status(500).json({
        message
    });
}

// ======================================================
// 5. GET CART PRICING PREVIEW
// ======================================================

router.get(
    "/pricing",
    authMiddleware,
    async (req, res) => {

        try {

            const query = await pool.query(
                `
                SELECT
                    p.price,
                    ci.quantity,
                    (p.price * ci.quantity)
                        AS subtotal
                FROM public.cart_items ci
                JOIN public.plants p
                    ON ci.plant_id = p.id
                WHERE ci.user_id = $1
                ORDER BY ci.id ASC
                `,
                [req.user.id]
            );

            // Empty carts have no payable amount.
            // Preserve strict non-empty validation
            // inside the pricing engine.

            if (query.rows.length === 0) {

                return res.status(200).json({
                    pricing: {
                        subtotal_amount: "0.00",
                        bundle_discount: "0.00",
                        percentage_discount: "0.00",
                        shipping_fee: "0.00",
                        total_amount: "0.00"
                    }
                });
            }

            const pricing = calculatePricing(
                query.rows
            );

            return res.json({ pricing });

        } catch (error) {

            return sendError(
                res,
                "Failed to calculate cart pricing",
                error
            );
        }
    }
);

// ======================================================
// 6. GET USER CART
// ======================================================

router.get(
    "/",
    authMiddleware,
    async (req, res) => {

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
                    (p.price * ci.quantity)
                        AS subtotal,
                    p.stock,
                    p.reserved_stock,
                    (p.stock - p.reserved_stock)
                        AS available_stock,
                    p.is_active
                FROM public.cart_items ci
                JOIN public.plants p
                    ON ci.plant_id = p.id
                WHERE ci.user_id = $1
                ORDER BY ci.id ASC
                `,
                [req.user.id]
            );

            return res.json(query.rows);

        } catch (error) {

            return sendError(
                res,
                "Failed to fetch cart",
                error
            );
        }
    }
);

// ======================================================
// 7. ADD ITEM TO CART
// ======================================================

router.post(
    "/",
    authMiddleware,
    async (req, res) => {

        if (
            !hasAllowedFields(
                req.body,
                ["plant_id", "quantity"]
            )
        ) {

            return res.status(400).json({
                message:
                    "Invalid cart request body"
            });
        }

        const {
            plant_id,
            quantity
        } = req.body;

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

        const requestedQuantity =
            Number(quantity);

        try {

            const response =
                await runTransaction(
                    userId,
                    async client => {

                        // A. Lock plant after customer lock.

                        const plantResult =
                            await client.query(
                                `
                                SELECT
                                    id,
                                    name,
                                    price,
                                    stock,
                                    reserved_stock,
                                    is_active
                                FROM public.plants
                                WHERE id = $1
                                FOR UPDATE
                                `,
                                [plantId]
                            );

                        if (
                            plantResult.rows.length === 0
                        ) {

                            return result(404, {
                                message:
                                    "Plant not found"
                            });
                        }

                        const plant =
                            plantResult.rows[0];

                        if (
                            plant.is_active !== true
                        ) {

                            return result(409, {
                                message:
                                    "This plant is currently unavailable."
                            });
                        }

                        // B. Calculate actual availability.

                        const availableStock =
                            getAvailableStock(plant);

                        // C. Lock customer's cart item.

                        const existingResult =
                            await client.query(
                                `
                                SELECT id, quantity
                                FROM public.cart_items
                                WHERE user_id = $1
                                  AND plant_id = $2
                                FOR UPDATE
                                `,
                                [userId, plantId]
                            );

                        if (
                            existingResult.rows.length > 1
                        ) {

                            throw new Error(
                                "Duplicate cart item"
                            );
                        }

                        const existingQuantity =
                            existingResult.rows.length
                                ? existingResult.rows[0]
                                    .quantity
                                : 0;

                        if (
                            existingResult.rows.length &&
                            !isValidQuantity(
                                existingQuantity
                            )
                        ) {

                            throw new Error(
                                "Invalid stored cart quantity"
                            );
                        }

                        const totalQuantity =
                            Number(existingQuantity) +
                            requestedQuantity;

                        if (
                            totalQuantity >
                            POSTGRES_INT_MAX
                        ) {

                            return result(400, {
                                message:
                                    "Cart quantity exceeds the allowed limit"
                            });
                        }

                        // D. Validate available stock.

                        if (
                            totalQuantity >
                            availableStock
                        ) {

                            return result(409, {
                                message:
                                    `Only ${availableStock} units available in stock`,

                                available_stock:
                                    availableStock,

                                cart_quantity:
                                    Number(
                                        existingQuantity
                                    )
                            });
                        }

                        // E. Insert or update cart.

                        const inserted =
                            await client.query(
                                `
                                INSERT INTO public.cart_items
                                    (
                                        user_id,
                                        plant_id,
                                        quantity
                                    )
                                VALUES ($1, $2, $3)
                                ON CONFLICT (
                                    user_id,
                                    plant_id
                                )
                                DO UPDATE SET quantity =
                                    cart_items.quantity +
                                    EXCLUDED.quantity
                                RETURNING *
                                `,
                                [
                                    userId,
                                    plantId,
                                    requestedQuantity
                                ]
                            );

                        if (
                            inserted.rows.length !== 1
                        ) {

                            throw new Error(
                                "Cart insertion returned no item"
                            );
                        }

                        return result(201, {
                            message:
                                "Item added to cart",

                            cartItem:
                                inserted.rows[0]
                        });
                    }
                );

            return res
                .status(response.status)
                .json(response.body);

        } catch (error) {

            return sendError(
                res,
                "Failed to add item to cart",
                error
            );
        }
    }
);

// ======================================================
// 8. UPDATE CART ITEM QUANTITY
// ======================================================

router.put(
    "/:id",
    authMiddleware,
    async (req, res) => {

        if (
            !hasAllowedFields(
                req.body,
                ["quantity"]
            )
        ) {

            return res.status(400).json({
                message:
                    "Invalid cart request body"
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

        const cartItemId =
            Number(req.params.id);

        const requestedQuantity =
            Number(quantity);

        try {

            const response =
                await runTransaction(
                    userId,
                    async client => {

                        // A. Identify customer-owned item.

                        const lookup =
                            await client.query(
                                `
                                SELECT plant_id
                                FROM public.cart_items
                                WHERE id = $1
                                  AND user_id = $2
                                `,
                                [
                                    cartItemId,
                                    userId
                                ]
                            );

                        if (
                            lookup.rows.length === 0
                        ) {

                            return result(404, {
                                message:
                                    "Cart item not found"
                            });
                        }

                        const plantId =
                            lookup.rows[0].plant_id;

                        if (
                            !isValidIntId(plantId)
                        ) {

                            throw new Error(
                                "Invalid stored plant ID"
                            );
                        }

                        // B. Lock plant first.

                        const plantResult =
                            await client.query(
                                `
                                SELECT
                                    id,
                                    stock,
                                    reserved_stock,
                                    is_active
                                FROM public.plants
                                WHERE id = $1
                                FOR UPDATE
                                `,
                                [plantId]
                            );

                        if (
                            plantResult.rows.length === 0
                        ) {

                            return result(404, {
                                message:
                                    "Plant not found"
                            });
                        }

                        // C. Lock and recheck cart item.

                        const cartResult =
                            await client.query(
                                `
                                SELECT
                                    id,
                                    plant_id,
                                    quantity
                                FROM public.cart_items
                                WHERE id = $1
                                  AND user_id = $2
                                  AND plant_id = $3
                                FOR UPDATE
                                `,
                                [
                                    cartItemId,
                                    userId,
                                    plantId
                                ]
                            );

                        if (
                            cartResult.rows.length === 0
                        ) {

                            return result(404, {
                                message:
                                    "Cart item not found"
                            });
                        }

                        const plant =
                            plantResult.rows[0];

                        if (
                            plant.is_active !== true
                        ) {

                            return result(409, {
                                message:
                                    "This plant is archived and cannot be purchased."
                            });
                        }

                        const availableStock =
                            getAvailableStock(plant);

                        // D. Validate requested quantity.

                        if (
                            requestedQuantity >
                            availableStock
                        ) {

                            return result(409, {
                                message:
                                    `Only ${availableStock} units available in stock`,

                                available_stock:
                                    availableStock
                            });
                        }

                        // E. Update owned cart item.

                        const updated =
                            await client.query(
                                `
                                UPDATE public.cart_items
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

                        if (
                            updated.rows.length === 0
                        ) {

                            return result(404, {
                                message:
                                    "Cart item not found"
                            });
                        }

                        return result(200, {
                            message:
                                "Cart quantity updated",

                            cartItem:
                                updated.rows[0]
                        });
                    }
                );

            return res
                .status(response.status)
                .json(response.body);

        } catch (error) {

            return sendError(
                res,
                "Failed to update cart",
                error
            );
        }
    }
);

// ======================================================
// 9. REMOVE CART ITEM
// ======================================================

router.delete(
    "/:id",
    authMiddleware,
    async (req, res) => {

        if (
            !isValidIntId(req.params.id)
        ) {

            return res.status(400).json({
                message:
                    "Invalid cart item ID"
            });
        }

        const userId = req.user.id;

        const cartItemId =
            Number(req.params.id);

        try {

            const response =
                await runTransaction(
                    userId,
                    async client => {

                        // Customer lock is already held.
                        // No plant lock is required because
                        // deletion does not modify inventory.

                        const deleted =
                            await client.query(
                                `
                                DELETE FROM public.cart_items
                                WHERE id = $1
                                  AND user_id = $2
                                RETURNING *
                                `,
                                [
                                    cartItemId,
                                    userId
                                ]
                            );

                        if (
                            deleted.rows.length === 0
                        ) {

                            return result(404, {
                                message:
                                    "Cart item not found"
                            });
                        }

                        return result(200, {
                            message:
                                "Item removed from cart",

                            cartItem:
                                deleted.rows[0]
                        });
                    }
                );

            return res
                .status(response.status)
                .json(response.body);

        } catch (error) {

            return sendError(
                res,
                "Failed to remove cart item",
                error
            );
        }
    }
);

// ======================================================
// 10. EXPORT ROUTER
// ======================================================

module.exports = router;
