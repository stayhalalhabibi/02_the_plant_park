
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");

const {
    calculatePricing
} = require("../utils/pricing");

// ========================================
// 1. TEST HELPERS
// ========================================

function item(price, quantity = 1) {
    return { price, quantity };
}

// Reference implementation of the original
// pricing algorithm for small, valid carts.

function referencePricing(cartItems) {
    const units = [];
    let subtotal = 0;

    for (const entry of cartItems) {
        const price = Math.round(
            (Number(entry.price) + Number.EPSILON) * 100
        );

        const quantity = Number(entry.quantity);

        subtotal += price * quantity;

        for (let i = 0; i < quantity; i++) {
            units.push(price);
        }
    }

    units.sort((a, b) => b - a);

    let bundleDiscount = 0;

    for (let i = 0; i + 4 <= units.length; i += 4) {
        const original =
            units[i] +
            units[i + 1] +
            units[i + 2] +
            units[i + 3];

        bundleDiscount += Math.max(
            0,
            original - 119900
        );
    }

    const postBundle = subtotal - bundleDiscount;

    const percentageDiscount =
        postBundle > 149900
            ? Math.round(postBundle * 10 / 100)
            : 0;

    const discountedSubtotal =
        postBundle - percentageDiscount;

    const shipping =
        discountedSubtotal > 49900 ? 0 : 4900;

    return {
        subtotal_amount:
            (subtotal / 100).toFixed(2),

        bundle_discount:
            (bundleDiscount / 100).toFixed(2),

        percentage_discount:
            (percentageDiscount / 100).toFixed(2),

        shipping_fee:
            (shipping / 100).toFixed(2),

        total_amount:
            ((discountedSubtotal + shipping) / 100)
                .toFixed(2)
    };
}

// ========================================
// 2. BUSINESS RULE TESTS
// ========================================

test("Single plant pricing", () => {
    assert.deepEqual(
        calculatePricing([item(299)]),
        {
            subtotal_amount: "299.00",
            bundle_discount: "0.00",
            percentage_discount: "0.00",
            shipping_fee: "49.00",
            total_amount: "348.00"
        }
    );
});

test("Four expensive plants receive bundle discount", () => {
    const result = calculatePricing([
        item(499, 4)
    ]);

    assert.equal(result.subtotal_amount, "1996.00");
    assert.equal(result.bundle_discount, "797.00");
    assert.equal(result.total_amount, "1199.00");
});

test("Cheap bundle never increases price", () => {
    const result = calculatePricing([
        item(199, 4)
    ]);

    assert.equal(result.bundle_discount, "0.00");
    assert.equal(result.total_amount, "796.00");
});

test("Three plants do not qualify for bundle", () => {
    const result = calculatePricing([
        item(499, 3)
    ]);

    assert.equal(result.bundle_discount, "0.00");
});

test("Eight plants receive two bundles", () => {
    const result = calculatePricing([
        item(499, 8)
    ]);

    assert.equal(result.subtotal_amount, "3992.00");
    assert.equal(result.bundle_discount, "1594.00");
    assert.equal(result.percentage_discount, "239.80");
    assert.equal(result.total_amount, "2158.20");
});

test("Mixed prices use expensive units first", () => {
    const cart = [
        item(599, 2),
        item(399, 2),
        item(299, 2)
    ];

    assert.deepEqual(
        calculatePricing(cart),
        referencePricing(cart)
    );
});

test("Incomplete bundles retain original prices", () => {
    const result = calculatePricing([
        item(499, 5)
    ]);

    assert.equal(result.bundle_discount, "797.00");
    assert.equal(result.percentage_discount, "169.80");
    assert.equal(result.total_amount, "1528.20");
});

// ========================================
// 3. DISCOUNT BOUNDARY TESTS
// ========================================

test("1498.99 does not receive percentage discount", () => {
    assert.equal(
        calculatePricing([item("1498.99")])
            .percentage_discount,
        "0.00"
    );
});

test("Exactly 1499 does not receive percentage discount", () => {
    assert.equal(
        calculatePricing([item("1499.00")])
            .percentage_discount,
        "0.00"
    );
});

test("1499.01 receives percentage discount", () => {
    assert.equal(
        calculatePricing([item("1499.01")])
            .percentage_discount,
        "149.90"
    );
});

test("Percentage discount uses post-bundle subtotal", () => {
    const result = calculatePricing([
        item(999, 4)
    ]);

    assert.equal(result.bundle_discount, "2797.00");
    assert.equal(result.percentage_discount, "0.00");
    assert.equal(result.total_amount, "1199.00");
});

// ========================================
// 4. SHIPPING BOUNDARY TESTS
// ========================================

for (const [price, expected] of [
    ["498.99", "49.00"],
    ["499.00", "49.00"],
    ["499.01", "0.00"]
]) {
    test(`Shipping boundary: ${price}`, () => {
        assert.equal(
            calculatePricing([item(price)]).shipping_fee,
            expected
        );
    });
}

// ========================================
// 5. INVALID PRICE TESTS
// ========================================

const invalidPrices = [
    null,
    undefined,
    true,
    false,
    [],
    {},
    "",
    " ",
    "abc",
    "1e2",
    "0x10",
    "-10",
    "+10",
    "12.345",
    " 100 ",
    "100,00",
    0,
    -1,
    NaN,
    Infinity,
    -Infinity,
    100000000
];

