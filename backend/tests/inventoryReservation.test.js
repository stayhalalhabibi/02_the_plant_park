
"use strict";

// ======================================================
// THE PLANT PARK
// INVENTORY RESERVATION UNIT TESTS
// ======================================================

const test = require("node:test");
const assert = require("node:assert/strict");

const {
    DEFAULT_RESERVATION_MINUTES,
    InventoryError,
    aggregateItems,
    assertValidInventory,
    lockInventory,
    reserveInventory,
    consumeReservation,
    releaseReservation,
    assertReservationConsistency
} = require("../utils/inventoryReservation");

const MAX_INT = 2147483647;

// ======================================================
// 1. TEST HELPERS
// ======================================================

function item(plant_id = 1, quantity = 1) {
    return { plant_id, quantity };
}

function plant(overrides = {}) {
    return {
        id: 1,
        name: "Test Monstera",
        stock: 10,
        reserved_stock: 0,
        is_active: true,
        ...overrides
    };
}

function hasCode(code) {
    return error =>
        error instanceof InventoryError &&
        error.code === code;
}

// Mock PostgreSQL client.
//
// Every expected SQL statement must execute in order.
// Unexpected queries or parameters fail the test.

function mockClient(steps = []) {

    const queries = [];
    let index = 0;

    return {

        queries,

        async query(sql, params = []) {

            const normalizedSQL = sql
                .replace(/\s+/g, " ")
                .trim();

            queries.push({
                sql: normalizedSQL,
                params
            });

            assert.ok(
                index < steps.length,
                `Unexpected SQL: ${normalizedSQL}`
            );

            const step = steps[index++];

            assert.match(
                normalizedSQL,
                step.sql
            );

            if (step.params !== undefined) {
                assert.deepEqual(
                    params,
                    step.params
                );
            }

            if (step.error) {
                throw step.error;
            }

            return {
                rows: step.rows || [],
                rowCount: (step.rows || []).length
            };
        },

        release() {
            assert.fail(
                "Utility must not release caller's client"
            );
        },

        assertComplete() {
            assert.equal(
                index,
                steps.length,
                "Expected SQL statements were not executed"
            );
        }
    };
}

function lockStep(rows, ids = [1]) {
    return {
        sql: /ORDER BY id ASC FOR UPDATE/,
        params: [ids],
        rows
    };
}

function reserveStep(quantity, id, stock, reserved) {
    return {
        sql: /SET reserved_stock = reserved_stock \+ \$1/,
        params: [quantity, id],
        rows: [{
            id,
            stock,
            reserved_stock: reserved
        }]
    };
}

function consumeStep(quantity, id, stock, reserved) {
    return {
        sql: /SET stock = stock - \$1, reserved_stock = reserved_stock - \$1/,
        params: [quantity, id],
        rows: [{
            id,
            stock,
            reserved_stock: reserved
        }]
    };
}

function releaseStep(quantity, id, stock, reserved) {
    return {
        sql: /SET reserved_stock = reserved_stock - \$1/,
        params: [quantity, id],
        rows: [{
            id,
            stock,
            reserved_stock: reserved
        }]
    };
}

// ======================================================
// 2. CONSTANT AND ERROR TESTS
// ======================================================

test("exports proposed reservation duration", () => {

    assert.equal(
        DEFAULT_RESERVATION_MINUTES,
        15
    );
});

test("InventoryError preserves error details", () => {

    const error = new InventoryError(
        "TEST_ERROR",
        "Test message",
        { plant_id: 1 }
    );

    assert.ok(error instanceof Error);
    assert.equal(error.name, "InventoryError");
    assert.equal(error.code, "TEST_ERROR");
    assert.equal(error.message, "Test message");

    assert.deepEqual(
        error.details,
        { plant_id: 1 }
    );
});

// ======================================================
// 3. AGGREGATION TESTS
// ======================================================

test("aggregates one plant", () => {

    assert.deepEqual(
        aggregateItems([item(1, 4)]),
        [item(1, 4)]
    );
});

test("aggregates duplicate plants", () => {

    assert.deepEqual(
        aggregateItems([
            item(1, 2),
            item(1, 3)
        ]),
        [item(1, 5)]
    );
});

test("sorts plants in ascending ID order", () => {

    assert.deepEqual(
        aggregateItems([
            item(9, 2),
            item(2, 3),
            item(1, 4)
        ]),
        [
            item(1, 4),
            item(2, 3),
            item(9, 2)
        ]
    );
});

