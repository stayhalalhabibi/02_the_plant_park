
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const jwt = require("jsonwebtoken");
const { once } = require("node:events");

// ========================================
// 1. ISOLATED TEST ENVIRONMENT
// ========================================

process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "customer-plant-test-secret";
process.env.ADMIN_JWT_SECRET = "admin-plant-test-secret";

delete process.env.RESEND_API_KEY;

// ========================================
// 2. MOCK DATABASE
// ========================================

const dbPath = require.resolve("../config/db");

const mockPool = {
    query: async () => {
        throw new Error("Unexpected database query");
    },

    connect: async () => {
        throw new Error("Real database connections blocked");
    }
};

require.cache[dbPath] = {
    id: dbPath,
    filename: dbPath,
    loaded: true,
    exports: mockPool
};

const adminPlantRoutes =
    require("../routes/adminPlantRoutes");

// ========================================
// 3. TEST FIXTURES
// ========================================

const admin = {
    id: "2",
    name: "Test Admin",
    email: "admin@example.invalid",
    role: "admin",
    status: "active",
    token_version: 0
};

const ownerAccount = {
    ...admin,
    id: "1",
    role: "owner"
};

const plant = {
    id: 1,
    name: "Monstera",
    description: "Indoor plant",
    price: "499.99",
    image_url: "/plant.jpg",
    stock: 15,
    category_id: 2,
    category: "Indoor Plants",
    is_active: true,
    created_at: "2026-01-01T00:00:00.000Z"
};

const validPayload = {
    name: "Monstera",
    description: "Indoor plant",
    price: 499.99,
    image_url: "/plant.jpg",
    category_id: 2
};

// ========================================
// 4. ADMIN TOKEN
// ========================================

function createToken(account) {
    return jwt.sign(
        {
            type: "admin",
            adminId: account.id,
            tokenVersion: account.token_version
        },
        process.env.ADMIN_JWT_SECRET,
        {
            algorithm: "HS256",
            expiresIn: "5m"
        }
    );
}

// ========================================
// 5. HTTP REQUEST HELPER
// ========================================

async function plantRequest({
    method = "GET",
    path = "/api/admin/plants",
    body,
    account = admin,
    permissions = ["manage_plants"],
    databaseSteps = []
} = {}) {
    const queries = [];
    const businessQueries = [];
    const unexpected = [];

    let stepIndex = 0;

    mockPool.query = async (sql, params = []) => {
        const normalized = sql
            .replace(/\s+/g, " ")
            .trim();

        queries.push({
            sql: normalized,
            params
        });

        // Admin authentication.
        if (/FROM admins WHERE id = \$1/i.test(normalized)) {
            return {
                rows: params[0] === account.id
                    ? [account]
                    : []
            };
        }

        // Permission verification.
        if (
            normalized.includes(
                "FROM admin_permission_assignments"
            )
        ) {
            return {
                rows: permissions.includes(params[1])
                    ? [{ allowed: 1 }]
                    : []
            };
        }

        businessQueries.push({
            sql: normalized,
            params
        });

        const step = databaseSteps[stepIndex++];

        if (!step || !step.match.test(normalized)) {
            unexpected.push(normalized);

            throw new Error(
                "Unexpected business database query"
            );
        }

        if (step.params !== undefined) {
            try {
                assert.deepEqual(params, step.params);
            } catch (error) {
                unexpected.push(error.message);
                throw error;
            }
        }

        if (step.error) {
            throw step.error;
        }

        return {
            rows: step.rows || [],
            rowCount: (step.rows || []).length
        };
    };

    mockPool.connect = async () => {
        unexpected.push("Unexpected database connection");
        throw new Error("Database connection blocked");
    };

    const app = express();

    app.use(express.json());
    app.use("/api/admin/plants", adminPlantRoutes);

    const server = app.listen(0, "127.0.0.1");

    try {
        await once(server, "listening");

        const response = await fetch(
            `http://127.0.0.1:${server.address().port}${path}`,
            {
                method,

                headers: {
                    Authorization:
                        `Bearer ${createToken(account)}`,

                    "Content-Type": "application/json",

                    "User-Agent":
                        "PlantIntegrationTest/1.0"
                },

                body: body === undefined
                    ? undefined
                    : JSON.stringify(body)
            }
        );

        const data = await response.json();

        assert.deepEqual(
            unexpected,
            [],
            "Unexpected database operations"
        );

        assert.equal(
            stepIndex,
            databaseSteps.length,
            "All expected SQL operations must execute"
        );

        return {
            status: response.status,
            data,
            queries,
            businessQueries
        };

    } finally {
        await new Promise((resolve, reject) => {
            server.close(error => {
                if (error) reject(error);
                else resolve();
            });
        });
    }
}

