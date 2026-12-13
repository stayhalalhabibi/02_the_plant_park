
const { test } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const jwt = require("jsonwebtoken");
const { once } = require("node:events");

// Isolated test configuration.
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "customer-integration-test-secret";
process.env.ADMIN_JWT_SECRET = "admin-integration-test-secret";
process.env.FRONTEND_URL = "http://localhost:5173";

delete process.env.RESEND_API_KEY;

// Mock PostgreSQL before importing route modules.
const dbPath = require.resolve("../config/db");

const mockPool = {
    query: async () => {
        throw new Error("Unexpected database query");
    },
    connect: async () => {
        throw new Error("Unexpected database connection");
    }
};

require.cache[dbPath] = {
    id: dbPath,
    filename: dbPath,
    loaded: true,
    exports: mockPool
};

// Block external email delivery.
const resendPath = require.resolve("resend");

require.cache[resendPath] = {
    id: resendPath,
    filename: resendPath,
    loaded: true,
    exports: {
        Resend: class {
            constructor() {
                this.emails = {
                    send: async () => {
                        throw new Error("Email blocked in tests");
                    }
                };
            }
        }
    }
};

const adminPlantRoutes =
    require("../routes/adminPlantRoutes");

const adminManagementRoutes =
    require("../routes/adminManagementRoutes");

    const adminCustomerRoutes =
    require("../routes/adminCustomerRoutes");

const activeAdmin = {
    id: "2",
    name: "Test Admin",
    email: "admin@example.com",
    role: "admin",
    status: "active",
    token_version: 0
};

const owner = {
    ...activeAdmin,
    id: "1",
    role: "owner"
};

function createAdminToken(account = activeAdmin, version = 0) {
    return jwt.sign(
        {
            type: "admin",
            adminId: account.id,
            tokenVersion: version
        },
        process.env.ADMIN_JWT_SECRET,
        {
            algorithm: "HS256",
            expiresIn: "5m"
        }
    );
}

function createCustomerToken() {
    return jwt.sign(
        {
            type: "customer",
            id: 7,
            email: "customer@example.com"
        },
        process.env.JWT_SECRET,
        {
            algorithm: "HS256",
            expiresIn: "5m"
        }
    );
}

