
const { test } = require("node:test");
const assert = require("node:assert/strict");

const {
    isValidIntId,
    isValidBigIntId,
    isValidQuantity,
    isValidStock,
    isValidPrice,
    isValidText,
    isPlainObject,
    parsePagination,
    parseSearch
} = require("../utils/inputValidation");

// INTEGER ID validation.

test("accepts valid PostgreSQL integer IDs", () => {
    for (const value of [1, 7, "7", 2147483647]) {
        assert.equal(isValidIntId(value), true);
    }
});

test("rejects integer ID overflow", () => {
    for (const value of [
        2147483648,
        "2147483648",
        Number.MAX_SAFE_INTEGER
    ]) {
        assert.equal(isValidIntId(value), false);
    }
});

test("rejects zero and negative IDs", () => {
    for (const value of [0, "0", -1, "-1"]) {
        assert.equal(isValidIntId(value), false);
    }
});

test("rejects fractional IDs", () => {
    for (const value of [1.5, "1.5", "1.0"]) {
        assert.equal(isValidIntId(value), false);
    }
});

test("rejects malformed ID strings", () => {
    for (const value of [
        "", " ", "12abc", "1e2", "0x10", " 7 "
    ]) {
        assert.equal(isValidIntId(value), false);
    }
});

test("rejects ID type coercion", () => {
    for (const value of [
        true, false, null, undefined,
        [], [1], {}, NaN, Infinity
    ]) {
        assert.equal(isValidIntId(value), false);
    }
});

// BIGINT ID validation.

test("accepts valid bigint IDs", () => {
    for (const value of [
        "1",
        "9007199254740993",
        "9223372036854775807"
    ]) {
        assert.equal(isValidBigIntId(value), true);
    }
});

test("rejects bigint overflow", () => {
    assert.equal(
        isValidBigIntId("9223372036854775808"),
        false
    );
});

test("rejects malformed bigint IDs", () => {
    for (const value of [
        1, 0, "0", "-1", "01",
        "1.5", "abc", null, [1]
    ]) {
        assert.equal(isValidBigIntId(value), false);
    }
});

// Quantity and stock validation.

test("accepts valid quantities", () => {
    for (const value of [1, 4, "10"]) {
        assert.equal(isValidQuantity(value), true);
    }
});

test("rejects invalid quantities", () => {
    for (const value of [
        0, -1, 1.5, true, [1], 2147483648
    ]) {
        assert.equal(isValidQuantity(value), false);
    }
});

test("accepts zero and positive integer stock", () => {
    for (const value of [0, 1, 100, 2147483647]) {
        assert.equal(isValidStock(value), true);
    }
});

test("rejects invalid stock", () => {
    for (const value of [
        -1, 1.5, "10", null, true, 2147483648
    ]) {
        assert.equal(isValidStock(value), false);
    }
});

// Price validation.

test("accepts valid prices", () => {
    for (const value of [
        0.01, 299, 499.99, "1199.00",
        99999999.99
    ]) {
        assert.equal(isValidPrice(value), true);
    }
});

test("rejects zero and negative prices", () => {
    for (const value of [0, "0.00", -100]) {
        assert.equal(isValidPrice(value), false);
    }
});

test("rejects prices exceeding database precision", () => {
    assert.equal(isValidPrice(100000000), false);
});

test("rejects prices with excess decimal places", () => {
    assert.equal(isValidPrice("499.999"), false);
    assert.equal(isValidPrice(1.001), false);
});

test("rejects malformed price values", () => {
    for (const value of [
        "", " ", "1e2", "0x10", true,
        null, [499], {}, NaN, Infinity
    ]) {
        assert.equal(isValidPrice(value), false);
    }
});

// Text validation.

test("accepts valid required text", () => {
    assert.equal(isValidText("Monstera", 150), true);
});

test("rejects empty or non-string text", () => {
    for (const value of [
        "", "   ", null, undefined, 123, [], {}
    ]) {
        assert.equal(isValidText(value, 100), false);
    }
});

test("enforces maximum text length", () => {
    assert.equal(isValidText("a".repeat(100), 100), true);
    assert.equal(isValidText("a".repeat(101), 100), false);
});

test("rejects null characters in text", () => {
    assert.equal(isValidText("abc\u0000def", 100), false);
});

// Object validation.

test("accepts plain objects", () => {
    assert.equal(isPlainObject({}), true);
    assert.equal(isPlainObject(Object.create(null)), true);
});

test("rejects non-plain objects", () => {
    for (const value of [
        null, undefined, [], "text", 1, new Date()
    ]) {
        assert.equal(isPlainObject(value), false);
    }
});

// Pagination validation.

test("provides default pagination", () => {
    assert.deepEqual(parsePagination(), {
        page: 1,
        limit: 20,
        offset: 0
    });
});

test("calculates valid pagination offset", () => {
    assert.deepEqual(
        parsePagination({ page: "3", limit: "20" }),
        {
            page: 3,
            limit: 20,
            offset: 40
        }
    );
});

test("rejects invalid pagination values", () => {
    for (const page of [
        "2abc", "1.5", "0", "-1",
        [], [2], true, null
    ]) {
        assert.equal(parsePagination({ page }), null);
    }
});

test("rejects pagination limit above maximum", () => {
    assert.equal(
        parsePagination({ limit: "101" }),
        null
    );
});

test("rejects excessive pagination offset", () => {
    assert.equal(
        parsePagination({ page: "100000", limit: "100" }),
        null
    );
});

test("accepts maximum permitted offset", () => {
    assert.deepEqual(
        parsePagination({ page: "1001", limit: "100" }),
        {
            page: 1001,
            limit: 100,
            offset: 100000
        }
    );
});

// Search validation.

test("provides default empty search", () => {
    assert.equal(parseSearch(undefined), "");
});

test("trims valid search text", () => {
    assert.equal(parseSearch("  Monstera  "), "Monstera");
});

test("rejects malformed search parameters", () => {
    for (const value of [
        null, 123, true, [], ["plant"], {}
    ]) {
        assert.equal(parseSearch(value), null);
    }
});

test("rejects excessively long search", () => {
    assert.equal(parseSearch("a".repeat(101)), null);
});

test("rejects null characters in search", () => {
    assert.equal(parseSearch("plant\u0000"), null);
});
