"use strict";

const {
    test,
    before,
    after
} = require("node:test");

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const jwt = require("jsonwebtoken");

const {
    createCandidateApp
} = require("./helpers/createCandidateApp");

const {
    calculatePricing
} = require("../utils/pricing");

const SECRET =
    crypto.randomBytes(64).toString("hex");

const originalEnv = {
    NODE_ENV: process.env.NODE_ENV,
    JWT_SECRET: process.env.JWT_SECRET
};

const dbPath =
    require.resolve("../config/db");

const routerPath =
    require.resolve("../routes/cartRoutesV2");

let server;
let baseUrl;

let connectCalls = 0;
let queries = [];
let databaseFailure = false;

const fixtures = new Map();

// ==================================================
// 1. SYNTHETIC CART FIXTURES
// ==================================================

function plant({
    id = 1,
    plantId = 1,
    name = "Synthetic Monstera",
    price = "499.00",
    quantity = 1,
    stock = 10,
    reserved = 2,
    active = true
} = {}) {

    return {
        id,
        plant_id: plantId,
        name,
        description: "Synthetic test plant",
        price,
        image_url: "/images/test-plant.jpg",
        quantity,
        subtotal:
            (Number(price) * quantity).toFixed(2),
        stock,
        reserved_stock: reserved,
        available_stock: stock - reserved,
        is_active: active
    };
}

function setCart(customerId, rows) {

    fixtures.set(
        customerId,
        structuredClone(rows)
    );
}

// ==================================================
// 2. FAIL-CLOSED MOCK DATABASE
// ==================================================

const mockPool = {

    async query(sql, params) {

        sql = String(sql);

        queries.push({
            sql,
            params
        });

        assert.match(sql, /^\s*SELECT\b/i);

        assert.match(
            sql,
            /FROM\s+public\.cart_items/i
        );

        assert.match(
            sql,
            /WHERE\s+ci\.user_id\s*=\s*\$1/i
        );

        assert.equal(params.length, 1);

        if (databaseFailure) {

            const error = new Error(
                "SYNTHETIC_PRIVATE_DATABASE_ERROR"
            );

            error.code = "XX000";

            throw error;
        }

        const rows = structuredClone(
            fixtures.get(params[0]) || []
        );

        // Return the correct query projection.

        const result =
            /AS\s+available_stock/i.test(sql)
                ? rows
                : rows.map(row => ({
                    price: row.price,
                    quantity: row.quantity,
                    subtotal: row.subtotal
                }));

        return {
            rows: result,
            rowCount: result.length
        };
    },

    async connect() {

        connectCalls++;

        throw new Error(
            "Transactions are disabled"
        );
    }
};

// ==================================================
// 3. AUTHENTICATION
// ==================================================

function token(customerId = 1) {

    return jwt.sign(
        {
            id: customerId,
            email:
                `customer-${customerId}@example.test`,
            type: "customer"
        },
        SECRET,
        {
            algorithm: "HS256",
            expiresIn: "5m"
        }
    );
}

// ==================================================
// 4. APPLICATION SETUP
// ==================================================

before(async () => {

    process.env.NODE_ENV = "test";
    process.env.JWT_SECRET = SECRET;

    assert.equal(
        require.cache[dbPath],
        undefined
    );

    assert.equal(
        require.cache[routerPath],
        undefined
    );

    require.cache[dbPath] = {
        id: dbPath,
        filename: dbPath,
        loaded: true,
        exports: mockPool
    };

    const cartRouter =
        require("../routes/cartRoutesV2");

    const app = createCandidateApp({
        routers: {
            cart: cartRouter
        }
    });

    await new Promise((resolve, reject) => {

        server = app.listen(0, "127.0.0.1");

        server.once("listening", resolve);
        server.once("error", reject);
    });

    baseUrl =
        `http://127.0.0.1:${server.address().port}`;
});

// ==================================================
// 5. CLEANUP
// ==================================================

after(async () => {

    try {

        if (server) {

            await new Promise((resolve, reject) => {

                server.close(error => {
                    if (error) reject(error);
                    else resolve();
                });

                server.closeAllConnections();
            });
        }

    } finally {

        delete require.cache[dbPath];
        delete require.cache[routerPath];

        for (const [key, value] of
            Object.entries(originalEnv)) {

            if (value === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = value;
            }
        }
    }
});

// ==================================================
// 6. HTTP HELPERS
// ==================================================

async function request(
    path,
    customerId = 1
) {

    return fetch(`${baseUrl}${path}`, {
        headers: {
            Authorization:
                `Bearer ${token(customerId)}`
        },
        signal: AbortSignal.timeout(5000)
    });
}

