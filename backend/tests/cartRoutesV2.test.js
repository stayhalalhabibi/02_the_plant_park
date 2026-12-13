
"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");

// ======================================================
// 1. MOCK DATABASE
// ======================================================

let scenario = {};
let queries = [];
let releases = [];

function response(rows = []) {
    return {
        rows,
        rowCount: rows.length
    };
}

function reset(options = {}) {
    scenario = options;
    queries = [];
    releases = [];
}

const mockPool = {

    async query(sql, params = []) {

        queries.push({
            sql: sql.replace(/\s+/g, " ").trim(),
            params
        });

        return response(
            scenario.readRows ?? []
        );
    },

    async connect() {

        return {

            async query(sql, params = []) {

                const text = sql
                    .replace(/\s+/g, " ")
                    .trim();

                queries.push({
                    sql: text,
                    params
                });

                if (
                    scenario.failAt &&
                    text.includes(scenario.failAt)
                ) {
                    const error = new Error(
                        "Synthetic database error"
                    );

                    error.code =
                        scenario.errorCode || "XX000";

                    throw error;
                }

                if (
                    text.startsWith("BEGIN") ||
                    text.startsWith("SET LOCAL") ||
                    text === "COMMIT" ||
                    text === "ROLLBACK" ||
                    text.includes(
                        "pg_advisory_xact_lock"
                    )
                ) {
                    return response();
                }

                if (
                    text.includes(
                        "FROM public.plants"
                    )
                ) {

                    if (scenario.missingPlant) {
                        return response();
                    }

                    return response([
                        {
                            id: 1,
                            name: "Test Monstera",
                            price: "499.00",
                            stock: 10,
                            reserved_stock: 4,
                            is_active: true,
                            ...scenario.plant
                        }
                    ]);
                }

                if (
                    text.startsWith(
                        "SELECT plant_id"
                    )
                ) {

                    return response(
                        scenario.missingCart
                            ? []
                            : [{ plant_id: 1 }]
                    );
                }

                if (
                    text.includes(
                        "FROM public.cart_items"
                    ) &&
                    text.startsWith("SELECT")
                ) {

                    if (scenario.missingCart) {
                        return response();
                    }

                    return response(
                        scenario.existingRows ?? [
                            {
                                id: 1,
                                plant_id: 1,
                                quantity: 2
                            }
                        ]
                    );
                }

                if (
                    text.startsWith(
                        "INSERT INTO public.cart_items"
                    )
                ) {

                    return response([
                        {
                            id: 1,
                            user_id: 10,
                            plant_id: 1,
                            quantity: params[2] +
                                (
                                    scenario.existingRows
                                        ? scenario.existingRows[0]
                                            ?.quantity || 0
                                        : 2
                                )
                        }
                    ]);
                }

                if (
                    text.startsWith(
                        "UPDATE public.cart_items"
                    )
                ) {

                    return response([
                        {
                            id: 1,
                            user_id: 10,
                            plant_id: 1,
                            quantity: params[0]
                        }
                    ]);
                }

                if (
                    text.startsWith(
                        "DELETE FROM public.cart_items"
                    )
                ) {

                    return response(
                        scenario.missingCart
                            ? []
                            : [
                                {
                                    id: 1,
                                    user_id: 10,
                                    plant_id: 1,
                                    quantity: 2
                                }
                            ]
                    );
                }

                throw new Error(
                    `Unexpected SQL: ${text}`
                );
            },

            release(discard) {
                releases.push(discard);
            }
        };
    }
};

// ======================================================
// 2. ISOLATE ROUTER DEPENDENCIES
// ======================================================

const dbPath = require.resolve("../config/db");

const authPath = require.resolve(
    "../middleware/authMiddleware"
);

const routerPath = require.resolve(
    "../routes/cartRoutesV2"
);

const previousCache = new Map(
    [dbPath, authPath, routerPath].map(
        path => [path, require.cache[path]]
    )
);

require.cache[dbPath] = {
    id: dbPath,
    filename: dbPath,
    loaded: true,
    exports: mockPool
};

require.cache[authPath] = {
    id: authPath,
    filename: authPath,
    loaded: true,

    exports(req, res, next) {

        if (
            req.headers.authorization !==
            "Bearer synthetic-customer"
        ) {
            return res.status(401).json({
                message: "Unauthorized"
            });
        }

        req.user = {
            id: 10,
            type: "customer"
        };

        next();
    }
};

delete require.cache[routerPath];

const router = require(routerPath);

// ======================================================
// 3. LOCAL HTTP SERVER
// ======================================================