test("normalizes numeric strings", () => {

    assert.deepEqual(
        aggregateItems([
            item("1", "2"),
            item(1, 3)
        ]),
        [item(1, 5)]
    );
});

test("accepts maximum PostgreSQL integer", () => {

    assert.deepEqual(
        aggregateItems([
            item(MAX_INT, MAX_INT)
        ]),
        [item(MAX_INT, MAX_INT)]
    );
});

test("rejects aggregate quantity overflow", () => {

    assert.throws(
        () => aggregateItems([
            item(1, MAX_INT),
            item(1, 1)
        ]),
        hasCode("QUANTITY_OVERFLOW")
    );
});

test("does not mutate original items", () => {

    const original = Object.freeze([
        Object.freeze(item(3, 2)),
        Object.freeze(item(1, 4))
    ]);

    aggregateItems(original);

    assert.deepEqual(
        original,
        [item(3, 2), item(1, 4)]
    );
});

// ======================================================
// 4. INVALID ITEM COLLECTIONS
// ======================================================

const invalidCollections = [
    [],
    null,
    undefined,
    {},
    "items",
    123,
    true
];

invalidCollections.forEach((value, index) => {

    test(`rejects invalid collection ${index + 1}`, () => {

        assert.throws(
            () => aggregateItems(value),
            hasCode("EMPTY_ITEMS")
        );
    });
});

// ======================================================
// 5. INVALID PLANT IDS
// ======================================================

const invalidIds = [
    0,
    -1,
    1.5,
    MAX_INT + 1,
    NaN,
    Infinity,
    null,
    undefined,
    true,
    false,
    "",
    " ",
    "abc",
    "1.5",
    "1e2",
    "0x10",
    "-1",
    "2147483648",
    [],
    {},
    [1]
];

invalidIds.forEach((value, index) => {

    test(`rejects invalid plant ID ${index + 1}`, () => {

        assert.throws(
            () => aggregateItems([{
                plant_id: value,
                quantity: 1
            }]),
            hasCode("INVALID_ITEM")
        );
    });
});

// ======================================================
// 6. INVALID QUANTITIES
// ======================================================

const invalidQuantities = [
    0,
    -1,
    1.5,
    MAX_INT + 1,
    NaN,
    Infinity,
    null,
    undefined,
    true,
    false,
    "",
    " ",
    "abc",
    "1.5",
    "1e2",
    "0x10",
    "-1",
    "2147483648",
    [],
    {},
    [1]
];

invalidQuantities.forEach((value, index) => {

    test(`rejects invalid quantity ${index + 1}`, () => {

        assert.throws(
            () => aggregateItems([{
                plant_id: 1,
                quantity: value
            }]),
            hasCode("INVALID_ITEM")
        );
    });
});

// ======================================================
// 7. INVALID ITEM OBJECTS
// ======================================================

const invalidItems = [
    null,
    undefined,
    [],
    {},
    1,
    "plant",
    true,
    new Date()
];

invalidItems.forEach((value, index) => {

    test(`rejects invalid item object ${index + 1}`, () => {

        assert.throws(
            () => aggregateItems([value]),
            hasCode("INVALID_ITEM")
        );
    });
});

// ======================================================
// 8. INVENTORY STATE VALIDATION
// ======================================================

test("calculates available inventory", () => {

    assert.equal(
        assertValidInventory(
            plant({ reserved_stock: 4 })
        ),
        6
    );
});

test("accepts fully reserved inventory", () => {

    assert.equal(
        assertValidInventory(
            plant({ reserved_stock: 10 })
        ),
        0
    );
});

test("accepts zero physical inventory", () => {

    assert.equal(
        assertValidInventory(
            plant({ stock: 0 })
        ),
        0
    );
});

test("accepts valid archived inventory state", () => {

    assert.equal(
        assertValidInventory(
            plant({ is_active: false })
        ),
        10
    );
});

const invalidInventory = [
    null,
    {},
    plant({ id: 0 }),
    plant({ stock: -1 }),
    plant({ stock: null }),
    plant({ stock: "10" }),
    plant({ stock: 1.5 }),
    plant({ stock: MAX_INT + 1 }),
    plant({ reserved_stock: -1 }),
    plant({ reserved_stock: null }),
    plant({ reserved_stock: "4" }),
    plant({ reserved_stock: 1.5 }),
    plant({ reserved_stock: 11 }),
    plant({ is_active: null }),
    plant({ is_active: "true" })
];