async function getCart(customerId = 1) {

    const response = await request(
        "/api/cart",
        customerId
    );

    assert.equal(response.status, 200);

    return response.json();
}

async function getPricing(customerId = 1) {

    const response = await request(
        "/api/cart/pricing",
        customerId
    );

    assert.equal(response.status, 200);

    const body = await response.json();

    assert.deepEqual(
        Object.keys(body),
        ["pricing"]
    );

    return body.pricing;
}

// ==================================================
// 7. CART RETRIEVAL TESTS
// ==================================================

test("01 - Empty cart response", async () => {

    setCart(1, []);

    assert.deepEqual(
        await getCart(),
        []
    );
});

test("02 - Populated cart response", async () => {

    const rows = [
        plant({
            quantity: 2
        })
    ];

    setCart(1, rows);

    assert.deepEqual(
        await getCart(),
        rows
    );
});

test("03 - Available stock contract", async () => {

    setCart(1, [
        plant({
            stock: 10,
            reserved: 4
        })
    ]);

    const [row] = await getCart();

    assert.equal(row.stock, 10);
    assert.equal(row.reserved_stock, 4);
    assert.equal(row.available_stock, 6);
});

test("04 - Fully reserved plant", async () => {

    setCart(1, [
        plant({
            stock: 5,
            reserved: 5
        })
    ]);

    const [row] = await getCart();

    assert.equal(row.available_stock, 0);
});

test("05 - Out-of-stock plant", async () => {

    setCart(1, [
        plant({
            stock: 0,
            reserved: 0
        })
    ]);

    const [row] = await getCart();

    assert.equal(row.stock, 0);
    assert.equal(row.available_stock, 0);
});

test("06 - Archived plant remains visible",
    async () => {

        setCart(1, [
            plant({
                active: false
            })
        ]);

        const [row] = await getCart();

        assert.equal(row.is_active, false);
    }
);

test("07 - Multiple cart items", async () => {

    const rows = [
        plant(),
        plant({
            id: 2,
            plantId: 2,
            name: "Synthetic Snake Plant",
            price: "299.00"
        })
    ];

    setCart(1, rows);

    assert.deepEqual(
        await getCart(),
        rows
    );
});

test("08 - Customer cart isolation", async () => {

    setCart(1, [
        plant({ id: 11 })
    ]);

    setCart(2, [
        plant({ id: 22 })
    ]);

    const first = await getCart(1);
    const second = await getCart(2);

    assert.equal(first[0].id, 11);
    assert.equal(second[0].id, 22);
});

test("09 - Ignore supplied customer query ID",
    async () => {

        const response = await request(
            "/api/cart?user_id=999",
            2
        );

        assert.equal(response.status, 200);

        assert.deepEqual(
            queries.at(-1).params,
            [2]
        );
    }
);

test("10 - Reservation SQL projection",
    async () => {

        await getCart();

        const sql = queries.at(-1).sql;

        assert.match(
            sql,
            /p\.stock\s*-\s*p\.reserved_stock/i
        );

        assert.match(
            sql,
            /AS\s+available_stock/i
        );

        assert.match(
            sql,
            /p\.is_active/i
        );
    }
);

// ==================================================
// 8. ACTUAL PRICING CONTRACT
// ==================================================

const scenarios = [

    {
        name: "Empty cart",
        rows: []
    },

    {
        name: "Single low-price plant",
        rows: [
            plant({
                price: "299.00"
            })
        ]
    },

    {
        name: "Shipping threshold exactly 499",
        rows: [
            plant({
                price: "499.00"
            })
        ]
    },

    {
        name: "Free shipping above threshold",
        rows: [
            plant({
                price: "500.00"
            })
        ]
    },

    {
        name: "Two plants",
        rows: [
            plant({
                quantity: 2
            })
        ]
    },

    {
        name: "Four-plant bundle",
        rows: [
            plant({
                quantity: 4
            })
        ]
    },

    {
        name: "Five plants with percentage discount",
        rows: [
            plant({
                quantity: 5
            })
        ]
    },

    {
        name: "Two complete bundles",
        rows: [
            plant({
                quantity: 8
            })
        ]
    },

    {
        name: "Percentage threshold exactly 1499",
        rows: [
            plant({
                price: "1499.00"
            })
        ]
    },

    {
        name: "Percentage threshold exceeded",
        rows: [
            plant({
                price: "1499.01"
            })
        ]
    },

    {
        name: "Mixed plant prices",
        rows: [
            plant({
                price: "599.00",
                quantity: 2
            }),
            plant({
                id: 2,
                plantId: 2,
                price: "399.00",
                quantity: 3
            })
        ]
    },

    {
        name: "Decimal precision",
        rows: [
            plant({
                price: "333.33",
                quantity: 3
            })
        ]
    }
];