let server;
let baseUrl;

before(async () => {

    const app = express();

    app.use(express.json());
    app.use("/api/cart", router);

    await new Promise((resolve, reject) => {

        server = app.listen(
            0,
            "127.0.0.1",
            resolve
        );

        server.once("error", reject);
    });

    baseUrl =
        `http://127.0.0.1:${server.address().port}/api/cart`;
});

after(async () => {

    try {

        if (server) {
            await new Promise((resolve, reject) => {
                server.close(error => {
                    if (error) reject(error);
                    else resolve();
                });
            });
        }

    } finally {

        for (const [path, cached] of previousCache) {

            if (cached) {
                require.cache[path] = cached;
            } else {
                delete require.cache[path];
            }
        }
    }
});

// ======================================================
// 4. REQUEST AND ASSERTION HELPERS
// ======================================================

async function request(
    method,
    path = "",
    body,
    authenticated = true
) {

    const headers = {};

    if (authenticated) {
        headers.Authorization =
            "Bearer synthetic-customer";
    }

    const options = {
        method,
        headers
    };

    if (body !== undefined) {

        headers["Content-Type"] =
            "application/json";

        options.body = JSON.stringify(body);
    }

    const res = await fetch(
        baseUrl + path,
        options
    );

    return {
        status: res.status,
        body: await res.json()
    };
}

function committed() {

    assert.equal(
        queries.at(-1).sql,
        "COMMIT"
    );

    assert.equal(
        queries.filter(
            q => q.sql === "ROLLBACK"
        ).length,
        0
    );

    assert.deepEqual(releases, [false]);
}

function rolledBack() {

    assert.equal(
        queries.at(-1).sql,
        "ROLLBACK"
    );

    assert.equal(
        queries.filter(
            q => q.sql === "COMMIT"
        ).length,
        0
    );
}

function customerLockIndex() {

    return queries.findIndex(
        q => q.sql.includes(
            "pg_advisory_xact_lock"
        )
    );
}

// ======================================================
// 5. AUTHENTICATION AND INPUT VALIDATION
// ======================================================

test("CV01: rejects unauthenticated request", async () => {

    reset();

    const res = await request(
        "POST",
        "",
        { plant_id: 1, quantity: 1 },
        false
    );

    assert.equal(res.status, 401);
    assert.equal(queries.length, 0);
});

const invalidQuantities = [
    0,
    -1,
    1.5,
    null,
    true,
    false,
    "",
    "abc",
    2147483648,
    [],
    {}
];

for (const [index, quantity] of
    invalidQuantities.entries()) {

    test(
        `CV02.${index + 1}: rejects invalid POST quantity`,
        async () => {

            reset();

            const res = await request(
                "POST",
                "",
                { plant_id: 1, quantity }
            );

            assert.equal(res.status, 400);
            assert.equal(queries.length, 0);
        }
    );

    test(
        `CV03.${index + 1}: rejects invalid PUT quantity`,
        async () => {

            reset();

            const res = await request(
                "PUT",
                "/1",
                { quantity }
            );

            assert.equal(res.status, 400);
            assert.equal(queries.length, 0);
        }
    );
}

test("CV04: rejects invalid plant ID", async () => {

    reset();

    const res = await request(
        "POST",
        "",
        { plant_id: -1, quantity: 1 }
    );

    assert.equal(res.status, 400);
    assert.equal(queries.length, 0);
});

test("CV05: rejects client-controlled price", async () => {

    reset();

    const res = await request(
        "POST",
        "",
        {
            plant_id: 1,
            quantity: 1,
            price: 1
        }
    );

    assert.equal(res.status, 400);
    assert.equal(queries.length, 0);
});

test("CV06: rejects invalid cart item ID", async () => {

    reset();

    const res = await request(
        "DELETE",
        "/abc"
    );

    assert.equal(res.status, 400);
    assert.equal(queries.length, 0);
});

// ======================================================
// 6. GET CART AND PRICING
// ======================================================

test("CV07: returns reservation-aware inventory", async () => {

    reset({
        readRows: [
            {
                id: 1,
                stock: 10,
                reserved_stock: 4,
                available_stock: 6
            }
        ]
    });

    const res = await request("GET");

    assert.equal(res.status, 200);

    assert.equal(
        res.body[0].available_stock,
        6
    );

    assert.match(
        queries[0].sql,
        /p\.stock - p\.reserved_stock/
    );

    assert.deepEqual(
        queries[0].params,
        [10]
    );
});

