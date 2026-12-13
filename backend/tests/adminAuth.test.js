
const test = require("node:test");
const assert = require("node:assert/strict");
const jwt = require("jsonwebtoken");

// Independent dummy secrets for testing.
const ADMIN_SECRET = "admin-unit-test-secret-only";
const CUSTOMER_SECRET = "customer-unit-test-secret-only";

process.env.ADMIN_JWT_SECRET = ADMIN_SECRET;
process.env.JWT_SECRET = CUSTOMER_SECRET;

// Mock the database before loading middleware.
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

const adminAuthMiddleware =
    require("../middleware/adminAuthMiddleware");

const admin = {
    id: "1",
    name: "Test Administrator",
    email: "admin@example.com",
    role: "owner",
    status: "active",
    token_version: 0
};

const payload = {
    type: "admin",
    adminId: "1",
    tokenVersion: 0
};

function createToken(
    data = payload,
    options = {},
    secret = ADMIN_SECRET
) {
    return jwt.sign(data, secret, {
        algorithm: "HS256",
        expiresIn: "5m",
        ...options
    });
}

async function executeMiddleware(
    authorization,
    rows = [admin],
    databaseError = null
) {
    const req = {
        headers: { authorization }
    };

    const result = {
        status: 200,
        body: null,
        nextCalled: false,
        queryCount: 0
    };

    mockPool.query = async (sql, params) => {
        result.queryCount++;

        if (databaseError) {
            throw databaseError;
        }

        assert.match(sql, /FROM admins/i);
        assert.match(sql, /WHERE id = \$1/i);
        assert.ok(Array.isArray(params));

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

    await adminAuthMiddleware(req, res, () => {
        result.nextCalled = true;
    });

    return {
        ...result,
        admin: req.admin
    };
}

function verifyRejected(result, status, queries = 0) {
    assert.equal(result.status, status);
    assert.equal(result.nextCalled, false);
    assert.equal(result.admin, undefined);
    assert.equal(result.queryCount, queries);
}

// 1. Valid administrator.
test("accepts a valid admin JWT", async () => {
    const result = await executeMiddleware(
        `Bearer ${createToken()}`
    );

    assert.equal(result.nextCalled, true);
    assert.equal(result.queryCount, 1);
    assert.deepEqual(result.admin, admin);
});

// 2. Missing authorization.
test("rejects missing admin authorization", async () => {
    verifyRejected(
        await executeMiddleware(undefined),
        401
    );
});

// 3. Malformed authorization.
test("rejects malformed authorization header", async () => {
    verifyRejected(
        await executeMiddleware("Basic invalid"),
        401
    );
});

// 4. Invalid JWT.
test("rejects malformed admin JWT", async () => {
    verifyRejected(
        await executeMiddleware("Bearer invalid"),
        401
    );
});

// 5. Expired token.
test("rejects expired admin JWT", async () => {
    const token = createToken(payload, {
        expiresIn: -10
    });

    verifyRejected(
        await executeMiddleware(`Bearer ${token}`),
        401
    );
});

// 6. Incorrect signing secret.
test("rejects JWT signed with customer secret", async () => {
    const token = createToken(
        payload,
        {},
        CUSTOMER_SECRET
    );

    verifyRejected(
        await executeMiddleware(`Bearer ${token}`),
        401
    );
});

// 7. Incorrect token type.
test("rejects customer token type", async () => {
    const token = createToken({
        ...payload,
        type: "customer"
    });

    verifyRejected(
        await executeMiddleware(`Bearer ${token}`),
        403
    );
});

// 8. Missing token type.
test("rejects JWT without admin token type", async () => {
    const token = createToken({
        adminId: "1",
        tokenVersion: 0
    });

    verifyRejected(
        await executeMiddleware(`Bearer ${token}`),
        403
    );
});

// 9. Missing expiration.
test("rejects admin JWT without expiration", async () => {
    const token = jwt.sign(
        payload,
        ADMIN_SECRET,
        { algorithm: "HS256" }
    );

    verifyRejected(
        await executeMiddleware(`Bearer ${token}`),
        401
    );
});

// 10. Unsupported algorithm.
test("rejects unsupported admin JWT algorithm", async () => {
    const token = createToken(payload, {
        algorithm: "HS384"
    });

    verifyRejected(
        await executeMiddleware(`Bearer ${token}`),
        401
    );
});

// 11. Invalid administrator IDs.
test("rejects invalid admin IDs", async () => {
    const invalidIds = [
        "0",
        "-1",
        "01",
        "1.5",
        "abc",
        "9223372036854775808",
        1,
        null
    ];

    for (const adminId of invalidIds) {
        const token = createToken({
            ...payload,
            adminId
        });

        verifyRejected(
            await executeMiddleware(`Bearer ${token}`),
            401
        );
    }
});

// 12. Invalid session versions.
test("rejects invalid admin token versions", async () => {
    const invalidVersions = [
        -1,
        1.5,
        "0",
        null,
        2147483648
    ];

    for (const tokenVersion of invalidVersions) {
        const token = createToken({
            ...payload,
            tokenVersion
        });

        verifyRejected(
            await executeMiddleware(`Bearer ${token}`),
            401
        );
    }
});

// 13. Deleted administrator.
test("rejects deleted admin account", async () => {
    verifyRejected(
        await executeMiddleware(
            `Bearer ${createToken()}`,
            []
        ),
        401,
        1
    );
});

// 14. Suspended administrator.
test("rejects suspended admin account", async () => {
    verifyRejected(
        await executeMiddleware(
            `Bearer ${createToken()}`,
            [{ ...admin, status: "suspended" }]
        ),
        403,
        1
    );
});

// 15. Revoked session.
test("rejects outdated admin token version", async () => {
    verifyRejected(
        await executeMiddleware(
            `Bearer ${createToken()}`,
            [{ ...admin, token_version: 1 }]
        ),
        401,
        1
    );
});

// 16. Database failure.
test("returns 503 when database is unavailable", async () => {
    const error = new Error("Simulated database failure");
    error.code = "ECONNREFUSED";

    verifyRejected(
        await executeMiddleware(
            `Bearer ${createToken()}`,
            [],
            error
        ),
        503,
        1
    );
});

// 17. Missing admin secret.
test("fails securely when admin secret is missing", async () => {
    const token = createToken();

    delete process.env.ADMIN_JWT_SECRET;

    try {
        verifyRejected(
            await executeMiddleware(`Bearer ${token}`),
            500
        );
    } finally {
        process.env.ADMIN_JWT_SECRET = ADMIN_SECRET;
    }
});