invalidInventory.forEach((value, index) => {

    test(`rejects invalid inventory state ${index + 1}`, () => {

        assert.throws(
            () => assertValidInventory(value),
            hasCode("INVALID_INVENTORY")
        );
    });
});

// ======================================================
// 9. TRANSACTION CLIENT VALIDATION
// ======================================================

const invalidClients = [
    null,
    undefined,
    {},
    { query() {} },
    { release() {} }
];

invalidClients.forEach((client, index) => {

    test(`rejects invalid client ${index + 1}`, async () => {

        await assert.rejects(
            () => lockInventory(client, [item()]),
            hasCode("INVALID_CLIENT")
        );
    });
});

// ======================================================
// 10. INVENTORY LOCKING
// ======================================================

test("locks inventory using sorted plant IDs", async () => {

    const client = mockClient([
        lockStep([
            plant({ id: 1 }),
            plant({ id: 3 })
        ], [1, 3])
    ]);

    const result = await lockInventory(
        client,
        [
            item(3, 2),
            item(1, 4),
            item(3, 1)
        ]
    );

    assert.deepEqual(
        result.map(row => ({
            plant_id: row.plant_id,
            quantity: row.quantity
        })),
        [
            item(1, 4),
            item(3, 3)
        ]
    );

    client.assertComplete();
});

test("rejects missing plant records", async () => {

    const client = mockClient([
        lockStep([])
    ]);

    await assert.rejects(
        () => lockInventory(client, [item()]),
        hasCode("PLANT_NOT_FOUND")
    );

    client.assertComplete();
});

test("rejects corrupt database inventory", async () => {

    const client = mockClient([
        lockStep([
            plant({ reserved_stock: 11 })
        ])
    ]);

    await assert.rejects(
        () => lockInventory(client, [item()]),
        hasCode("INVALID_INVENTORY")
    );

    client.assertComplete();
});

// ======================================================
// 11. RESERVATION TESTS
// ======================================================

test("reserves available stock", async () => {

    const client = mockClient([
        lockStep([plant()]),
        reserveStep(4, 1, 10, 4)
    ]);

    const result = await reserveInventory(
        client,
        [item(1, 4)]
    );

    assert.deepEqual(result, [{
        plant_id: 1,
        quantity: 4,
        stock: 10,
        reserved_stock: 4,
        available_stock: 6
    }]);

    client.assertComplete();
});

test("adds reservation to existing reserved stock", async () => {

    const client = mockClient([
        lockStep([
            plant({ reserved_stock: 3 })
        ]),
        reserveStep(2, 1, 10, 5)
    ]);

    const result = await reserveInventory(
        client,
        [item(1, 2)]
    );

    assert.equal(result[0].reserved_stock, 5);
    assert.equal(result[0].available_stock, 5);

    client.assertComplete();
});

test("reserves all remaining available inventory", async () => {

    const client = mockClient([
        lockStep([
            plant({ reserved_stock: 4 })
        ]),
        reserveStep(6, 1, 10, 10)
    ]);

    const result = await reserveInventory(
        client,
        [item(1, 6)]
    );

    assert.equal(result[0].available_stock, 0);

    client.assertComplete();
});

test("rejects insufficient available inventory", async () => {

    const client = mockClient([
        lockStep([
            plant({ reserved_stock: 8 })
        ])
    ]);

    await assert.rejects(
        () => reserveInventory(client, [item(1, 3)]),
        hasCode("INSUFFICIENT_STOCK")
    );

    client.assertComplete();
});

test("rejects archived plants", async () => {

    const client = mockClient([
        lockStep([
            plant({ is_active: false })
        ])
    ]);

    await assert.rejects(
        () => reserveInventory(client, [item()]),
        hasCode("PLANT_UNAVAILABLE")
    );

    client.assertComplete();
});

test("validates all plants before updating any stock", async () => {

    const client = mockClient([
        lockStep([
            plant({ id: 1 }),
            plant({
                id: 2,
                reserved_stock: 10
            })
        ], [1, 2])
    ]);

    await assert.rejects(
        () => reserveInventory(
            client,
            [item(1, 2), item(2, 1)]
        ),
        hasCode("INSUFFICIENT_STOCK")
    );

    assert.equal(client.queries.length, 1);

    client.assertComplete();
});

test("reserves multiple plants in ascending order", async () => {

    const client = mockClient([
        lockStep([
            plant({ id: 1 }),
            plant({ id: 2 })
        ], [1, 2]),
        reserveStep(2, 1, 10, 2),
        reserveStep(3, 2, 10, 3)
    ]);

    const result = await reserveInventory(
        client,
        [item(2, 3), item(1, 2)]
    );

    assert.equal(result.length, 2);
    assert.equal(result[0].plant_id, 1);
    assert.equal(result[1].plant_id, 2);

    client.assertComplete();
});