test("CV08: calculates trusted pricing", async () => {

    reset({
        readRows: [
            {
                price: "499.00",
                quantity: 4
            }
        ]
    });

    const res = await request(
        "GET",
        "/pricing"
    );

    assert.equal(res.status, 200);

    assert.equal(
        res.body.pricing.total_amount,
        "1199.00"
    );
});

// ======================================================
// 7. RESERVATION-AWARE POST
// ======================================================

test("CV09: adds quantity within available stock", async () => {

    reset();

    const res = await request(
        "POST",
        "",
        { plant_id: 1, quantity: 3 }
    );

    assert.equal(res.status, 201);
    assert.equal(res.body.cartItem.quantity, 5);

    committed();
});

test("CV10: accepts exact available stock", async () => {

    reset();

    const res = await request(
        "POST",
        "",
        { plant_id: 1, quantity: 4 }
    );

    assert.equal(res.status, 201);
    assert.equal(res.body.cartItem.quantity, 6);

    committed();
});

test("CV11: rejects quantity exceeding availability", async () => {

    reset();

    const res = await request(
        "POST",
        "",
        { plant_id: 1, quantity: 5 }
    );

    assert.equal(res.status, 409);
    assert.equal(res.body.available_stock, 6);

    rolledBack();
});

test("CV12: rejects fully reserved inventory", async () => {

    reset({
        plant: {
            stock: 10,
            reserved_stock: 10
        }
    });

    const res = await request(
        "POST",
        "",
        { plant_id: 1, quantity: 1 }
    );

    assert.equal(res.status, 409);
    assert.equal(res.body.available_stock, 0);

    rolledBack();
});

test("CV13: rejects archived plant", async () => {

    reset({
        plant: { is_active: false }
    });

    const res = await request(
        "POST",
        "",
        { plant_id: 1, quantity: 1 }
    );

    assert.equal(res.status, 409);

    rolledBack();
});

test("CV14: rejects missing plant", async () => {

    reset({ missingPlant: true });

    const res = await request(
        "POST",
        "",
        { plant_id: 1, quantity: 1 }
    );

    assert.equal(res.status, 404);

    rolledBack();
});

test("CV15: rejects inconsistent inventory", async () => {

    reset({
        plant: {
            stock: 10,
            reserved_stock: 11
        }
    });

    const res = await request(
        "POST",
        "",
        { plant_id: 1, quantity: 1 }
    );

    assert.equal(res.status, 500);

    rolledBack();
});

test("CV16: rejects duplicate stored cart rows", async () => {

    reset({
        existingRows: [
            { id: 1, quantity: 2 },
            { id: 2, quantity: 1 }
        ]
    });

    const res = await request(
        "POST",
        "",
        { plant_id: 1, quantity: 1 }
    );

    assert.equal(res.status, 500);

    rolledBack();
});

// ======================================================
// 8. SHARED CUSTOMER LOCKING
// ======================================================

test("CV17: uses same advisory namespace as checkout", async () => {

    reset();

    await request(
        "POST",
        "",
        { plant_id: 1, quantity: 1 }
    );

    const lock = queries[
        customerLockIndex()
    ];

    assert.ok(lock);

    assert.deepEqual(
        lock.params,
        [90211, 10]
    );
});

test("CV18: locks customer before plant and cart", async () => {

    reset();

    await request(
        "POST",
        "",
        { plant_id: 1, quantity: 1 }
    );

    const customer = customerLockIndex();

    const plant = queries.findIndex(
        q =>
            q.sql.includes("FROM public.plants") &&
            q.sql.includes("FOR UPDATE")
    );

    const cart = queries.findIndex(
        q =>
            q.sql.includes("FROM public.cart_items") &&
            q.sql.includes("FOR UPDATE")
    );

    assert.ok(customer >= 0);
    assert.ok(plant > customer);
    assert.ok(cart > plant);
});

test("CV19: configures transaction timeouts", async () => {

    reset();

    await request(
        "POST",
        "",
        { plant_id: 1, quantity: 1 }
    );

    assert.deepEqual(
        queries.slice(0, 3).map(q => q.sql),
        [
            "BEGIN ISOLATION LEVEL READ COMMITTED",
            "SET LOCAL lock_timeout = '5s'",
            "SET LOCAL statement_timeout = '15s'"
        ]
    );
});

// ======================================================
// 9. RESERVATION-AWARE PUT
// ======================================================

test("CV20: updates quantity within availability", async () => {

    reset();

    const res = await request(
        "PUT",
        "/1",
        { quantity: 6 }
    );

    assert.equal(res.status, 200);
    assert.equal(res.body.cartItem.quantity, 6);

    committed();
});