// ========================================
// 6. DATABASE STEP HELPERS
// ========================================

function categoryExists(id = 2) {
    return {
        match: /^SELECT id FROM categories WHERE id = \$1$/i,
        params: [id],
        rows: [{ id }]
    };
}

function plantExists(id = 1) {
    return {
        match: /^SELECT id FROM plants WHERE id = \$1$/i,
        params: [id],
        rows: [{ id }]
    };
}

function auditStep() {
    return {
        match: /^INSERT INTO admin_audit_logs/i,
        rows: []
    };
}

function verifyAudit(result, action, expectedPlant) {
    const audit = result.businessQueries.find(
        query =>
            /^INSERT INTO admin_audit_logs/i.test(query.sql)
    );

    assert.ok(audit, "Audit log query must execute");

    assert.equal(audit.params[0], admin.id);
    assert.equal(audit.params[1], action);
    assert.equal(audit.params[2], null);

    assert.deepEqual(
        JSON.parse(audit.params[3]),
        {
            plantId: expectedPlant.id,
            plantName: expectedPlant.name
        }
    );

    assert.equal(audit.params[4], "127.0.0.1");
    assert.equal(
        audit.params[5],
        "PlantIntegrationTest/1.0"
    );
}

// ========================================
// 7. PLANT LIST TESTS
// ========================================

test("plant list returns default pagination", async () => {
    const result = await plantRequest({
        databaseSteps: [
            {
                match: /^SELECT plants\.id/i,
                params: ["all", "", "%%", 20, 0],
                rows: [plant]
            },
            {
                match: /^SELECT COUNT\(\*\)::int AS total/i,
                params: ["all", "", "%%"],
                rows: [{ total: 1 }]
            }
        ]
    });

    assert.equal(result.status, 200);
    assert.equal(result.data.success, true);
    assert.deepEqual(result.data.plants, [plant]);

    assert.deepEqual(result.data.pagination, {
        page: 1,
        limit: 20,
        total: 1,
        totalPages: 1
    });
});

test("plant list supports custom pagination", async () => {
    const result = await plantRequest({
        path: "/api/admin/plants?page=2&limit=10",

        databaseSteps: [
            {
                match: /^SELECT plants\.id/i,
                params: ["all", "", "%%", 10, 10],
                rows: [plant]
            },
            {
                match: /^SELECT COUNT/i,
                params: ["all", "", "%%"],
                rows: [{ total: 25 }]
            }
        ]
    });

    assert.equal(result.status, 200);

    assert.deepEqual(result.data.pagination, {
        page: 2,
        limit: 10,
        total: 25,
        totalPages: 3
    });
});

test("plant list supports active status", async () => {
    const result = await plantRequest({
        path: "/api/admin/plants?status=active",

        databaseSteps: [
            {
                match: /^SELECT plants\.id/i,
                params: ["active", "", "%%", 20, 0],
                rows: [plant]
            },
            {
                match: /^SELECT COUNT/i,
                params: ["active", "", "%%"],
                rows: [{ total: 1 }]
            }
        ]
    });

    assert.equal(result.status, 200);
    assert.equal(result.data.plants[0].is_active, true);
});

test("plant list supports archived status", async () => {
    const archived = {
        ...plant,
        is_active: false
    };

    const result = await plantRequest({
        path: "/api/admin/plants?status=archived",

        databaseSteps: [
            {
                match: /^SELECT plants\.id/i,
                params: ["archived", "", "%%", 20, 0],
                rows: [archived]
            },
            {
                match: /^SELECT COUNT/i,
                params: ["archived", "", "%%"],
                rows: [{ total: 1 }]
            }
        ]
    });

    assert.equal(result.status, 200);
    assert.equal(result.data.plants[0].is_active, false);
});

test("plant search uses parameterized SQL", async () => {
    const search = "Monstera' OR 1=1 --";

    const result = await plantRequest({
        path:
            "/api/admin/plants?search=" +
            encodeURIComponent(search),

        databaseSteps: [
            {
                match: /^SELECT plants\.id/i,
                params: [
                    "all",
                    search,
                    `%${search}%`,
                    20,
                    0
                ],
                rows: []
            },
            {
                match: /^SELECT COUNT/i,
                params: [
                    "all",
                    search,
                    `%${search}%`
                ],
                rows: [{ total: 0 }]
            }
        ]
    });

    assert.equal(result.status, 200);

    for (const query of result.businessQueries) {
        assert.equal(query.sql.includes(search), false);
    }
});

