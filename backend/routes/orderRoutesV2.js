
"use strict";

// ======================================================
// THE PLANT PARK
// SECURE ORDER ROUTES V2
// Candidate router - not mounted in server.js yet.
// ======================================================

const express = require("express");

const pool = require("../config/db");

const authMiddleware =
    require("../middleware/authMiddleware");

const {
    OrderError,
    runTransaction,
    serializeOrder,
    createOrder,
    getOrder
} = require("../utils/orderLifecycle");

const {
    CheckoutError,
    validateIdempotencyKey,
    normalizeCheckoutRequest
} = require("../utils/checkoutIdempotency");

const {
    InventoryError
} = require("../utils/inventoryReservation");

const {
    isValidIntId,
    parsePagination
} = require("../utils/inputValidation");

const router = express.Router();

// ======================================================
// 1. SAFE ERROR RESPONSES
// ======================================================

const PUBLIC_ERRORS = new Map([
    [
        "INVALID_ID",
        [400, "Invalid order or customer ID."]
    ],
    [
        "INVALID_CUSTOMER_ID",
        [400, "Invalid customer identity."]
    ],
    [
        "INVALID_IDEMPOTENCY_KEY",
        [400, "A valid checkout idempotency key is required."]
    ],
    [
        "INVALID_SHIPPING_ADDRESS",
        [400, "A valid shipping address is required."]
    ],
    [
        "INVALID_CHECKOUT_REQUEST",
        [400, "Invalid checkout request."]
    ],
    [
        "UNSUPPORTED_CHECKOUT_FIELD",
        [400, "Checkout contains unsupported fields."]
    ],
    [
        "EMPTY_CART",
        [400, "Cart is empty."]
    ],
    [
        "ORDER_NOT_FOUND",
        [404, "Order not found."]
    ],
    [
        "IDEMPOTENCY_CONFLICT",
        [409, "Checkout key was used for a different request."]
    ],
    [
        "PENDING_CHECKOUT_EXISTS",
        [409, "Resolve your existing checkout first."]
    ],
    [
        "CART_CHANGED",
        [409, "Your cart changed. Please retry."]
    ],
    [
        "PLANT_NOT_FOUND",
        [409, "A requested plant is unavailable."]
    ],
    [
        "PLANT_UNAVAILABLE",
        [409, "A requested plant is unavailable."]
    ],
    [
        "INSUFFICIENT_STOCK",
        [409, "Insufficient available inventory."]
    ],
    [
        "RESERVATION_FAILED",
        [409, "Inventory reservation failed. Please retry."]
    ]
]);

const TEMPORARY_DB_ERRORS = new Set([
    "40001",
    "40P01",
    "55P03",
    "57014",
    "53300",
    "57P01",
    "57P02",
    "57P03",
    "ECONNREFUSED",
    "ECONNRESET",
    "ETIMEDOUT",
    "EPIPE"
]);

function sendError(res, error, operation) {

    res.set("Cache-Control", "no-store");

    if (
        require("../utils/orderLifecycle")
            .isUncertainCommitError(error)
    ) {

        const checkoutRecovery =
            operation === "create_order";

        return res.status(503).json({

            code: "DATABASE_COMMIT_UNCERTAIN",

            message: checkoutRecovery

                ? "Checkout outcome is unconfirmed. Preserve the original idempotency key and checkout details. Do not initiate another payment."

                : "The database operation could not be confirmed.",

            recovery_required: true,

            commit_outcome: "unknown",

            safe_to_retry_automatically: false,

            recovery_action: checkoutRecovery

                ? "reuse_original_checkout_key"

                : "check_operation_status"

        });

    }

const isKnownError =
        error instanceof OrderError ||
        error instanceof CheckoutError ||
        error instanceof InventoryError;

    if (
        isKnownError &&
        PUBLIC_ERRORS.has(error.code)
    ) {

        const [status, message] =
            PUBLIC_ERRORS.get(error.code);

        return res.status(status).json({
            code: error.code,
            message
        });
    }

    const code = error?.code;

    const temporary =
        TEMPORARY_DB_ERRORS.has(code) ||
        (
            typeof code === "string" &&
            /^08[A-Z0-9]{3}$/.test(code)
        );

    // Never log request bodies, tokens, addresses,
    // database credentials or raw database errors.

    console.error("[Order Routes V2]", {
        operation,
        category: temporary
            ? "TEMPORARY_DATABASE_FAILURE"
            : "INTERNAL_FAILURE"
    });

    if (temporary) {

        return res.status(503).json({
            code: "ORDER_SERVICE_UNAVAILABLE",
            message:
                "Order service is temporarily unavailable. Please retry."
        });
    }

    return res.status(500).json({
        code: "INTERNAL_ORDER_ERROR",
        message: "Unable to process your order request."
    });
}

