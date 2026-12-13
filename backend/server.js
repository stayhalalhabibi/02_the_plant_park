
const express = require("express");
const cors = require("cors");
const helmet = require("helmet");

require("dotenv").config();

const isProduction = process.env.NODE_ENV === "production";

// 1. Environment validation
const requiredEnvVars = [
    "JWT_SECRET",
    "ADMIN_JWT_SECRET",
    "RAZORPAY_KEY_ID",
    "RAZORPAY_KEY_SECRET"
];

if (isProduction) {
    requiredEnvVars.push(
        "DATABASE_URL",
        "FRONTEND_URL",
        "RESEND_API_KEY",
        "DB_SSL_MODE"
    );
}

const missingEnvVars = requiredEnvVars.filter(
    (name) => !process.env[name]?.trim()
);

const hasDatabaseUrl = Boolean(
    process.env.DATABASE_URL?.trim()
);

const hasSeparateDatabaseConfig = [
    "DB_HOST",
    "DB_PORT",
    "DB_NAME",
    "DB_USER",
    "DB_PASSWORD"
].every((name) => Boolean(process.env[name]?.trim()));

if (!hasDatabaseUrl && !hasSeparateDatabaseConfig) {
    missingEnvVars.push("Database configuration");
}

if (missingEnvVars.length > 0) {
    console.error(
        `Missing required environment variables: ${missingEnvVars.join(", ")}`
    );
    process.exit(1);
}

if (
    Buffer.byteLength(process.env.ADMIN_JWT_SECRET || "", "utf8") < 32 ||
    process.env.ADMIN_JWT_SECRET === process.env.JWT_SECRET
) {
    console.error("Invalid admin JWT secret configuration.");
    process.exit(1);
}

// 2. Database
const pool = require("./config/db");

// 3. API routes
const plantRoutes = require("./routes/plantRoutes");
const categoryRoutes = require("./routes/categoryRoutes");
const adminPlantRoutes = require("./routes/adminPlantRoutes");
const authRoutes = require("./routes/authRoutes");
const adminAuthRoutes = require("./routes/adminAuthRoutes");
const adminManagementRoutes = require("./routes/adminManagementRoutes");
const cartRoutes = require("./routes/cartRoutes");
const favoriteRoutes = require("./routes/favoriteRoutes");
const orderRoutes = require("./routes/orderRoutes");
const paymentRoutes = require("./routes/paymentRoutes");
const adminCustomerRoutes = require("./routes/adminCustomerRoutes");

// 4. Express configuration
const app = express();
const PORT = Number(process.env.PORT || 5000);

if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
    throw new Error("Invalid server port.");
}

app.disable("x-powered-by");
app.use(helmet());

// Enable only after verifying the deployment proxy.
const trustProxyHops = process.env.TRUST_PROXY_HOPS || "0";

if (!/^[01]$/.test(trustProxyHops)) {
    throw new Error("Invalid TRUST_PROXY_HOPS configuration.");
}

app.set("trust proxy", Number(trustProxyHops));

// 5. CORS configuration
const allowedOrigins = (
    process.env.FRONTEND_URL ||
    "http://localhost:5173,http://localhost:5174"
)
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);

if (allowedOrigins.length === 0) {
    throw new Error("At least one frontend origin is required.");
}

for (const origin of allowedOrigins) {
    const parsed = new URL(origin);

    if (
        !["http:", "https:"].includes(parsed.protocol) ||
        parsed.origin !== origin
    ) {
        throw new Error("Invalid frontend origin configuration.");
    }

    if (
        isProduction &&
        (
            parsed.protocol !== "https:" ||
            ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname)
        )
    ) {
        throw new Error("Production frontend origins must use public HTTPS URLs.");
    }
}

app.use(
    cors({
        origin: allowedOrigins
    })
);

// 6. Request body configuration
app.use(express.json({ limit: "100kb" }));

// 7. API endpoints
app.use("/api/plants", plantRoutes);
app.use("/api/categories", categoryRoutes);
app.use("/api/auth", authRoutes);
app.use("/api/admin/auth", adminAuthRoutes);
app.use("/api/admin/management", adminManagementRoutes);
app.use("/api/admin/customers", adminCustomerRoutes);
app.use("/api/admin/plants", adminPlantRoutes);
app.use("/api/cart", cartRoutes);
app.use("/api/favorites", favoriteRoutes);
app.use("/api/orders", orderRoutes);
app.use("/api/payments", paymentRoutes);

// 8. Root endpoint
app.get("/", (req, res) => {
    res.json({
        message: "The Plant Park Backend is running!"
    });
});

// 9. Database health check
app.get("/api/health", async (req, res) => {
    res.set("Cache-Control", "no-store");

    try {
        await pool.query("SELECT 1");

        res.json({
            status: "ok",
            database: "connected",
            message: "The Plant Park Backend is healthy!"
        });
    } catch (error) {
        console.error(
            "Database health check failed:",
            error.code || error.name
        );

        res.status(503).json({
            status: "error",
            database: "disconnected",
            message: "Database connection failed"
        });
    }
});

// 10. Unknown routes
app.use((req, res) => {
    res.status(404).json({
        message: "API endpoint not found."
    });
});

// 11. Global error handler
app.use((error, req, res, next) => {
    if (res.headersSent) {
        return next(error);
    }

    if (error.type === "entity.too.large") {
        return res.status(413).json({
            message: "Request body is too large."
        });
    }

    if (error.type === "entity.parse.failed") {
        return res.status(400).json({
            message: "Invalid JSON request body."
        });
    }

    console.error(
        "Unhandled server error:",
        error.code || error.name
    );

    return res.status(500).json({
        message: "Internal server error."
    });
});

// 12. Start server
const server = app.listen(PORT, "0.0.0.0", () => {
    console.log(
        `The Plant Park Backend running on port ${PORT}`
    );
});

// 13. Graceful shutdown
let shuttingDown = false;

function shutdown(signal) {
    if (shuttingDown) return;

    shuttingDown = true;

    console.log(`${signal} received. Shutting down...`);

    const timeout = setTimeout(() => {
        console.error("Graceful shutdown timed out.");
        process.exit(1);
    }, 10000);

    timeout.unref();

    server.close(async (error) => {
        try {
            await pool.end();
            clearTimeout(timeout);
            process.exit(error ? 1 : 0);
        } catch {
            process.exit(1);
        }
    });
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