test("empty plant list returns valid pagination", async () => {
    const result = await plantRequest({
        databaseSteps: [
            {
                match: /^SELECT plants\.id/i,
                rows: []
            },
            {
                match: /^SELECT COUNT/i,
                rows: [{ total: 0 }]
            }
        ]
    });

    assert.equal(result.status, 200);
    assert.deepEqual(result.data.plants, []);
    assert.equal(result.data.pagination.total, 0);
    assert.equal(result.data.pagination.totalPages, 0);
});

// ========================================
// 8. PLANT DETAILS TESTS
// ========================================

test("plant details returns requested plant", async () => {
    const result = await plantRequest({
        path: "/api/admin/plants/1",

        databaseSteps: [
            {
                match: /^SELECT plants\.id/i,
                params: [1],
                rows: [plant]
            }
        ]
    });

    assert.equal(result.status, 200);
    assert.deepEqual(result.data.plant, plant);
});

test("missing plant details returns 404", async () => {
    const result = await plantRequest({
        path: "/api/admin/plants/999",

        databaseSteps: [
            {
                match: /^SELECT plants\.id/i,
                params: [999],
                rows: []
            }
        ]
    });

    assert.equal(result.status, 404);
    assert.equal(result.data.success, false);
});

test("owner can retrieve plant without permission query", async () => {
    const result = await plantRequest({
        account: ownerAccount,
        permissions: [],
        path: "/api/admin/plants/1",

        databaseSteps: [
            {
                match: /^SELECT plants\.id/i,
                params: [1],
                rows: [plant]
            }
        ]
    });

    assert.equal(result.status, 200);
    assert.equal(result.queries.length, 2);
});

// ========================================
// 9. PLANT CREATION TESTS
// ========================================

test("valid plant creation initializes zero stock", async () => {
    const created = {
        ...plant,
        stock: 0
    };

    const result = await plantRequest({
        method: "POST",
        body: validPayload,

        databaseSteps: [
            categoryExists(),
            {
                match: /^INSERT INTO plants/i,
                params: [
                    "Monstera",
                    "Indoor plant",
                    499.99,
                    "/plant.jpg",
                    2
                ],
                rows: [created]
            },
            auditStep()
        ]
    });

    assert.equal(result.status, 201);
    assert.equal(result.data.success, true);
    assert.equal(result.data.plant.stock, 0);
    assert.equal(result.data.plant.is_active, true);

    const insert = result.businessQueries[1];

    assert.match(
        insert.sql,
        /VALUES \(\$1, \$2, \$3, \$4, \$5, 0, TRUE\)/i
    );

    verifyAudit(result, "plant_created", created);
});

test("plant creation accepts optional null fields", async () => {
    const created = {
        ...plant,
        description: null,
        image_url: null,
        category_id: null,
        stock: 0
    };

    const result = await plantRequest({
        method: "POST",

        body: {
            name: "Monstera",
            price: 499.99
        },

        databaseSteps: [
            {
                match: /^INSERT INTO plants/i,
                params: [
                    "Monstera",
                    null,
                    499.99,
                    null,
                    null
                ],
                rows: [created]
            },
            auditStep()
        ]
    });

    assert.equal(result.status, 201);
    assert.equal(result.data.plant.category_id, null);
});

test("plant creation rejects nonexistent category", async () => {
    const result = await plantRequest({
        method: "POST",

        body: {
            ...validPayload,
            category_id: 999
        },

        databaseSteps: [
            {
                match: /^SELECT id FROM categories/i,
                params: [999],
                rows: []
            }
        ]
    });

    assert.equal(result.status, 400);

    assert.equal(
        result.data.message,
        "Selected category does not exist."
    );
});

// Test supported image formats.

const validImages = [
    "/plant.jpg",
    "/images/monstera.png",
    "https://example.invalid/plant.jpg",
    "http://example.invalid/plant.jpg",
    "",
    null
];

for (const [index, image] of validImages.entries()) {
    test(`plant creation accepts image format ${index + 1}`, async () => {
        const normalizedImage = image || null;

        const created = {
            ...plant,
            stock: 0,
            image_url: normalizedImage,
            category_id: null
        };

        const result = await plantRequest({
            method: "POST",

            body: {
                ...validPayload,
                image_url: image,
                category_id: null
            },

            databaseSteps: [
                {
                    match: /^INSERT INTO plants/i,
                    params: [
                        "Monstera",
                        "Indoor plant",
                        499.99,
                        normalizedImage,
                        null
                    ],
                    rows: [created]
                },
                auditStep()
            ]
        });

        assert.equal(result.status, 201);

        assert.equal(
            result.data.plant.image_url,
            normalizedImage
        );
    });
}

