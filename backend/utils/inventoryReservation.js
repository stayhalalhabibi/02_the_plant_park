
"use strict";

// ======================================================
// THE PLANT PARK
// INVENTORY RESERVATION SERVICE
// ======================================================

const {
    POSTGRES_INT_MAX,
    isValidIntId,
    isValidQuantity,
    isValidStock,
    isPlainObject
} = require("./inputValidation");

// Proposed reservation duration.
// Subject to client approval before production.

const DEFAULT_RESERVATION_MINUTES = 15;

// ======================================================
// 1. CUSTOM INVENTORY ERROR
// ======================================================

class InventoryError extends Error {

    constructor(code, message, details = null) {

        super(message);

        this.name = "InventoryError";
        this.code = code;
        this.details = details;
    }
}

// ======================================================
// 2. VALIDATE TRANSACTION CLIENT
// ======================================================

// The caller MUST supply a PostgreSQL client with an
// active transaction. This utility does not commit,
// roll back, or release the caller's connection.

function validateClient(client) {

    if (
        !client ||
        typeof client.query !== "function" ||
        typeof client.release !== "function"
    ) {
        throw new InventoryError(
            "INVALID_CLIENT",
            "A dedicated database transaction client is required."
        );
    }
}

// ======================================================
// 3. AGGREGATE AND VALIDATE ORDER ITEMS
// ======================================================

function aggregateItems(items) {

    if (!Array.isArray(items) || items.length === 0) {

        throw new InventoryError(
            "EMPTY_ITEMS",
            "Inventory items are required."
        );
    }

    const quantities = new Map();

    for (const item of items) {

        if (
            !isPlainObject(item) ||
            !isValidIntId(item.plant_id) ||
            !isValidQuantity(item.quantity)
        ) {

            throw new InventoryError(
                "INVALID_ITEM",
                "Invalid plant ID or quantity."
            );
        }

        const plantId = Number(item.plant_id);

        const quantity = Number(item.quantity);

        const existingQuantity =
            quantities.get(plantId) || 0;

        const totalQuantity =
            existingQuantity + quantity;

        if (
            !Number.isSafeInteger(totalQuantity) ||
            totalQuantity > POSTGRES_INT_MAX
        ) {

            throw new InventoryError(
                "QUANTITY_OVERFLOW",
                "Total plant quantity exceeds the allowed limit."
            );
        }

        quantities.set(plantId, totalQuantity);
    }

    // Always use ascending plant IDs.

    return Array.from(
        quantities,
        ([plant_id, quantity]) => ({
            plant_id,
            quantity
        })
    ).sort(
        (a, b) => a.plant_id - b.plant_id
    );
}

// ======================================================
// 4. VALIDATE DATABASE INVENTORY
// ======================================================

function assertValidInventory(plant) {

    if (
        !plant ||
        !isValidIntId(plant.id) ||
        !isValidStock(plant.stock) ||
        !isValidStock(plant.reserved_stock) ||
        plant.reserved_stock > plant.stock ||
        typeof plant.is_active !== "boolean"
    ) {

        throw new InventoryError(
            "INVALID_INVENTORY",
            "Invalid inventory state detected."
        );
    }

    return plant.stock - plant.reserved_stock;
}

// ======================================================
// 5. LOCK INVENTORY RECORDS
// ======================================================

async function lockInventory(client, items) {

    validateClient(client);

    const normalizedItems = aggregateItems(items);

    const plantIds = normalizedItems.map(
        item => item.plant_id
    );

    const result = await client.query(
        `
        SELECT
            id,
            name,
            stock,
            reserved_stock,
            is_active
        FROM public.plants
        WHERE id = ANY($1::integer[])
        ORDER BY id ASC
        FOR UPDATE
        `,
        [plantIds]
    );

    const plants = new Map();

    for (const plant of result.rows) {

        assertValidInventory(plant);

        plants.set(Number(plant.id), plant);
    }

    const lockedItems = [];

    for (const item of normalizedItems) {

        const plant = plants.get(item.plant_id);

        if (!plant) {

            throw new InventoryError(
                "PLANT_NOT_FOUND",
                "A requested plant does not exist.",
                {
                    plant_id: item.plant_id
                }
            );
        }

        lockedItems.push({
            plant_id: item.plant_id,
            quantity: item.quantity,
            name: plant.name,
            stock: plant.stock,
            reserved_stock: plant.reserved_stock,
            available_stock:
                plant.stock - plant.reserved_stock,
            is_active: plant.is_active
        });
    }

    return lockedItems;
}

// ======================================================
// 6. RESERVE INVENTORY
// ======================================================

// Internal primitive.
// Caller must create the corresponding active order
// reservation in the SAME database transaction.

async function reserveInventory(client, items) {

    const lockedItems =
        await lockInventory(client, items);

    // Validate every item before changing any inventory.

    for (const item of lockedItems) {

        if (!item.is_active) {

            throw new InventoryError(
                "PLANT_UNAVAILABLE",
                "A requested plant is unavailable.",
                {
                    plant_id: item.plant_id
                }
            );
        }

        if (item.available_stock < item.quantity) {

            throw new InventoryError(
                "INSUFFICIENT_STOCK",
                "Insufficient available inventory.",
                {
                    plant_id: item.plant_id,
                    requested: item.quantity,
                    available: item.available_stock
                }
            );
        }
    }

    const reservations = [];

    for (const item of lockedItems) {

        const result = await client.query(
            `
            UPDATE public.plants
            SET reserved_stock =
                reserved_stock + $1
            WHERE id = $2
              AND is_active = TRUE
              AND stock - reserved_stock >= $1
            RETURNING
                id,
                stock,
                reserved_stock
            `,
            [
                item.quantity,
                item.plant_id
            ]
        );

        if (result.rows.length !== 1) {

            throw new InventoryError(
                "RESERVATION_FAILED",
                "Inventory reservation failed."
            );
        }

        const plant = result.rows[0];

        reservations.push({
            plant_id: plant.id,
            quantity: item.quantity,
            stock: plant.stock,
            reserved_stock: plant.reserved_stock,
            available_stock:
                plant.stock - plant.reserved_stock
        });
    }

    return reservations;
}

