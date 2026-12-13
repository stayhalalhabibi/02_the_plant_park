
"use strict";

// ========================================
// 1. BUSINESS CONFIGURATION
// ========================================

const BUNDLE_SIZE = 4;
const BUNDLE_PRICE_PAISE = 119900;

const PERCENTAGE_DISCOUNT_RATE = 10;
const PERCENTAGE_DISCOUNT_THRESHOLD_PAISE = 149900;

const FREE_SHIPPING_THRESHOLD_PAISE = 49900;
const SHIPPING_FEE_PAISE = 4900;

// PostgreSQL NUMERIC(10,2)
const MAX_AMOUNT_PAISE = 9999999999;

// PostgreSQL INTEGER
const MAX_QUANTITY = 2147483647;

// ========================================
// 2. FINANCIAL VALIDATION
// ========================================

function toPaise(value, fieldName) {
    if (
        typeof value !== "number" &&
        typeof value !== "string"
    ) {
        throw new Error(
            `${fieldName} must be a valid monetary amount.`
        );
    }

    if (
        typeof value === "number" &&
        !Number.isFinite(value)
    ) {
        throw new Error(
            `${fieldName} must be finite.`
        );
    }

    const text = String(value);

    if (!/^\d{1,8}(\.\d{1,2})?$/.test(text)) {
        throw new Error(
            `${fieldName} must be a valid monetary amount with at most two decimal places.`
        );
    }

    const [whole, fraction = ""] = text.split(".");

    const paise =
        Number(whole) * 100 +
        Number(fraction.padEnd(2, "0"));

    validateAmount(paise, fieldName);

    return paise;
}

function validateAmount(paise, fieldName) {
    if (
        !Number.isSafeInteger(paise) ||
        paise < 0 ||
        paise > MAX_AMOUNT_PAISE
    ) {
        throw new Error(
            `${fieldName} exceeds the supported monetary range.`
        );
    }

    return paise;
}

function validateQuantity(value) {
    if (
        typeof value !== "number" &&
        typeof value !== "string"
    ) {
        throw new Error("Each cart item must have a positive price and quantity. Quantity must be a valid PostgreSQL integer.");
    }

    if (
        typeof value === "string" &&
        !/^\d{1,10}$/.test(value)
    ) {
        throw new Error("Each cart item must have a positive price and quantity. Quantity must be a valid PostgreSQL integer.");
    }

    const quantity = Number(value);

    if (
        !Number.isSafeInteger(quantity) ||
        quantity <= 0 ||
        quantity > MAX_QUANTITY
    ) {
        throw new Error("Each cart item must have a positive price and quantity. Quantity must be a valid PostgreSQL integer.");
    }

    return quantity;
}

function formatAmount(paise) {
    validateAmount(paise, "Amount");

    const whole = Math.floor(paise / 100);

    const fraction = String(paise % 100)
        .padStart(2, "0");

    return `${whole}.${fraction}`;
}

// ========================================
// 3. OPTIMIZED BUNDLE CALCULATION
// ========================================

function calculateBundleDiscount(groups) {
    const sortedGroups = [...groups].sort(
        (a, b) => b.pricePaise - a.pricePaise
    );

    let bundleDiscountPaise = 0;

    let pendingQuantity = 0;
    let pendingTotalPaise = 0;

    for (const group of sortedGroups) {
        let remaining = group.quantity;

        const pricePaise = group.pricePaise;

        // Complete a bundle carried over
        // from the previous price group.

        if (pendingQuantity > 0) {
            const needed =
                BUNDLE_SIZE - pendingQuantity;

            const taken = Math.min(
                needed,
                remaining
            );

            pendingQuantity += taken;

            pendingTotalPaise +=
                taken * pricePaise;

            remaining -= taken;

            if (pendingQuantity === BUNDLE_SIZE) {
                bundleDiscountPaise += Math.max(
                    0,
                    pendingTotalPaise -
                        BUNDLE_PRICE_PAISE
                );

                pendingQuantity = 0;
                pendingTotalPaise = 0;
            }
        }

        // Process complete bundles mathematically,
        // without allocating individual plant units.

        const completeBundles = Math.floor(
            remaining / BUNDLE_SIZE
        );

        if (completeBundles > 0) {
            const originalBundlePrice =
                pricePaise * BUNDLE_SIZE;

            const discountPerBundle = Math.max(
                0,
                originalBundlePrice -
                    BUNDLE_PRICE_PAISE
            );

            bundleDiscountPaise +=
                completeBundles *
                discountPerBundle;

            remaining -=
                completeBundles * BUNDLE_SIZE;
        }

        // Carry remaining units into the next group.

        if (remaining > 0) {
            pendingQuantity += remaining;

            pendingTotalPaise +=
                remaining * pricePaise;
        }

        validateAmount(
            bundleDiscountPaise,
            "Bundle discount"
        );
    }

    // Incomplete bundles receive no bundle discount.

    return bundleDiscountPaise;
}

