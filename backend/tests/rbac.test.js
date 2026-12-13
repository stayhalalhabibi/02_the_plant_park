
const test = require("node:test");
const assert = require("node:assert/strict");

// Mock PostgreSQL before importing middleware.
const dbPath = require.resolve("../config/db");

const mockPool = {
    query: async () => {
        throw new Error("Unexpected database query");
    }
};

require.cache[dbPath] = {
    id: dbPath,
    filename: dbPath,
    loaded: true,
    exports: mockPool
};

const ownerMiddleware =
    require("../middleware/adminOwnerMiddleware");

const requireAdminPermission =
    require("../middleware/adminPermissionMiddleware");

const {
    ADMIN_PERMISSIONS,
    isValidAdminPermission
} = require("../utils/adminPermissions");

const owner = {
    id: "1",
    role: "owner",
    status: "active"
};

const admin = {
    id: "2",
    role: "admin",
    status: "active"
};

async function executeMiddleware(
    middleware,
    account,
    rows = [],
    databaseError = null
) {
    const req = {
        admin: account
    };

    const result = {
        status: 200,
        body: null,
        nextCalled: false,
        queryCount: 0,
        queries: []
    };

    mockPool.query = async (sql, params) => {
        result.queryCount++;
        result.queries.push({ sql, params });

        if (databaseError) {
            throw databaseError;
        }

        return { rows };
    };

    const res = {
        status(code) {
            result.status = code;
            return this;
        },

        json(body) {
            result.body = body;
            return this;
        }
    };

    await middleware(req, res, () => {
        result.nextCalled = true;
    });

    return result;
}

function verifyDenied(result, status, queries = 0) {
    assert.equal(result.status, status);
    assert.equal(result.nextCalled, false);
    assert.equal(result.queryCount, queries);
}

function verifyAllowed(result, queries = 0) {
    assert.equal(result.status, 200);
    assert.equal(result.nextCalled, true);
    assert.equal(result.queryCount, queries);
}

const plantPermission = requireAdminPermission(
    ADMIN_PERMISSIONS.MANAGE_PLANTS
);

// ========================================
// OWNER AUTHORIZATION TESTS
// ========================================

// 1. Missing administrator.
test("owner middleware rejects unauthenticated requests", async () => {
    verifyDenied(
        await executeMiddleware(ownerMiddleware, undefined),
        401
    );
});

// 2. Regular administrator.
test("owner middleware rejects regular admins", async () => {
    verifyDenied(
        await executeMiddleware(ownerMiddleware, admin),
        403
    );
});

// 3. Suspended owner.
test("owner middleware rejects suspended owners", async () => {
    verifyDenied(
        await executeMiddleware(ownerMiddleware, {
            ...owner,
            status: "suspended"
        }),
        403
    );
});

// 4. Active owner.
test("owner middleware accepts active owners", async () => {
    verifyAllowed(
        await executeMiddleware(ownerMiddleware, owner)
    );
});

// 5. Unsupported role.
test("owner middleware rejects unsupported roles", async () => {
    verifyDenied(
        await executeMiddleware(ownerMiddleware, {
            ...admin,
            role: "superadmin"
        }),
        403
    );
});

// ========================================
// PERMISSION CONFIGURATION TESTS
// ========================================

// 6. Seven recognized permissions.
test("contains exactly seven unique permission keys", () => {
    const keys = Object.values(ADMIN_PERMISSIONS);

    assert.equal(keys.length, 7);
    assert.equal(new Set(keys).size, 7);
});

// 7. Recognized permission validation.
test("accepts all recognized permission keys", () => {
    for (const key of Object.values(ADMIN_PERMISSIONS)) {
        assert.equal(isValidAdminPermission(key), true);
    }
});

// 8. Invalid permission validation.
test("rejects invalid permission keys", () => {
    const invalidKeys = [
        undefined,
        null,
        "",
        123,
        "unknown_permission",
        "MANAGE_PLANTS",
        "manage_plants "
    ];

    for (const key of invalidKeys) {
        assert.equal(isValidAdminPermission(key), false);
    }
});

// 9. Invalid route configuration.
test("rejects invalid permission middleware configuration", () => {
    assert.throws(
        () => requireAdminPermission("unknown_permission"),
        /Invalid admin permission configuration/
    );
});

// ========================================
// PERMISSION ENFORCEMENT TESTS
// ========================================

// 10. Missing authentication.
test("permission middleware rejects unauthenticated requests", async () => {
    verifyDenied(
        await executeMiddleware(plantPermission, undefined),
        401
    );
});

// 11. Suspended regular administrator.
test("permission middleware rejects suspended admins", async () => {
    verifyDenied(
        await executeMiddleware(plantPermission, {
            ...admin,
            status: "suspended"
        }),
        403
    );
});

// 12. Suspended owner.
test("permission middleware rejects suspended owners", async () => {
    verifyDenied(
        await executeMiddleware(plantPermission, {
            ...owner,
            status: "suspended"
        }),
        403
    );
});

// 13. Unsupported role.
test("permission middleware rejects unsupported roles", async () => {
    verifyDenied(
        await executeMiddleware(plantPermission, {
            ...admin,
            role: "superadmin"
        }),
        403
    );
});

// 14. Active owner.
test("active owner has all recognized permissions", async () => {
    for (const key of Object.values(ADMIN_PERMISSIONS)) {
        const middleware = requireAdminPermission(key);

        verifyAllowed(
            await executeMiddleware(middleware, owner)
        );
    }
});

// 15. Assigned permission.
test("allows admin with assigned permission", async () => {
    verifyAllowed(
        await executeMiddleware(
            plantPermission,
            admin,
            [{ allowed: 1 }]
        ),
        1
    );
});

// 16. Missing permission.
test("rejects admin without assigned permission", async () => {
    verifyDenied(
        await executeMiddleware(
            plantPermission,
            admin,
            []
        ),
        403,
        1
    );
});

// 17. Parameterized SQL.
test("uses parameterized permission queries", async () => {
    const result = await executeMiddleware(
        plantPermission,
        admin,
        [{ allowed: 1 }]
    );

    verifyAllowed(result, 1);

    const query = result.queries[0];

    assert.match(query.sql, /apa\.admin_id\s*=\s*\$1/);
    assert.match(query.sql, /ap\.permission_key\s*=\s*\$2/);

    assert.deepEqual(query.params, [
        admin.id,
        "manage_plants"
    ]);
});

// 18. Permission separation.
test("queries inventory permission independently", async () => {
    const inventoryPermission = requireAdminPermission(
        ADMIN_PERMISSIONS.MANAGE_INVENTORY
    );

    const result = await executeMiddleware(
        inventoryPermission,
        admin,
        []
    );

    verifyDenied(result, 403, 1);

    assert.deepEqual(result.queries[0].params, [
        admin.id,
        "manage_inventory"
    ]);
});

// 19. Database failure.
test("fails securely when permission database is unavailable", async () => {
    const error = new Error("Simulated database failure");
    error.code = "ECONNREFUSED";

    verifyDenied(
        await executeMiddleware(
            plantPermission,
            admin,
            [],
            error
        ),
        503,
        1
    );
});

// 20. Permission revocation.
test("checks permission again on subsequent requests", async () => {
    const before = await executeMiddleware(
        plantPermission,
        admin,
        [{ allowed: 1 }]
    );

    verifyAllowed(before, 1);

    const after = await executeMiddleware(
        plantPermission,
        admin,
        []
    );

    verifyDenied(after, 403, 1);
});