test("plant creation normalizes whitespace and numeric strings", async () => {
    const result = await plantRequest({
        method: "POST",

        body: {
            name: "  Monstera  ",
            description: "  Indoor plant  ",
            price: "499.99",
            image_url: "  /plant.jpg  ",
            category_id: "2"
        },

        databaseSteps: [
            categoryExists(),
            {
                match: /^INSERT INTO plants/i,
                params: [
                    "Monstera",
                    "Indoor plant",
                    499.99,
                    "/plant.jpg",
                    2
                ],
                rows: [{ ...plant, stock: 0 }]
            },
            auditStep()
        ]
    });

    assert.equal(result.status, 201);
});

// ========================================
// 10. PLANT UPDATE TESTS
// ========================================

test("plant update preserves inventory and archive status", async () => {
    const updated = {
        ...plant,
        name: "Updated Monstera",
        price: "599.99",
        is_active: false
    };

    const result = await plantRequest({
        method: "PUT",
        path: "/api/admin/plants/1",

        body: {
            ...validPayload,
            name: "Updated Monstera",
            price: 599.99
        },

        databaseSteps: [
            plantExists(),
            categoryExists(),
            {
                match: /^UPDATE plants SET/i,
                params: [
                    "Updated Monstera",
                    "Indoor plant",
                    599.99,
                    "/plant.jpg",
                    2,
                    1
                ],
                rows: [updated]
            },
            auditStep()
        ]
    });

    assert.equal(result.status, 200);
    assert.equal(result.data.plant.stock, 15);
    assert.equal(result.data.plant.is_active, false);

    const update = result.businessQueries[2];

    const setClause = update.sql
        .split(/\bWHERE\b/i)[0];

    assert.doesNotMatch(setClause, /\bstock\b/i);
    assert.doesNotMatch(setClause, /\bis_active\b/i);

    verifyAudit(result, "plant_updated", updated);
});

test("plant update supports removing category", async () => {
    const result = await plantRequest({
        method: "PUT",
        path: "/api/admin/plants/1",

        body: {
            ...validPayload,
            category_id: null
        },

        databaseSteps: [
            plantExists(),
            {
                match: /^UPDATE plants SET/i,
                params: [
                    "Monstera",
                    "Indoor plant",
                    499.99,
                    "/plant.jpg",
                    null,
                    1
                ],
                rows: [{
                    ...plant,
                    category_id: null
                }]
            },
            auditStep()
        ]
    });

    assert.equal(result.status, 200);
    assert.equal(result.data.plant.category_id, null);
});

test("updating missing plant returns 404", async () => {
    const result = await plantRequest({
        method: "PUT",
        path: "/api/admin/plants/999",
        body: validPayload,

        databaseSteps: [
            {
                match: /^SELECT id FROM plants/i,
                params: [999],
                rows: []
            }
        ]
    });

    assert.equal(result.status, 404);
});

test("plant update rejects nonexistent category", async () => {
    const result = await plantRequest({
        method: "PUT",
        path: "/api/admin/plants/1",

        body: {
            ...validPayload,
            category_id: 999
        },

        databaseSteps: [
            plantExists(),
            {
                match: /^SELECT id FROM categories/i,
                params: [999],
                rows: []
            }
        ]
    });

    assert.equal(result.status, 400);
});

test("plant disappearing during update returns 404", async () => {
    const result = await plantRequest({
        method: "PUT",
        path: "/api/admin/plants/1",
        body: validPayload,

        databaseSteps: [
            plantExists(),
            categoryExists(),
            {
                match: /^UPDATE plants SET/i,
                rows: []
            }
        ]
    });

    assert.equal(result.status, 404);
});

// ========================================
// 11. ARCHIVE TESTS
// ========================================

test("plant archive performs soft deletion", async () => {
    const archived = {
        id: 1,
        name: "Monstera",
        is_active: false
    };

    const result = await plantRequest({
        method: "PATCH",
        path: "/api/admin/plants/1/archive",

        databaseSteps: [
            {
                match: /^UPDATE plants SET is_active = FALSE/i,
                params: [1],
                rows: [archived]
            },
            auditStep()
        ]
    });

    assert.equal(result.status, 200);
    assert.equal(result.data.plant.is_active, false);

    assert.match(
        result.businessQueries[0].sql,
        /WHERE id = \$1 AND is_active = TRUE/i
    );

    verifyAudit(result, "plant_archived", archived);
});

