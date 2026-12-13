
const test = require("node:test");
const assert = require("node:assert/strict");
const jwt = require("jsonwebtoken");

process.env.JWT_SECRET = "local-auth-unit-test-secret-only";

const authMiddleware = require("../middleware/authMiddleware");

const secret = process.env.JWT_SECRET;

const customer = {
    type: "customer",
    id: 7,
    email: "customer@example.com"
};

function createToken(payload = customer, options = {}) {
    return jwt.sign(payload, secret, {
        algorithm: "HS256",
        expiresIn: "5m",
        ...options
    });
}

function executeMiddleware(authorization) {
    const req = {
        headers: { authorization }
    };

    const result = {
        status: 200,
        body: null,
        nextCalled: false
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

    authMiddleware(req, res, () => {
        result.nextCalled = true;
    });

    return {
        ...result,
        user: req.user
    };
}

function verifyRejected(result, status) {
    assert.equal(result.status, status);
    assert.equal(result.nextCalled, false);
    assert.equal(result.user, undefined);
}

test("accepts a valid customer JWT", () => {
    const result = executeMiddleware(
        `Bearer ${createToken()}`
    );

    assert.equal(result.nextCalled, true);
    assert.deepEqual(result.user, customer);
});

test("rejects missing authorization header", () => {
    verifyRejected(executeMiddleware(undefined), 401);
});

test("rejects malformed authorization header", () => {
    verifyRejected(executeMiddleware("Basic invalid"), 401);
});

test("rejects malformed JWT", () => {
    verifyRejected(executeMiddleware("Bearer invalid"), 401);
});

test("rejects expired customer JWT", () => {
    const token = createToken(customer, {
        expiresIn: -10
    });

    verifyRejected(executeMiddleware(`Bearer ${token}`), 401);
});

test("rejects JWT signed with another secret", () => {
    const token = jwt.sign(
        customer,
        "incorrect-test-secret",
        { expiresIn: "5m" }
    );

    verifyRejected(executeMiddleware(`Bearer ${token}`), 401);
});

test("rejects an admin JWT on customer routes", () => {
    const token = createToken({
        type: "admin",
        adminId: "1",
        tokenVersion: 0
    });

    verifyRejected(executeMiddleware(`Bearer ${token}`), 403);
});

test("rejects legacy JWT without customer type", () => {
    const token = createToken({
        id: 7,
        email: customer.email
    });

    verifyRejected(executeMiddleware(`Bearer ${token}`), 403);
});

test("rejects invalid customer IDs", () => {
    for (const id of [0, -1, 1.5, "7", 2147483648, null]) {
        const token = createToken({
            ...customer,
            id
        });

        verifyRejected(
            executeMiddleware(`Bearer ${token}`),
            401
        );
    }
});

test("rejects JWT without customer ID", () => {
    const token = createToken({
        type: "customer",
        email: customer.email
    });

    verifyRejected(executeMiddleware(`Bearer ${token}`), 401);
});

test("rejects JWT without email", () => {
    const token = createToken({
        type: "customer",
        id: 7
    });

    verifyRejected(executeMiddleware(`Bearer ${token}`), 401);
});

test("rejects JWT without expiration", () => {
    const token = jwt.sign(customer, secret, {
        algorithm: "HS256"
    });

    verifyRejected(executeMiddleware(`Bearer ${token}`), 401);
});

test("rejects unsupported JWT algorithm", () => {
    const token = createToken(customer, {
        algorithm: "HS384"
    });

    verifyRejected(executeMiddleware(`Bearer ${token}`), 401);
});