for (const scenario of scenarios) {

    test(
        `Pricing contract: ${scenario.name}`,
        async () => {

            setCart(1, scenario.rows);

            // Empty-cart API contract is separate
            // from the non-empty pricing engine.

            if (scenario.rows.length === 0) {

                assert.throws(
                    () => calculatePricing([]),
                    /Cart must contain at least one item/
                );

                const response = await request(
                    "/api/cart/pricing",
                    1
                );

                const body = await response.text();

                console.log(
                    "EMPTY_CART_HTTP_STATUS=" +
                    response.status
                );

                console.log(
                    "EMPTY_CART_HTTP_BODY=" +
                    body
                );

                assert.equal(
                    response.status,
                    200,
                    "Empty cart must not cause an internal error"
                );

                assert.deepEqual(
                    JSON.parse(body),
                    {
                        pricing: {
                            subtotal_amount: "0.00",
                            bundle_discount: "0.00",
                            percentage_discount: "0.00",
                            shipping_fee: "0.00",
                            total_amount: "0.00"
                        }
                    }
                );

                assert.deepEqual(
                    queries.at(-1).params,
                    [1]
                );

                return;
            }

            const expected = calculatePricing(
                scenario.rows.map(row => ({
                    price: row.price,
                    quantity: row.quantity,
                    subtotal: row.subtotal
                }))
            );

            const actual = await getPricing();

            assert.deepEqual(
                actual,
                expected
            );

            assert.deepEqual(
                queries.at(-1).params,
                [1]
            );
        }
    );
}

// ==================================================
// 9. INDEPENDENT FINANCIAL EXPECTATIONS
// ==================================================

const financialCases = [
    ["299.00", 1, "348.00"],
    ["499.00", 1, "548.00"],
    ["500.00", 1, "500.00"],
    ["499.00", 2, "998.00"],
    ["499.00", 4, "1199.00"],
    ["499.00", 5, "1528.20"],
    ["499.00", 8, "2158.20"],
    ["1499.00", 1, "1499.00"]
];

for (const [price, quantity, expectedTotal]
    of financialCases) {

    test(
        `Financial total: ${price} x ${quantity}`,
        async () => {

            setCart(1, [
                plant({
                    price,
                    quantity
                })
            ]);

            const pricing = await getPricing();

            assert.equal(
                pricing.total_amount,
                expectedTotal,
                `Pricing response: ${JSON.stringify(pricing)}`
            );
        }
    );
}

// ==================================================
// 10. PRICING ISOLATION
// ==================================================

test("Pricing uses authenticated customer ID",
    async () => {

        setCart(1, [
            plant({
                price: "299.00"
            })
        ]);

        setCart(2, [
            plant({
                price: "499.00",
                quantity: 2
            })
        ]);

        const first = await getPricing(1);
        const second = await getPricing(2);

        assert.notDeepEqual(first, second);

        assert.deepEqual(
            queries.at(-1).params,
            [2]
        );
    }
);

// ==================================================
// 11. DATABASE ERROR SANITIZATION
// ==================================================

for (const path of [
    "/api/cart",
    "/api/cart/pricing"
]) {

    test(`Sanitize database failure: ${path}`,
        async () => {

            databaseFailure = true;

            try {

                const response =
                    await request(path);

                assert.equal(
                    response.status,
                    500
                );

                const body =
                    await response.text();

                assert.doesNotMatch(
                    body,
                    /SYNTHETIC_PRIVATE_DATABASE_ERROR/
                );

                assert.doesNotMatch(
                    body,
                    /XX000/
                );

            } finally {

                databaseFailure = false;
            }
        }
    );
}

test("Recovery after simulated database failure",
    async () => {

        setCart(1, [plant()]);

        assert.equal(
            (await getCart()).length,
            1
        );
    }
);

// ==================================================
// 12. FINAL SAFETY ASSERTIONS
// ==================================================

test("No transaction connections opened", () => {

    assert.equal(connectCalls, 0);

    assert.equal(
        require.cache[dbPath].exports,
        mockPool
    );
});

test("Every database operation was read-only", () => {

    assert.ok(queries.length > 0);

    for (const query of queries) {

        assert.match(
            query.sql,
            /^\s*SELECT\b/i
        );
    }
});