test("rejects failed reservation update", async () => {

    const client = mockClient([
        lockStep([plant()]),
        {
            sql: /SET reserved_stock/,
            params: [1, 1],
            rows: []
        }
    ]);

    await assert.rejects(
        () => reserveInventory(client, [item()]),
        hasCode("RESERVATION_FAILED")
    );

    client.assertComplete();
});

// ======================================================
// 12. CONSUMPTION TESTS
// ======================================================

test("consumes reserved inventory", async () => {

    const client = mockClient([
        lockStep([
            plant({ reserved_stock: 4 })
        ]),
        consumeStep(4, 1, 6, 0)
    ]);

    const result = await consumeReservation(
        client,
        [item(1, 4)]
    );

    assert.deepEqual(result, [{
        plant_id: 1,
        quantity: 4,
        stock: 6,
        reserved_stock: 0,
        available_stock: 6
    }]);

    client.assertComplete();
});

test("consumes part of aggregate reserved inventory", async () => {

    const client = mockClient([
        lockStep([
            plant({ reserved_stock: 7 })
        ]),
        consumeStep(3, 1, 7, 4)
    ]);

    const result = await consumeReservation(
        client,
        [item(1, 3)]
    );

    assert.equal(result[0].stock, 7);
    assert.equal(result[0].reserved_stock, 4);
    assert.equal(result[0].available_stock, 3);

    client.assertComplete();
});

test("rejects consumption beyond reserved stock", async () => {

    const client = mockClient([
        lockStep([
            plant({ reserved_stock: 2 })
        ])
    ]);

    await assert.rejects(
        () => consumeReservation(
            client,
            [item(1, 3)]
        ),
        hasCode("RESERVATION_INCONSISTENT")
    );

    client.assertComplete();
});

test("validates all consumption items before updates", async () => {

    const client = mockClient([
        lockStep([
            plant({
                id: 1,
                reserved_stock: 4
            }),
            plant({
                id: 2,
                reserved_stock: 0
            })
        ], [1, 2])
    ]);

    await assert.rejects(
        () => consumeReservation(
            client,
            [item(1, 2), item(2, 1)]
        ),
        hasCode("RESERVATION_INCONSISTENT")
    );

    assert.equal(client.queries.length, 1);

    client.assertComplete();
});

test("allows existing reserved stock consumption after archive", async () => {

    const client = mockClient([
        lockStep([
            plant({
                reserved_stock: 4,
                is_active: false
            })
        ]),
        consumeStep(4, 1, 6, 0)
    ]);

    const result = await consumeReservation(
        client,
        [item(1, 4)]
    );

    assert.equal(result[0].stock, 6);

    client.assertComplete();
});

test("rejects failed consumption update", async () => {

    const client = mockClient([
        lockStep([
            plant({ reserved_stock: 4 })
        ]),
        {
            sql: /SET stock = stock - \$1/,
            params: [4, 1],
            rows: []
        }
    ]);

    await assert.rejects(
        () => consumeReservation(
            client,
            [item(1, 4)]
        ),
        hasCode("CONSUMPTION_FAILED")
    );

    client.assertComplete();
});

// ======================================================
// 13. RELEASE TESTS
// ======================================================

test("releases reserved inventory", async () => {

    const client = mockClient([
        lockStep([
            plant({ reserved_stock: 4 })
        ]),
        releaseStep(4, 1, 10, 0)
    ]);

    const result = await releaseReservation(
        client,
        [item(1, 4)]
    );

    assert.equal(result[0].stock, 10);
    assert.equal(result[0].reserved_stock, 0);
    assert.equal(result[0].available_stock, 10);

    client.assertComplete();
});

test("releases part of aggregate reserved inventory", async () => {

    const client = mockClient([
        lockStep([
            plant({ reserved_stock: 7 })
        ]),
        releaseStep(3, 1, 10, 4)
    ]);

    const result = await releaseReservation(
        client,
        [item(1, 3)]
    );

    assert.equal(result[0].reserved_stock, 4);
    assert.equal(result[0].available_stock, 6);

    client.assertComplete();
});

test("rejects release beyond reserved stock", async () => {

    const client = mockClient([
        lockStep([
            plant({ reserved_stock: 2 })
        ])
    ]);

    await assert.rejects(
        () => releaseReservation(
            client,
            [item(1, 3)]
        ),
        hasCode("RESERVATION_INCONSISTENT")
    );

    client.assertComplete();
});