// ======================================================
// 7. CONSUME RESERVED INVENTORY
// ======================================================

// Internal primitive.
//
// Caller MUST:
// 1. Lock and verify the corresponding order.
// 2. Verify that its reservation is active.
// 3. Verify authoritative captured payment details.
// 4. Load quantities from persisted order_items.
// 5. Mark the reservation consumed and payment paid
//    within the SAME transaction.
//
// Never pass untrusted request quantities directly.

async function consumeReservation(client, items) {

    const lockedItems =
        await lockInventory(client, items);

    for (const item of lockedItems) {

        if (
            item.reserved_stock < item.quantity ||
            item.stock < item.quantity
        ) {

            throw new InventoryError(
                "RESERVATION_INCONSISTENT",
                "Reserved inventory cannot be consumed.",
                {
                    plant_id: item.plant_id
                }
            );
        }
    }

    const consumed = [];

    for (const item of lockedItems) {

        const result = await client.query(
            `
            UPDATE public.plants
            SET
                stock = stock - $1,
                reserved_stock =
                    reserved_stock - $1
            WHERE id = $2
              AND stock >= $1
              AND reserved_stock >= $1
            RETURNING
                id,
                stock,
                reserved_stock
            `,
            [
                item.quantity,
                item.plant_id
            ]
        );

        if (result.rows.length !== 1) {

            throw new InventoryError(
                "CONSUMPTION_FAILED",
                "Reserved inventory consumption failed."
            );
        }

        const plant = result.rows[0];

        consumed.push({
            plant_id: plant.id,
            quantity: item.quantity,
            stock: plant.stock,
            reserved_stock: plant.reserved_stock,
            available_stock:
                plant.stock - plant.reserved_stock
        });
    }

    return consumed;
}

// ======================================================
// 8. RELEASE RESERVED INVENTORY
// ======================================================

// Internal primitive.
//
// Caller MUST:
// 1. Lock the corresponding order.
// 2. Verify that its reservation is active.
// 3. Reconcile payment status before releasing stock.
// 4. Load quantities from persisted order_items.
// 5. Mark the reservation released within the
//    SAME transaction.
//
// Expiry alone is not sufficient authorization.

async function releaseReservation(client, items) {

    const lockedItems =
        await lockInventory(client, items);

    for (const item of lockedItems) {

        if (item.reserved_stock < item.quantity) {

            throw new InventoryError(
                "RESERVATION_INCONSISTENT",
                "Reserved inventory cannot be released.",
                {
                    plant_id: item.plant_id
                }
            );
        }
    }

    const released = [];

    for (const item of lockedItems) {

        const result = await client.query(
            `
            UPDATE public.plants
            SET reserved_stock =
                reserved_stock - $1
            WHERE id = $2
              AND reserved_stock >= $1
            RETURNING
                id,
                stock,
                reserved_stock
            `,
            [
                item.quantity,
                item.plant_id
            ]
        );

        if (result.rows.length !== 1) {

            throw new InventoryError(
                "RELEASE_FAILED",
                "Inventory reservation release failed."
            );
        }

        const plant = result.rows[0];

        released.push({
            plant_id: plant.id,
            quantity: item.quantity,
            stock: plant.stock,
            reserved_stock: plant.reserved_stock,
            available_stock:
                plant.stock - plant.reserved_stock
        });
    }

    return released;
}

// ======================================================
// 9. CROSS-TABLE CONSISTENCY AUDIT
// ======================================================

// Read-only diagnostic.
// Run at a consistent transaction boundary.

async function assertReservationConsistency(client) {

    validateClient(client);

    const result = await client.query(
        `
        WITH active_reservations AS (
            SELECT
                oi.plant_id,
                SUM(oi.quantity) AS expected_reserved
            FROM public.order_items oi
            JOIN public.orders o
                ON o.id = oi.order_id
            WHERE o.reservation_status = 'active'
            GROUP BY oi.plant_id
        )
        SELECT
            p.id AS plant_id,
            p.stock,
            p.reserved_stock,
            COALESCE(
                ar.expected_reserved,
                0
            ) AS expected_reserved
        FROM public.plants p
        LEFT JOIN active_reservations ar
            ON ar.plant_id = p.id
        WHERE p.reserved_stock <>
            COALESCE(ar.expected_reserved, 0)
           OR p.reserved_stock < 0
           OR p.reserved_stock > p.stock
        ORDER BY p.id ASC
        `
    );

    if (result.rows.length > 0) {

        throw new InventoryError(
            "RESERVATION_INCONSISTENT",
            "Inventory reservation inconsistency detected.",
            result.rows
        );
    }

    return true;
}

// ======================================================
// 10. EXPORTS
// ======================================================

module.exports = {
    DEFAULT_RESERVATION_MINUTES,
    InventoryError,
    aggregateItems,
    assertValidInventory,
    lockInventory,
    reserveInventory,
    consumeReservation,
    releaseReservation,
    assertReservationConsistency
};
