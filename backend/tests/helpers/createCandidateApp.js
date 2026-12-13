"use strict";

const express = require("express");
const cors = require("cors");
const helmet = require("helmet");

const ROUTE_PATHS = Object.freeze({
    cart: "/api/cart",
    orders: "/api/orders",
    payments: "/api/payments"
});

function createCandidateApp({
    routers = {},
    allowedOrigins = ["http://localhost:5173"]
} = {}) {

    if (process.env.NODE_ENV !== "test") {
        throw new Error(
            "Candidate application requires NODE_ENV=test."
        );
    }

    if (
        !routers ||
        typeof routers !== "object" ||
        Array.isArray(routers)
    ) {
        throw new TypeError("Invalid router configuration.");
    }

    for (const [name, router] of Object.entries(routers)) {
        if (
            !Object.hasOwn(ROUTE_PATHS, name) ||
            typeof router !== "function"
        ) {
            throw new TypeError("Invalid candidate router.");
        }
    }

    if (
        !Array.isArray(allowedOrigins) ||
        allowedOrigins.length === 0
    ) {
        throw new TypeError("Invalid allowed origins.");
    }

    for (const origin of allowedOrigins) {
        if (typeof origin !== "string") {
            throw new TypeError("Invalid origin.");
        }

        const parsed = new URL(origin);

        if (
            !["http:", "https:"].includes(parsed.protocol) ||
            parsed.origin !== origin
        ) {
            throw new TypeError("Invalid origin.");
        }
    }

    const app = express();

    app.disable("x-powered-by");
    app.set("trust proxy", false);

    app.use(helmet());

    app.use(cors({
        origin: [...allowedOrigins],
        exposedHeaders: [
            "X-Page",
            "X-Limit",
            "X-Has-More"
        ]
    }));

    app.use((req, res, next) => {
        res.set("Cache-Control", "no-store");
        next();
    });

    app.use(express.json({
        limit: "100kb",
        strict: true
    }));

    app.get("/api/health", (req, res) => {
        res.json({
            status: "ok",
            environment: "test",
            database: "not-connected"
        });
    });

    for (const [name, router] of Object.entries(routers)) {
        app.use(ROUTE_PATHS[name], router);
    }

    app.use((req, res) => {
        res.status(404).json({
            code: "ENDPOINT_NOT_FOUND",
            message: "API endpoint not found."
        });
    });

    app.use((error, req, res, next) => {

        if (res.headersSent) {
            return next(error);
        }

        if (error.type === "entity.too.large") {
            return res.status(413).json({
                code: "BODY_TOO_LARGE",
                message: "Request body is too large."
            });
        }

        if (error.type === "entity.parse.failed") {
            return res.status(400).json({
                code: "INVALID_JSON",
                message: "Invalid JSON request body."
            });
        }

        if (
            error.type === "encoding.unsupported" ||
            error.type === "charset.unsupported"
        ) {
            return res.status(415).json({
                code: "UNSUPPORTED_ENCODING",
                message: "Unsupported request encoding."
            });
        }

        return res.status(500).json({
            code: "INTERNAL_ERROR",
            message: "Internal server error."
        });
    });

    return app;
}

module.exports = {
    createCandidateApp
};