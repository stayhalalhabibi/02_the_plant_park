
"use strict";

const POSTGRES_INT_MAX = 2147483647;
const POSTGRES_BIGINT_MAX = 9223372036854775807n;

const MAX_PRICE = 99999999.99;

const DEFAULT_PAGE = 1;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const MAX_OFFSET = 100000;
const MAX_SEARCH_LENGTH = 100;

// Validate a positive PostgreSQL INTEGER.
function isValidIntId(value) {
    if (typeof value === "string") {
        if (!/^\d{1,10}$/.test(value)) {
            return false;
        }

        value = Number(value);
    }

    return (
        typeof value === "number" &&
        Number.isSafeInteger(value) &&
        value > 0 &&
        value <= POSTGRES_INT_MAX
    );
}

// Validate BIGINT IDs without losing precision.
function isValidBigIntId(value) {
    if (
        typeof value !== "string" ||
        !/^[1-9]\d{0,18}$/.test(value)
    ) {
        return false;
    }

    return BigInt(value) <= POSTGRES_BIGINT_MAX;
}

// Validate positive whole-number quantities.
function isValidQuantity(value) {
    return isValidIntId(value);
}

// Validate non-negative stock.
function isValidStock(value) {
    return (
        typeof value === "number" &&
        Number.isSafeInteger(value) &&
        value >= 0 &&
        value <= POSTGRES_INT_MAX
    );
}

// Validate positive NUMERIC(10,2) prices.
function isValidPrice(value) {
    if (
        typeof value !== "number" &&
        typeof value !== "string"
    ) {
        return false;
    }

    const text = String(value);

    if (!/^\d{1,8}(\.\d{1,2})?$/.test(text)) {
        return false;
    }

    const price = Number(text);

    return (
        Number.isFinite(price) &&
        price > 0 &&
        price <= MAX_PRICE
    );
}

// Validate required text.
function isValidText(value, maxLength) {
    return (
        typeof value === "string" &&
        value.trim().length > 0 &&
        value.trim().length <= maxLength &&
        !value.includes("\u0000")
    );
}

// Validate ordinary JSON request objects.
function isPlainObject(value) {
    if (
        value === null ||
        typeof value !== "object" ||
        Array.isArray(value)
    ) {
        return false;
    }

    const prototype = Object.getPrototypeOf(value);

    return (
        prototype === Object.prototype ||
        prototype === null
    );
}

// Parse pagination without implicit coercion.
function parsePagination(query = {}) {
    if (!isPlainObject(query)) {
        return null;
    }

    const rawPage =
        query.page === undefined
            ? DEFAULT_PAGE
            : query.page;

    const rawLimit =
        query.limit === undefined
            ? DEFAULT_LIMIT
            : query.limit;

    if (
        !isValidIntId(rawPage) ||
        !isValidIntId(rawLimit)
    ) {
        return null;
    }

    const page = Number(rawPage);
    const limit = Number(rawLimit);

    if (limit > MAX_LIMIT) {
        return null;
    }

    const offset = (page - 1) * limit;

    if (
        !Number.isSafeInteger(offset) ||
        offset > MAX_OFFSET
    ) {
        return null;
    }

    return {
        page,
        limit,
        offset
    };
}

// Normalize and validate search parameters.
function parseSearch(value) {
    if (value === undefined) {
        return "";
    }

    if (typeof value !== "string") {
        return null;
    }

    const search = value.trim();

    if (
        search.length > MAX_SEARCH_LENGTH ||
        search.includes("\u0000")
    ) {
        return null;
    }

    return search;
}

module.exports = {
    POSTGRES_INT_MAX,
    POSTGRES_BIGINT_MAX,
    MAX_PRICE,
    DEFAULT_PAGE,
    DEFAULT_LIMIT,
    MAX_LIMIT,
    MAX_OFFSET,
    MAX_SEARCH_LENGTH,
    isValidIntId,
    isValidBigIntId,
    isValidQuantity,
    isValidStock,
    isValidPrice,
    isValidText,
    isPlainObject,
    parsePagination,
    parseSearch
};