// ======================================================
// 2. CUSTOMER AUTHENTICATION
// ======================================================

router.use((req, res, next) => {

    res.set("Cache-Control", "no-store");

    return next();
});

router.use(authMiddleware);

// ======================================================
// 3. GET CUSTOMER ORDER HISTORY
// GET /api/orders
// ======================================================

router.get("/", async (req, res) => {

    try {

        const pagination =
            parsePagination(req.query);

        if (!pagination) {

            return res.status(400).json({
                code: "INVALID_PAGINATION",
                message: "Invalid pagination parameters."
            });
        }

        const { page, limit, offset } =
            pagination;

        const result = await runTransaction(
            pool,
            async client => {

                return client.query(
                    `
                    SELECT
                        id,
                        total_amount,
                        subtotal_amount,
                        bundle_discount,
                        percentage_discount,
                        shipping_fee,
                        status,
                        payment_status,
                        inventory_deducted,
                        shipping_address,
                        reservation_status,
                        reserved_at,
                        reservation_expires_at,
                        reservation_released_at,
                        created_at
                    FROM public.orders
                    WHERE user_id = $1
                    ORDER BY
                        created_at DESC NULLS LAST,
                        id DESC
                    LIMIT $2
                    OFFSET $3
                    `,
                    [
                        req.user.id,
                        limit + 1,
                        offset
                    ]
                );
            }
        );

        const hasMore =
            result.rows.length > limit;

        const orders = result.rows
            .slice(0, limit)
            .map(serializeOrder);

        res.set("X-Page", String(page));

        res.set("X-Limit", String(limit));

        res.set(
            "X-Has-More",
            String(hasMore)
        );

        // Preserve the existing array response.

        return res.status(200).json(orders);

    } catch (error) {

        return sendError(
            res,
            error,
            "list_orders"
        );
    }
});

// ======================================================
// 4. GET CUSTOMER-OWNED ORDER
// GET /api/orders/:id
// ======================================================

router.get("/:id", async (req, res) => {

    try {

        if (!isValidIntId(req.params.id)) {

            return res.status(400).json({
                code: "INVALID_ID",
                message: "Invalid order ID."
            });
        }

        const result = await getOrder(
            pool,
            req.user.id,
            Number(req.params.id)
        );

        return res.status(200).json({
            order: result.order,
            items: result.items
        });

    } catch (error) {

        return sendError(
            res,
            error,
            "get_order"
        );
    }
});

// ======================================================
// 5. CREATE RESERVED CHECKOUT
// POST /api/orders
// ======================================================

router.post("/", async (req, res) => {

    try {

        // Reject repeated Idempotency-Key headers.

        const headerValues =
            req.headersDistinct?.["idempotency-key"];

        if (
            Array.isArray(headerValues) &&
            headerValues.length !== 1
        ) {

            return res.status(400).json({
                code: "INVALID_IDEMPOTENCY_KEY",
                message:
                    "Exactly one checkout idempotency key is required."
            });
        }

        // Validate before opening a database transaction.

        const idempotencyKey =
            validateIdempotencyKey(
                req.get("Idempotency-Key")
            );

        const body =
            normalizeCheckoutRequest(req.body);

        // Business logic remains inside orderLifecycle.

        const result = await createOrder(
            pool,
            req.user.id,
            idempotencyKey,
            body
        );

        const status =
            result.replayed ? 200 : 201;

        const message =
            result.replayed
                ? "Existing checkout retrieved."
                : "Order created successfully. Payment is pending.";

        return res.status(status).json({
            message,
            replayed: result.replayed,
            order: result.order,
            items: result.items
        });

    } catch (error) {

        return sendError(
            res,
            error,
            "create_order"
        );
    }
});

// ======================================================
// 6. EXPORT CANDIDATE ROUTER
// ======================================================

module.exports = router;
