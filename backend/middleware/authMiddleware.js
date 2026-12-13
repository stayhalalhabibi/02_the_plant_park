
const jwt = require("jsonwebtoken");

const authMiddleware = (req, res, next) => {
    const authHeader = req.headers.authorization;

    if (typeof authHeader !== "string") {
        return res.status(401).json({
            message: "Authentication token required"
        });
    }

    const match = /^Bearer ([^\s]+)$/i.exec(authHeader);

    if (!match) {
        return res.status(401).json({
            message: "Authentication token required"
        });
    }

    let decoded;

    try {
        decoded = jwt.verify(
            match[1],
            process.env.JWT_SECRET,
            {
                algorithms: ["HS256"]
            }
        );
    } catch (error) {
        return res.status(401).json({
            message: "Invalid or expired token"
        });
    }

    if (
        !decoded ||
        typeof decoded !== "object" ||
        !Number.isSafeInteger(decoded.exp)
    ) {
        return res.status(401).json({
            message: "Invalid authentication token"
        });
    }

    if (decoded.type !== "customer") {
        return res.status(403).json({
            message: "Customer access only"
        });
    }

    if (
        !Number.isSafeInteger(decoded.id) ||
        decoded.id < 1 ||
        decoded.id > 2147483647 ||
        typeof decoded.email !== "string" ||
        decoded.email.trim().length === 0
    ) {
        return res.status(401).json({
            message: "Invalid customer identity"
        });
    }

    req.user = {
        id: decoded.id,
        email: decoded.email,
        type: decoded.type
    };

    return next();
};

module.exports = authMiddleware;