// ========================================
// 4. MAIN PRICING ENGINE
// ========================================

function calculatePricing(cartItems) {
    if (
        !Array.isArray(cartItems) ||
        cartItems.length === 0
    ) {
        throw new Error(
            "Cart must contain at least one item."
        );
    }

    const groups = [];

    let subtotalPaise = 0;

    for (const item of cartItems) {
        if (
            !item ||
            typeof item !== "object" ||
            Array.isArray(item)
        ) {
            throw new Error("Invalid cart item.");
        }

        const pricePaise = toPaise(
            item.price,
            "Plant price"
        );

        const quantity = validateQuantity(
            item.quantity
        );

        if (pricePaise <= 0) {
            throw new Error(
                "Plant price must be positive."
            );
        }

        const lineTotalPaise =
            pricePaise * quantity;

        validateAmount(
            lineTotalPaise,
            "Cart line total"
        );

        subtotalPaise += lineTotalPaise;

        validateAmount(
            subtotalPaise,
            "Cart subtotal"
        );

        groups.push({
            pricePaise,
            quantity
        });
    }

    // ====================================
    // 5. BUNDLE DISCOUNT
    // ====================================

    const bundleDiscountPaise =
        calculateBundleDiscount(groups);

    const postBundleSubtotalPaise =
        subtotalPaise - bundleDiscountPaise;

    validateAmount(
        postBundleSubtotalPaise,
        "Post-bundle subtotal"
    );

    // ====================================
    // 6. PERCENTAGE DISCOUNT
    // ====================================

    const percentageDiscountPaise =
        postBundleSubtotalPaise >
        PERCENTAGE_DISCOUNT_THRESHOLD_PAISE
            ? Math.round(
                (
                    postBundleSubtotalPaise *
                    PERCENTAGE_DISCOUNT_RATE
                ) / 100
            )
            : 0;

    const discountedPlantSubtotalPaise =
        postBundleSubtotalPaise -
        percentageDiscountPaise;

    validateAmount(
        discountedPlantSubtotalPaise,
        "Discounted plant subtotal"
    );

    // ====================================
    // 7. SHIPPING FEE
    // ====================================

    const shippingFeePaise =
        discountedPlantSubtotalPaise >
        FREE_SHIPPING_THRESHOLD_PAISE
            ? 0
            : SHIPPING_FEE_PAISE;

    // ====================================
    // 8. FINAL PAYABLE AMOUNT
    // ====================================

    const totalPaise =
        discountedPlantSubtotalPaise +
        shippingFeePaise;

    validateAmount(
        totalPaise,
        "Final order amount"
    );

    // Preserve existing API response contract.

    return {
        subtotal_amount:
            formatAmount(subtotalPaise),

        bundle_discount:
            formatAmount(bundleDiscountPaise),

        percentage_discount:
            formatAmount(percentageDiscountPaise),

        shipping_fee:
            formatAmount(shippingFeePaise),

        total_amount:
            formatAmount(totalPaise)
    };
}

module.exports = {
    calculatePricing
};