test("archiving already archived plant returns 409", async () => {
    const result = await plantRequest({
        method: "PATCH",
        path: "/api/admin/plants/1/archive",

        databaseSteps: [
            {
                match: /^UPDATE plants SET is_active = FALSE/i,
                params: [1],
                rows: []
            },
            plantExists()
        ]
    });

    assert.equal(result.status, 409);
});

test("archiving missing plant returns 404", async () => {
    const result = await plantRequest({
        method: "PATCH",
        path: "/api/admin/plants/999/archive",

        databaseSteps: [
            {
                match: /^UPDATE plants SET is_active = FALSE/i,
                params: [999],
                rows: []
            },
            {
                match: /^SELECT id FROM plants/i,
                params: [999],
                rows: []
            }
        ]
    });

    assert.equal(result.status, 404);
});

// ========================================
// 12. RESTORE TESTS
// ========================================

test("plant restore reactivates archived plant", async () => {
    const restored = {
        id: 1,
        name: "Monstera",
        is_active: true
    };

    const result = await plantRequest({
        method: "PATCH",
        path: "/api/admin/plants/1/restore",

        databaseSteps: [
            {
                match: /^UPDATE plants SET is_active = TRUE/i,
                params: [1],
                rows: [restored]
            },
            auditStep()
        ]
    });

    assert.equal(result.status, 200);
    assert.equal(result.data.plant.is_active, true);

    assert.match(
        result.businessQueries[0].sql,
        /WHERE id = \$1 AND is_active = FALSE/i
    );

    verifyAudit(result, "plant_restored", restored);
});

test("restoring already active plant returns 409", async () => {
    const result = await plantRequest({
        method: "PATCH",
        path: "/api/admin/plants/1/restore",

        databaseSteps: [
            {
                match: /^UPDATE plants SET is_active = TRUE/i,
                params: [1],
                rows: []
            },
            plantExists()
        ]
    });

    assert.equal(result.status, 409);
});

test("restoring missing plant returns 404", async () => {
    const result = await plantRequest({
        method: "PATCH",
        path: "/api/admin/plants/999/restore",

        databaseSteps: [
            {
                match: /^UPDATE plants SET is_active = TRUE/i,
                params: [999],
                rows: []
            },
            {
                match: /^SELECT id FROM plants/i,
                params: [999],
                rows: []
            }
        ]
    });

    assert.equal(result.status, 404);
});

// ========================================
// 13. DATABASE FAILURE TESTS
// ========================================

function databaseError() {
    const error = new Error(
        "Simulated database failure"
    );

    error.code = "ECONNREFUSED";

    return error;
}

test("plant list handles database failure", async () => {
    const result = await plantRequest({
        databaseSteps: [
            {
                match: /^SELECT plants\.id/i,
                error: databaseError()
            }
        ]
    });

    assert.equal(result.status, 500);
    assert.equal(result.data.success, false);
    assert.equal(
        result.data.message,
        "Unable to fetch plants."
    );
});

test("plant details handles database failure", async () => {
    const result = await plantRequest({
        path: "/api/admin/plants/1",

        databaseSteps: [
            {
                match: /^SELECT plants\.id/i,
                error: databaseError()
            }
        ]
    });

    assert.equal(result.status, 500);
    assert.equal(result.data.success, false);
});

test("plant creation failure does not execute audit query", async () => {
    const result = await plantRequest({
        method: "POST",
        body: validPayload,

        databaseSteps: [
            categoryExists(),
            {
                match: /^INSERT INTO plants/i,
                error: databaseError()
            }
        ]
    });

    assert.equal(result.status, 500);

    assert.equal(
        result.businessQueries.some(
            query =>
                /INSERT INTO admin_audit_logs/i.test(query.sql)
        ),
        false
    );
});

test("plant update failure does not execute audit query", async () => {
    const result = await plantRequest({
        method: "PUT",
        path: "/api/admin/plants/1",
        body: validPayload,

        databaseSteps: [
            plantExists(),
            categoryExists(),
            {
                match: /^UPDATE plants SET/i,
                error: databaseError()
            }
        ]
    });

    assert.equal(result.status, 500);
});

test("plant archive handles database failure", async () => {
    const result = await plantRequest({
        method: "PATCH",
        path: "/api/admin/plants/1/archive",

        databaseSteps: [
            {
                match: /^UPDATE plants SET is_active = FALSE/i,
                error: databaseError()
            }
        ]
    });

    assert.equal(result.status, 500);
});

test("plant restore handles database failure", async () => {
    const result = await plantRequest({
        method: "PATCH",
        path: "/api/admin/plants/1/restore",

        databaseSteps: [
            {
                match: /^UPDATE plants SET is_active = TRUE/i,
                error: databaseError()
            }
        ]
    });

    assert.equal(result.status, 500);
});