test("allows reservation release for archived plants", async () => {

    const client = mockClient([
        lockStep([
            plant({
                reserved_stock: 4,
                is_active: false
            })
        ]),
        releaseStep(4, 1, 10, 0)
    ]);

    const result = await releaseReservation(
        client,
        [item(1, 4)]
    );

    assert.equal(result[0].reserved_stock, 0);

    client.assertComplete();
});

test("validates all release items before updates", async () => {

    const client = mockClient([
        lockStep([
            plant({
                id: 1,
                reserved_stock: 4
            }),
            plant({
                id: 2,
                reserved_stock: 0
            })
        ], [1, 2])
    ]);

    await assert.rejects(
        () => releaseReservation(
            client,
            [item(1, 2), item(2, 1)]
        ),
        hasCode("RESERVATION_INCONSISTENT")
    );

    assert.equal(client.queries.length, 1);

    client.assertComplete();
});

test("rejects failed release update", async () => {

    const client = mockClient([
        lockStep([
            plant({ reserved_stock: 4 })
        ]),
        {
            sql: /SET reserved_stock = reserved_stock - \$1/,
            params: [4, 1],
            rows: []
        }
    ]);

    await assert.rejects(
        () => releaseReservation(
            client,
            [item(1, 4)]
        ),
        hasCode("RELEASE_FAILED")
    );

    client.assertComplete();
});

// ======================================================
// 14. CROSS-TABLE CONSISTENCY TESTS
// ======================================================

test("accepts consistent reservation totals", async () => {

    const client = mockClient([{
        sql: /WITH active_reservations AS/,
        rows: []
    }]);

    assert.equal(
        await assertReservationConsistency(client),
        true
    );

    client.assertComplete();
});

test("detects inconsistent reservation totals", async () => {

    const inconsistentRows = [{
        plant_id: 1,
        stock: 10,
        reserved_stock: 4,
        expected_reserved: "6"
    }];

    const client = mockClient([{
        sql: /WITH active_reservations AS/,
        rows: inconsistentRows
    }]);

    await assert.rejects(
        () => assertReservationConsistency(client),
        error => {
            assert.equal(
                error.code,
                "RESERVATION_INCONSISTENT"
            );

            assert.deepEqual(
                error.details,
                inconsistentRows
            );

            return true;
        }
    );

    client.assertComplete();
});

// ======================================================
// 15. DATABASE FAILURE HANDLING
// ======================================================

test("propagates database locking failure", async () => {

    const failure = new Error("Database unavailable");

    const client = mockClient([{
        sql: /FOR UPDATE/,
        error: failure
    }]);

    await assert.rejects(
        () => lockInventory(client, [item()]),
        error => error === failure
    );

    client.assertComplete();
});

test("propagates reservation update failure", async () => {

    const failure = new Error("Database update failed");

    const client = mockClient([
        lockStep([plant()]),
        {
            sql: /SET reserved_stock/,
            error: failure
        }
    ]);

    await assert.rejects(
        () => reserveInventory(client, [item()]),
        error => error === failure
    );

    client.assertComplete();
});

test("propagates consumption update failure", async () => {

    const failure = new Error("Database update failed");

    const client = mockClient([
        lockStep([
            plant({ reserved_stock: 4 })
        ]),
        {
            sql: /SET stock = stock - \$1/,
            error: failure
        }
    ]);

    await assert.rejects(
        () => consumeReservation(
            client,
            [item(1, 4)]
        ),
        error => error === failure
    );

    client.assertComplete();
});

test("propagates release update failure", async () => {

    const failure = new Error("Database update failed");

    const client = mockClient([
        lockStep([
            plant({ reserved_stock: 4 })
        ]),
        {
            sql: /SET reserved_stock = reserved_stock - \$1/,
            error: failure
        }
    ]);

    await assert.rejects(
        () => releaseReservation(
            client,
            [item(1, 4)]
        ),
        error => error === failure
    );

    client.assertComplete();
});

test("propagates consistency audit failure", async () => {

    const failure = new Error("Database unavailable");

    const client = mockClient([{
        sql: /WITH active_reservations AS/,
        error: failure
    }]);

    await assert.rejects(
        () => assertReservationConsistency(client),
        error => error === failure
    );

    client.assertComplete();
});

// ======================================================
// END OF INVENTORY RESERVATION UNIT TESTS
// ======================================================