test("CV21: rejects excessive update quantity", async () => {

    reset();

    const res = await request(
        "PUT",
        "/1",
        { quantity: 7 }
    );

    assert.equal(res.status, 409);
    assert.equal(res.body.available_stock, 6);

    rolledBack();
});

test("CV22: rejects missing or foreign cart item", async () => {

    reset({ missingCart: true });

    const res = await request(
        "PUT",
        "/1",
        { quantity: 2 }
    );

    assert.equal(res.status, 404);

    rolledBack();
});

test("CV23: PUT uses shared customer lock", async () => {

    reset();

    await request(
        "PUT",
        "/1",
        { quantity: 2 }
    );

    const lock = customerLockIndex();

    const update = queries.findIndex(
        q => q.sql.startsWith(
            "UPDATE public.cart_items"
        )
    );

    assert.ok(lock >= 0);
    assert.ok(update > lock);
});

test("CV24: PUT rejects archived plant", async () => {

    reset({
        plant: { is_active: false }
    });

    const res = await request(
        "PUT",
        "/1",
        { quantity: 2 }
    );

    assert.equal(res.status, 409);

    rolledBack();
});

// ======================================================
// 10. TRANSACTIONAL DELETE
// ======================================================

test("CV25: deletes owned cart item", async () => {

    reset();

    const res = await request(
        "DELETE",
        "/1"
    );

    assert.equal(res.status, 200);

    committed();
});

test("CV26: rejects missing or foreign deletion", async () => {

    reset({ missingCart: true });

    const res = await request(
        "DELETE",
        "/1"
    );

    assert.equal(res.status, 404);

    rolledBack();
});

test("CV27: DELETE acquires shared customer lock", async () => {

    reset();

    await request(
        "DELETE",
        "/1"
    );

    const lock = customerLockIndex();

    const deletion = queries.findIndex(
        q => q.sql.startsWith(
            "DELETE FROM public.cart_items"
        )
    );

    assert.ok(lock >= 0);
    assert.ok(deletion > lock);

    assert.deepEqual(
        queries[deletion].params,
        [1, 10]
    );
});

test("CV28: deletion does not modify inventory", async () => {

    reset();

    await request(
        "DELETE",
        "/1"
    );

    assert.equal(
        queries.some(
            q => q.sql.includes(
                "public.plants"
            )
        ),
        false
    );
});

// ======================================================
// 11. DATABASE FAILURE HANDLING
// ======================================================

test("CV29: rolls back failed cart insertion", async () => {

    reset({
        failAt:
            "INSERT INTO public.cart_items"
    });

    const res = await request(
        "POST",
        "",
        { plant_id: 1, quantity: 1 }
    );

    assert.equal(res.status, 500);

    rolledBack();

    assert.deepEqual(releases, [true]);
});

test("CV30: rolls back failed cart update", async () => {

    reset({
        failAt:
            "UPDATE public.cart_items"
    });

    const res = await request(
        "PUT",
        "/1",
        { quantity: 2 }
    );

    assert.equal(res.status, 500);

    rolledBack();
});

test("CV31: rolls back failed deletion", async () => {

    reset({
        failAt:
            "DELETE FROM public.cart_items"
    });

    const res = await request(
        "DELETE",
        "/1"
    );

    assert.equal(res.status, 500);

    rolledBack();
});

const transientErrors = [
    "55P03",
    "40P01",
    "40001",
    "57014"
];

for (const code of transientErrors) {

    test(
        `CV32.${code}: returns safe temporary failure`,
        async () => {

            reset({
                failAt:
                    "pg_advisory_xact_lock",
                errorCode: code
            });

            const res = await request(
                "POST",
                "",
                { plant_id: 1, quantity: 1 }
            );

            assert.equal(res.status, 503);

            assert.equal(
                res.body.code,
                "CART_TEMPORARILY_BUSY"
            );

            rolledBack();

            assert.equal(
                queries.some(
                    q => q.sql.startsWith(
                        "INSERT INTO public.cart_items"
                    )
                ),
                false
            );
        }
    );
}

test("CV33: does not expose database error details", async () => {

    reset({
        failAt:
            "INSERT INTO public.cart_items"
    });

    const res = await request(
        "POST",
        "",
        { plant_id: 1, quantity: 1 }
    );

    assert.equal(res.status, 500);

    assert.equal(
        JSON.stringify(res.body).includes(
            "Synthetic database error"
        ),
        false
    );
});