invalidPrices.forEach((price, index) => {
    test(`Rejects invalid price ${index + 1}`, () => {
        assert.throws(() => {
            calculatePricing([item(price)]);
        });
    });
});

// ========================================
// 6. INVALID QUANTITY TESTS
// ========================================

const invalidQuantities = [
    null,
    undefined,
    true,
    false,
    [],
    {},
    "",
    " ",
    "abc",
    "1e2",
    "0x10",
    "1.5",
    " 2 ",
    0,
    -1,
    1.5,
    NaN,
    Infinity,
    2147483648,
    Number.MAX_SAFE_INTEGER
];

invalidQuantities.forEach((quantity, index) => {
    test(`Rejects invalid quantity ${index + 1}`, () => {
        assert.throws(() => {
            calculatePricing([
                { price: 499, quantity }
            ]);
        });
    });
});

// ========================================
// 7. INVALID CART STRUCTURE
// ========================================

const invalidCarts = [
    null,
    undefined,
    {},
    "cart",
    [],
    [null],
    [undefined],
    [[]],
    [123],
    [{}]
];

invalidCarts.forEach((cart, index) => {
    test(`Rejects invalid cart ${index + 1}`, () => {
        assert.throws(() => {
            calculatePricing(cart);
        });
    });
});

// ========================================
// 8. FINANCIAL PRECISION
// ========================================

test("Decimal prices retain exact precision", () => {
    const result = calculatePricing([
        item("0.10"),
        item("0.20")
    ]);

    assert.equal(result.subtotal_amount, "0.30");
    assert.equal(result.total_amount, "49.30");
});

test("Accepts PostgreSQL numeric strings", () => {
    const result = calculatePricing([
        item("499.00", "2")
    ]);

    assert.equal(result.subtotal_amount, "998.00");
});

test("Accepts minimum positive monetary amount", () => {
    const result = calculatePricing([
        item("0.01")
    ]);

    assert.equal(result.total_amount, "49.01");
});

test("Accepts maximum supported subtotal", () => {
    const result = calculatePricing([
        item("99999999.99")
    ]);

    assert.equal(
        result.subtotal_amount,
        "99999999.99"
    );

    assert.equal(
        result.total_amount,
        "89999999.99"
    );
});

test("Rejects individual line overflow", () => {
    assert.throws(() => {
        calculatePricing([
            item("99999999.99", 2)
        ]);
    });
});

test("Rejects aggregate subtotal overflow", () => {
    assert.throws(() => {
        calculatePricing([
            item("60000000.00"),
            item("50000000.00")
        ]);
    });
});

test("All monetary response fields use two decimal places", () => {
    const result = calculatePricing([
        item("499.99", 5)
    ]);

    for (const value of Object.values(result)) {
        assert.equal(typeof value, "string");
        assert.match(value, /^\d+\.\d{2}$/);
    }
});

// ========================================
// 9. LARGE QUANTITY PROTECTION
// ========================================

test("One million units without per-unit expansion", () => {
    const result = calculatePricing([
        item("0.01", 1000000)
    ]);

    assert.equal(result.subtotal_amount, "10000.00");
    assert.equal(result.bundle_discount, "0.00");
    assert.equal(result.percentage_discount, "1000.00");
    assert.equal(result.total_amount, "9000.00");
});

test("Maximum PostgreSQL integer quantity", () => {
    const result = calculatePricing([
        item("0.01", 2147483647)
    ]);

    assert.equal(
        result.subtotal_amount,
        "21474836.47"
    );

    assert.equal(
        result.percentage_discount,
        "2147483.65"
    );

    assert.equal(
        result.total_amount,
        "19327352.82"
    );
});

test("Huge expensive order fails before bundle processing", () => {
    assert.throws(() => {
        calculatePricing([
            item("99999999.99", 2147483647)
        ]);
    });
});

// ========================================
// 10. ALGORITHM EQUIVALENCE
// ========================================

// Deterministic pseudorandom generator.
// No external dependency required.

function createRandom(seed) {
    let state = seed >>> 0;

    return function random() {
        state = (
            Math.imul(state, 1664525) +
            1013904223
        ) >>> 0;

        return state / 4294967296;
    };
}

const random = createRandom(20261206);

for (let scenario = 1; scenario <= 1000; scenario++) {
    const rows = 1 + Math.floor(random() * 12);

    const cart = Array.from(
        { length: rows },
        () => ({
            price: (
                (1 + Math.floor(random() * 200000)) / 100
            ).toFixed(2),

            quantity:
                1 + Math.floor(random() * 15)
        })
    );

    test(`Pricing equivalence scenario ${scenario}`, () => {
        assert.deepEqual(
            calculatePricing(cart),
            referencePricing(cart)
        );
    });
}

// ========================================
// 11. ORDER INDEPENDENCE AND MUTATION
// ========================================

test("Pricing does not depend on cart row order", () => {
    const cart = [
        item(599, 3),
        item(299, 5),
        item(999, 2)
    ];

    assert.deepEqual(
        calculatePricing(cart),
        calculatePricing([...cart].reverse())
    );
});

test("Pricing does not mutate the original cart", () => {
    const cart = Object.freeze([
        Object.freeze(item(499, 4)),
        Object.freeze(item(299, 2))
    ]);

    const original = JSON.stringify(cart);

    calculatePricing(cart);

    assert.equal(
        JSON.stringify(cart),
        original
    );
});