async function request({
    method = "GET",
    path = "/api/admin/plants",
    token,
    body,
    account = activeAdmin,
    permissions = [],
    authFailure = false,
    permissionFailure = false
} = {}) {
    const queries = [];
    const unexpected = [];

    mockPool.connect = async () => {
        unexpected.push("Database connection");
        throw new Error("Unexpected database connection");
    };

    mockPool.query = async (sql, params = []) => {
        const normalized = sql.replace(/\s+/g, " ").trim();

        queries.push({
            sql: normalized,
            params
        });

        if (/FROM admins WHERE id = \$1/i.test(normalized)) {
            if (authFailure) {
                const error = new Error("Database unavailable");
                error.code = "ECONNREFUSED";
                throw error;
            }

            return {
                rows: account && params[0] === account.id
                    ? [account]
                    : []
            };
        }

        if (normalized.includes("FROM admin_permission_assignments")) {
            if (permissionFailure) {
                const error = new Error("Permission database unavailable");
                error.code = "ECONNREFUSED";
                throw error;
            }

            return {
                rows: permissions.includes(params[1])
                    ? [{ allowed: 1 }]
                    : []
            };
        }

        unexpected.push(normalized);
        throw new Error("Unexpected SQL query");
    };

    const app = express();

    app.use(express.json());
    app.use("/api/admin/plants", adminPlantRoutes);

    app.use("/api/admin/customers", adminCustomerRoutes);
    // Test-only mount for the actual management router.
    app.use("/api/admin/management", adminManagementRoutes);

    const server = app.listen(0, "127.0.0.1");

    try {
        await once(server, "listening");

        const headers = {};

        if (token !== undefined) {
            headers.Authorization = `Bearer ${token}`;
        }

        if (body !== undefined) {
            headers["Content-Type"] = "application/json";
        }

        const response = await fetch(
            `http://127.0.0.1:${server.address().port}${path}`,
            {
                method,
                headers,
                body: body === undefined
                    ? undefined
                    : JSON.stringify(body)
            }
        );

        const data = await response.json();

        assert.deepEqual(
            unexpected,
            [],
            "Unexpected database operations occurred"
        );

        return {
            status: response.status,
            data,
            queries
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

const plantEndpoints = [
    ["GET", "/api/admin/plants"],
    ["GET", "/api/admin/plants/1"],
    ["POST", "/api/admin/plants"],
    ["PUT", "/api/admin/plants/1"],
    ["PATCH", "/api/admin/plants/1/archive"],
    ["PATCH", "/api/admin/plants/1/restore"]
];

// 1–6. Every plant endpoint requires authentication.
for (const [method, path] of plantEndpoints) {
    test(`${method} ${path} rejects unauthenticated requests`, async () => {
        const result = await request({ method, path });

        assert.equal(result.status, 401);
        assert.equal(result.queries.length, 0);
    });
}

// 7–12. Every plant endpoint requires permission.
for (const [method, path] of plantEndpoints) {
    test(`${method} ${path} rejects admins without permission`, async () => {
        const result = await request({
            method,
            path,
            token: createAdminToken()
        });

        assert.equal(result.status, 403);
        assert.equal(result.queries.length, 2);

        assert.deepEqual(
            result.queries[1].params,
            ["2", "manage_plants"]
        );
    });
}

// 13. Customer token isolation.
test("plant endpoint rejects customer JWT", async () => {
    const result = await request({
        token: createCustomerToken()
    });

    assert.equal(result.status, 401);
    assert.equal(result.queries.length, 0);
});

// 14. Invalid JWT.
test("plant endpoint rejects invalid JWT", async () => {
    const result = await request({
        token: "invalid-token"
    });

    assert.equal(result.status, 401);
    assert.equal(result.queries.length, 0);
});

// 15. Suspended administrator.
test("plant endpoint rejects suspended administrator", async () => {
    const result = await request({
        token: createAdminToken(),
        account: {
            ...activeAdmin,
            status: "suspended"
        }
    });

    assert.equal(result.status, 403);
    assert.equal(result.queries.length, 1);
});

// 16. Deleted administrator.
test("plant endpoint rejects deleted administrator", async () => {
    const result = await request({
        token: createAdminToken(),
        account: null
    });

    assert.equal(result.status, 401);
    assert.equal(result.queries.length, 1);
});

// 17. Revoked session.
test("plant endpoint rejects revoked admin session", async () => {
    const result = await request({
        token: createAdminToken(),
        account: {
            ...activeAdmin,
            token_version: 1
        }
    });

    assert.equal(result.status, 401);
    assert.equal(result.queries.length, 1);
});

// 18. Authentication database failure.
test("plant endpoint returns 503 on authentication database failure", async () => {
    const result = await request({
        token: createAdminToken(),
        authFailure: true
    });

    assert.equal(result.status, 503);
    assert.equal(result.queries.length, 1);
});

// 19. Permission database failure.
test("plant endpoint returns 503 on permission database failure", async () => {
    const result = await request({
        token: createAdminToken(),
        permissionFailure: true
    });

    assert.equal(result.status, 503);
    assert.equal(result.queries.length, 2);
});

// 20. Correct permission reaches input validation.
test("admin with plant permission reaches route validation", async () => {
    const result = await request({
        method: "POST",
        token: createAdminToken(),
        permissions: ["manage_plants"],
        body: {}
    });

    assert.equal(result.status, 400);
    assert.equal(result.queries.length, 2);
});

// 21. Unrelated permission cannot grant plant access.
test("inventory permission alone cannot create plants", async () => {
    const result = await request({
        method: "POST",
        token: createAdminToken(),
        permissions: ["manage_inventory"],
        body: {}
    });

    assert.equal(result.status, 403);
    assert.equal(result.queries.length, 2);
});

// 22. Owner bypasses permission lookup.
test("active owner reaches plant route validation", async () => {
    const result = await request({
        method: "POST",
        token: createAdminToken(owner),
        account: owner,
        body: {}
    });

    assert.equal(result.status, 400);
    assert.equal(result.queries.length, 1);
});

// 23. Invitation requires authentication.
test("invitation endpoint rejects unauthenticated requests", async () => {
    const result = await request({
        method: "POST",
        path: "/api/admin/management/invitations",
        body: {}
    });

    assert.equal(result.status, 401);
    assert.equal(result.queries.length, 0);
});

// 24. Invitation requires owner role.
test("invitation endpoint rejects regular admins", async () => {
    const result = await request({
        method: "POST",
        path: "/api/admin/management/invitations",
        token: createAdminToken(),
        body: {}
    });

    assert.equal(result.status, 403);
    assert.equal(result.queries.length, 1);
});

// 25. Owner reaches invitation input validation.
test("owner reaches invitation route validation", async () => {
    const result = await request({
        method: "POST",
        path: "/api/admin/management/invitations",
        token: createAdminToken(owner),
        account: owner,
        body: {}
    });

    assert.equal(result.status, 400);
    assert.equal(result.queries.length, 1);
});

// ========================================
// CUSTOMER ADMINISTRATION SECURITY
// ========================================

const customerEndpoints = [
    "/api/admin/customers",
    "/api/admin/customers/1",
    "/api/admin/customers/1/orders"
];

// 26–28. Authentication enforcement.
for (const path of customerEndpoints) {
    test(`${path} rejects unauthenticated requests`, async () => {
        const result = await request({ path });

        assert.equal(result.status, 401);
        assert.equal(result.queries.length, 0);
    });
}

// 29–31. Permission enforcement.
for (const path of customerEndpoints) {
    test(`${path} rejects admins without customer permission`, async () => {
        const result = await request({
            path,
            token: createAdminToken()
        });

        assert.equal(result.status, 403);
        assert.equal(result.queries.length, 2);

        assert.deepEqual(
            result.queries[1].params,
            ["2", "manage_customers"]
        );
    });
}

// 32–34. Customer JWT isolation.
for (const path of customerEndpoints) {
    test(`${path} rejects customer JWT`, async () => {
        const result = await request({
            path,
            token: createCustomerToken()
        });

        assert.equal(result.status, 401);
        assert.equal(result.queries.length, 0);
    });
}

// 35. Unrelated permission.
test("plant permission cannot grant customer access", async () => {
    const result = await request({
        path: "/api/admin/customers",
        token: createAdminToken(),
        permissions: ["manage_plants"]
    });

    assert.equal(result.status, 403);
    assert.equal(result.queries.length, 2);
});

// 36. Order permission isolation.
test("order permission alone cannot grant customer history access", async () => {
    const result = await request({
        path: "/api/admin/customers/1/orders",
        token: createAdminToken(),
        permissions: ["manage_orders"]
    });

    assert.equal(result.status, 403);
    assert.equal(result.queries.length, 2);
});

// 37. Suspended administrator.
test("customer endpoint rejects suspended administrator", async () => {
    const result = await request({
        path: "/api/admin/customers",
        token: createAdminToken(),
        account: {
            ...activeAdmin,
            status: "suspended"
        }
    });

    assert.equal(result.status, 403);
    assert.equal(result.queries.length, 1);
});

// 38. Revoked session.
test("customer endpoint rejects revoked admin session", async () => {
    const result = await request({
        path: "/api/admin/customers",
        token: createAdminToken(),
        account: {
            ...activeAdmin,
            token_version: 1
        }
    });

    assert.equal(result.status, 401);
    assert.equal(result.queries.length, 1);
});

// 39. Authorized administrator.
test("authorized customer admin reaches ID validation", async () => {
    const result = await request({
        path: "/api/admin/customers/invalid",
        token: createAdminToken(),
        permissions: ["manage_customers"]
    });

    assert.equal(result.status, 400);
    assert.equal(result.queries.length, 2);
    assert.equal(
        result.data.message,
        "Invalid customer ID."
    );
});

// 40. Authorized order history access.
test("authorized customer admin reaches order history validation", async () => {
    const result = await request({
        path: "/api/admin/customers/invalid/orders",
        token: createAdminToken(),
        permissions: ["manage_customers"]
    });

    assert.equal(result.status, 400);
    assert.equal(result.queries.length, 2);
    assert.equal(
        result.data.message,
        "Invalid customer ID."
    );
});

// 41. Owner access.
test("owner reaches customer validation without permission lookup", async () => {
    const result = await request({
        path: "/api/admin/customers/invalid",
        token: createAdminToken(owner),
        account: owner
    });

    assert.equal(result.status, 400);
    assert.equal(result.queries.length, 1);
});

// 42. Authentication database failure.
test("customer endpoint fails securely on authentication database failure", async () => {
    const result = await request({
        path: "/api/admin/customers",
        token: createAdminToken(),
        authFailure: true
    });

    assert.equal(result.status, 503);
    assert.equal(result.queries.length, 1);
});

// 43. Permission database failure.
test("customer endpoint fails securely on permission database failure", async () => {
    const result = await request({
        path: "/api/admin/customers",
        token: createAdminToken(),
        permissionFailure: true
    });

    assert.equal(result.status, 503);
    assert.equal(result.queries.length, 2);
});

// ========================================
// CUSTOMER INPUT VALIDATION SECURITY
// ========================================

const invalidCustomerIds = [
    "0",
    "-1",
    "1.5",
    "2147483648",
    "9007199254740991",
    "1e2",
    "0x10",
    "12abc"
];

for (const id of invalidCustomerIds) {
    test(`customer details rejects invalid ID: ${id}`, async () => {
        const result = await request({
            path: `/api/admin/customers/${id}`,
            token: createAdminToken(),
            permissions: ["manage_customers"]
        });

        assert.equal(result.status, 400);
        assert.equal(result.queries.length, 2);
        assert.equal(result.data.success, false);
        assert.equal(
            result.data.message,
            "Invalid customer ID."
        );
    });

    test(`customer orders rejects invalid ID: ${id}`, async () => {
        const result = await request({
            path: `/api/admin/customers/${id}/orders`,
            token: createAdminToken(),
            permissions: ["manage_customers"]
        });

        assert.equal(result.status, 400);
        assert.equal(result.queries.length, 2);
        assert.equal(
            result.data.message,
            "Invalid customer ID."
        );
    });
}

const invalidCustomerPagination = [
    "page=0",
    "page=-1",
    "page=2abc",
    "page=1.5",
    "limit=0",
    "limit=101",
    "limit=500",
    "page=1000000&limit=100",
    "page=1&page=2",
    "limit=10&limit=20"
];

for (const query of invalidCustomerPagination) {
    test(`customer list rejects pagination: ${query}`, async () => {
        const result = await request({
            path: `/api/admin/customers?${query}`,
            token: createAdminToken(),
            permissions: ["manage_customers"]
        });

        assert.equal(result.status, 400);
        assert.equal(result.queries.length, 2);
        assert.equal(
            result.data.message,
            "Invalid pagination parameters."
        );
    });

    test(`customer orders rejects pagination: ${query}`, async () => {
        const result = await request({
            path: `/api/admin/customers/1/orders?${query}`,
            token: createAdminToken(),
            permissions: ["manage_customers"]
        });

        assert.equal(result.status, 400);
        assert.equal(result.queries.length, 2);
        assert.equal(
            result.data.message,
            "Invalid pagination parameters."
        );
    });
}

test("customer list rejects excessive search length", async () => {
    const search = "a".repeat(101);

    const result = await request({
        path: `/api/admin/customers?search=${search}`,
        token: createAdminToken(),
        permissions: ["manage_customers"]
    });

    assert.equal(result.status, 400);
    assert.equal(result.queries.length, 2);
    assert.equal(
        result.data.message,
        "Invalid search parameter."
    );
});

test("customer list rejects duplicate search parameters", async () => {
    const result = await request({
        path: "/api/admin/customers?search=plant&search=tree",
        token: createAdminToken(),
        permissions: ["manage_customers"]
    });

    assert.equal(result.status, 400);
    assert.equal(result.queries.length, 2);
    assert.equal(
        result.data.message,
        "Invalid search parameter."
    );
});

test("customer list rejects null characters in search", async () => {
    const result = await request({
        path: "/api/admin/customers?search=plant%00",
        token: createAdminToken(),
        permissions: ["manage_customers"]
    });

    assert.equal(result.status, 400);
    assert.equal(result.queries.length, 2);
    assert.equal(
        result.data.message,
        "Invalid search parameter."
    );
});

test("owner cannot bypass customer input validation", async () => {
    const result = await request({
        path: "/api/admin/customers/2147483648",
        token: createAdminToken(owner),
        account: owner
    });

    assert.equal(result.status, 400);
    assert.equal(result.queries.length, 1);
});

test("invalid input does not bypass customer authentication", async () => {
    const result = await request({
        path: "/api/admin/customers?page=invalid"
    });

    assert.equal(result.status, 401);
    assert.equal(result.queries.length, 0);
});

test("invalid input does not bypass customer permissions", async () => {
    const result = await request({
        path: "/api/admin/customers?page=invalid",
        token: createAdminToken()
    });

    assert.equal(result.status, 403);
    assert.equal(result.queries.length, 2);
});

// ========================================
// ADMIN PLANT INPUT VALIDATION TESTS
// ========================================

const plantValidationPayload = {
    name: "Test Monstera",
    description: "Indoor test plant",
    price: 499.99,
    image_url: "/plant.jpg",
    category_id: null
};

async function assertInvalidPlantRequest(
    method,
    path,
    body,
    expectedMessage
) {
    const result = await request({
        method,
        path,
        body,
        token: createAdminToken(),
        permissions: ["manage_plants"]
    });

    assert.equal(result.status, 400);
    assert.equal(result.data.success, false);
    assert.equal(result.data.message, expectedMessage);

    // Only authentication and permission queries
    // should execute.
    assert.equal(result.queries.length, 2);
}

// ========================================
// 1. PLANT ID VALIDATION
// ========================================

const invalidPlantIds = [
    "0",
    "-1",
    "1.5",
    "2147483648",
    "9007199254740991",
    "1e2",
    "0x10",
    "12abc"
];

for (const id of invalidPlantIds) {
    test(`plant details rejects invalid ID: ${id}`, async () => {
        await assertInvalidPlantRequest(
            "GET",
            `/api/admin/plants/${id}`,
            undefined,
            "Invalid plant ID."
        );
    });

    test(`plant update rejects invalid ID: ${id}`, async () => {
        await assertInvalidPlantRequest(
            "PUT",
            `/api/admin/plants/${id}`,
            plantValidationPayload,
            "Invalid plant ID."
        );
    });

    test(`plant archive rejects invalid ID: ${id}`, async () => {
        await assertInvalidPlantRequest(
            "PATCH",
            `/api/admin/plants/${id}/archive`,
            undefined,
            "Invalid plant ID."
        );
    });

    test(`plant restore rejects invalid ID: ${id}`, async () => {
        await assertInvalidPlantRequest(
            "PATCH",
            `/api/admin/plants/${id}/restore`,
            undefined,
            "Invalid plant ID."
        );
    });
}

// ========================================
// 2. PAGINATION VALIDATION
// ========================================

const invalidPlantPagination = [
    "page=0",
    "page=-1",
    "page=2abc",
    "page=1.5",
    "limit=0",
    "limit=101",
    "limit=500",
    "page=1000000&limit=100",
    "page=1&page=2",
    "limit=10&limit=20"
];

for (const query of invalidPlantPagination) {
    test(`plant list rejects pagination: ${query}`, async () => {
        await assertInvalidPlantRequest(
            "GET",
            `/api/admin/plants?${query}`,
            undefined,
            "Invalid pagination parameters."
        );
    });
}

// ========================================
// 3. SEARCH VALIDATION
// ========================================

const invalidPlantSearches = [
    `search=${"a".repeat(101)}`,
    "search=plant&search=tree",
    "search=plant%00"
];

for (const [index, query] of invalidPlantSearches.entries()) {
    test(`plant list rejects invalid search ${index + 1}`, async () => {
        await assertInvalidPlantRequest(
            "GET",
            `/api/admin/plants?${query}`,
            undefined,
            "Invalid search parameter."
        );
    });
}

// ========================================
// 4. STATUS FILTER VALIDATION
// ========================================

const invalidPlantStatuses = [
    "status=deleted",
    "status=ACTIVE",
    "status=",
    "status=active&status=archived"
];

for (const query of invalidPlantStatuses) {
    test(`plant list rejects status: ${query}`, async () => {
        await assertInvalidPlantRequest(
            "GET",
            `/api/admin/plants?${query}`,
            undefined,
            "Invalid plant status filter."
        );
    });
}

// ========================================
// 5. REQUEST BODY VALIDATION
// ========================================

const plantNameError =
    "Plant name is required and must not exceed 150 characters.";

const plantPriceError =
    "Plant price must be greater than zero, within the allowed limit and have at most two decimal places.";

const invalidPlantBodies = [
    {
        label: "array request body",
        body: [],
        message: "Invalid plant request body."
    },
    {
        label: "empty object",
        body: {},
        message: plantNameError
    },
    {
        label: "empty name",
        body: {
            ...plantValidationPayload,
            name: ""
        },
        message: plantNameError
    },
    {
        label: "whitespace name",
        body: {
            ...plantValidationPayload,
            name: "   "
        },
        message: plantNameError
    },
    {
        label: "numeric name",
        body: {
            ...plantValidationPayload,
            name: 123
        },
        message: plantNameError
    },
    {
        label: "excessive name length",
        body: {
            ...plantValidationPayload,
            name: "a".repeat(151)
        },
        message: plantNameError
    },
    {
        label: "null character in name",
        body: {
            ...plantValidationPayload,
            name: "Plant\u0000"
        },
        message: plantNameError
    },
    {
        label: "object description",
        body: {
            ...plantValidationPayload,
            description: {}
        },
        message: "Invalid plant description."
    },
    {
        label: "excessive description length",
        body: {
            ...plantValidationPayload,
            description: "a".repeat(5001)
        },
        message: "Plant description must not exceed 5000 characters."
    },
    {
        label: "null character in description",
        body: {
            ...plantValidationPayload,
            description: "Plant\u0000"
        },
        message: "Invalid plant description."
    },
    {
        label: "stock modification",
        body: {
            ...plantValidationPayload,
            stock: 1000
        },
        message: "Unsupported plant field."
    },
    {
        label: "archive status modification",
        body: {
            ...plantValidationPayload,
            is_active: false
        },
        message: "Unsupported plant field."
    },
    {
        label: "unsupported ID field",
        body: {
            ...plantValidationPayload,
            id: 99
        },
        message: "Unsupported plant field."
    },
    {
        label: "unsupported arbitrary field",
        body: {
            ...plantValidationPayload,
            unknown_field: "invalid"
        },
        message: "Unsupported plant field."
    }
];

// ========================================
// 6. PRICE VALIDATION
// ========================================

const invalidPlantPrices = [
    0,
    -499,
    true,
    [499],
    {},
    null,
    "",
    "499abc",
    "0x10",
    "1e3",
    499.999,
    10000000.01
];

for (const [index, price] of invalidPlantPrices.entries()) {
    invalidPlantBodies.push({
        label: `invalid price ${index + 1}`,
        body: {
            ...plantValidationPayload,
            price
        },
        message: plantPriceError
    });
}

// ========================================
// 7. IMAGE URL VALIDATION
// ========================================

const invalidPlantImages = [
    "javascript:alert(1)",
    "data:image/png;base64,abc",
    "ftp://example.com/plant.jpg",
    "//example.com/plant.jpg",
    "/../private.jpg",
    "/images/../plant.jpg",
    "/images\\plant.jpg",
    "/%2e%2e/private.jpg",
    "https://user:password@example.com/plant.jpg",
    "https://example.com/\u0000plant.jpg",
    `https://example.com/${"a".repeat(256)}`,
    123,
    {},
    "relative/plant.jpg"
];

for (const [index, image_url] of invalidPlantImages.entries()) {
    invalidPlantBodies.push({
        label: `invalid image ${index + 1}`,
        body: {
            ...plantValidationPayload,
            image_url
        },
        message: "Invalid plant image URL."
    });
}

// ========================================
// 8. CATEGORY ID VALIDATION
// ========================================

const invalidPlantCategories = [
    0,
    -1,
    1.5,
    2147483648,
    true,
    [1],
    {},
    "1abc",
    "1e2",
    "0x10"
];

for (const [index, category_id] of invalidPlantCategories.entries()) {
    invalidPlantBodies.push({
        label: `invalid category ${index + 1}`,
        body: {
            ...plantValidationPayload,
            category_id
        },
        message: "Invalid category ID."
    });
}

// Test every invalid payload against both
// creation and update endpoints.

for (const item of invalidPlantBodies) {
    test(`plant creation rejects ${item.label}`, async () => {
        await assertInvalidPlantRequest(
            "POST",
            "/api/admin/plants",
            item.body,
            item.message
        );
    });

    test(`plant update rejects ${item.label}`, async () => {
        await assertInvalidPlantRequest(
            "PUT",
            "/api/admin/plants/1",
            item.body,
            item.message
        );
    });
}

// ========================================
// 9. AUTHENTICATION AND RBAC ENFORCEMENT
// ========================================

test("owner cannot bypass plant ID validation", async () => {
    const result = await request({
        path: "/api/admin/plants/2147483648",
        token: createAdminToken(owner),
        account: owner
    });

    assert.equal(result.status, 400);
    assert.equal(result.queries.length, 1);
});

test("owner cannot bypass plant body validation", async () => {
    const result = await request({
        method: "POST",
        path: "/api/admin/plants",
        token: createAdminToken(owner),
        account: owner,
        body: {
            ...plantValidationPayload,
            stock: 999
        }
    });

    assert.equal(result.status, 400);
    assert.equal(result.queries.length, 1);
});

test("invalid plant input does not bypass authentication", async () => {
    const result = await request({
        path: "/api/admin/plants?page=invalid"
    });

    assert.equal(result.status, 401);
    assert.equal(result.queries.length, 0);
});

test("invalid plant input does not bypass permissions", async () => {
    const result = await request({
        path: "/api/admin/plants?page=invalid",
        token: createAdminToken()
    });

    assert.equal(result.status, 403);
    assert.equal(result.queries.length, 2);
});

test("inventory permission does not grant plant management", async () => {
    const result = await request({
        method: "POST",
        path: "/api/admin/plants",
        token: createAdminToken(),
        permissions: ["manage_inventory"],
        body: plantValidationPayload
    });

    assert.equal(result.status, 403);
    assert.equal(result.queries.length, 2);
});
