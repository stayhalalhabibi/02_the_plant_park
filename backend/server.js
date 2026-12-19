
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
// ==================================================
// 2. PAYMENT RUNTIME CONFIGURATION
// ==================================================

const {
    loadPaymentRuntimeConfig
} = require("./config/paymentRuntime");

const paymentRuntime =
    loadPaymentRuntimeConfig(process.env);


// ==================================================
// 3. DATABASE
// ==================================================

const pool = require("./config/db");
// ==================================================
// CENTRAL BACKGROUND WORKER COORDINATOR
// ==================================================

const {
    createWorkerCoordinator
} = require("./workers/workerCoordinator");


// --------------------------------------------------
// A. CONDITIONAL PROVIDER DEPENDENCY
// --------------------------------------------------

const workerProviderRequired =

    paymentRuntime.webhookWorker.enabled ||

    paymentRuntime.recoveryWorker.enabled;


const workerProviderClient =

    workerProviderRequired

        ? require("./config/razorpay")

        : undefined;


// --------------------------------------------------
// B. CONDITIONAL PAYMENT SERVICE DEPENDENCY
// --------------------------------------------------

const workerPaymentService =

    paymentRuntime.reconciliationWorker.enabled

        ? require("./services/paymentService")
            .getPaymentService()

        : undefined;


// --------------------------------------------------
// C. CREATE CENTRAL WORKER COORDINATOR
// --------------------------------------------------

const workerCoordinator = createWorkerCoordinator({

    config: paymentRuntime,

    pool,

    providerClient: workerProviderClient,

    paymentService: workerPaymentService,

    logger: console

});
// 3. API routes
// ==================================================
// API ROUTE DEPENDENCIES
// ==================================================

const plantRoutes =
    require("./routes/plantRoutes");

const categoryRoutes =
    require("./routes/categoryRoutes");

const adminPlantRoutes =
    require("./routes/adminPlantRoutes");

const authRoutes =
    require("./routes/authRoutes");

const adminAuthRoutes =
    require("./routes/adminAuthRoutes");

const adminManagementRoutes =
    require("./routes/adminManagementRoutes");

const favoriteRoutes =
    require("./routes/favoriteRoutes");

const adminCustomerRoutes =
    require("./routes/adminCustomerRoutes");


// ==================================================
// CHECKOUT ROUTE SELECTION
// ==================================================

const {
    createCheckoutRouteSelection
} = require("./routes/checkoutRouteSelector");

const checkoutRoutes =
    createCheckoutRouteSelection({
        config: paymentRuntime
    });


// ==================================================
// PAYMENT ROUTE SELECTION
// ==================================================

const paymentRoutes =
    paymentRuntime.paymentV2Enabled
        ? require("./routes/paymentRoutesV2")
        : require("./routes/paymentRoutes");


// ==================================================
// CUSTOMER PAYMENT RECOVERY ROUTES
// ==================================================

const paymentReconciliationRoutes =
    paymentRuntime.paymentV2Enabled
        ? require("./routes/paymentReconciliationRoutes")
        : null;


// ==================================================
// ADMIN PAYMENT ROUTES
// ==================================================

const adminPaymentRoutes =
    paymentRuntime.adminPaymentApiEnabled
        ? require("./routes/adminPaymentRoutes")
        : null;
const paymentWebhookRoutes =
    paymentRuntime.webhookEnabled
        ? require("./routes/paymentWebhookRoutes")
        : null;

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

// ==================================================
// 6A. RAZORPAY WEBHOOK INGRESS
// ==================================================

// Mount before the global JSON parser.
//
// The webhook router implements its own raw body
// parser to preserve Razorpay signature integrity.

if (paymentWebhookRoutes) {

    app.use(
        "/api/payments/webhook",
        paymentWebhookRoutes
    );

}


// ==================================================
// 6B. GLOBAL JSON REQUEST BODY CONFIGURATION
// ==================================================

app.use(express.json({ limit: "100kb" }));
// ==================================================
// 7. API ENDPOINTS
// ==================================================

// --------------------------------------------------
// A. PUBLIC CATALOG ROUTES
// --------------------------------------------------

app.use("/api/plants", plantRoutes);

app.use("/api/categories", categoryRoutes);


// --------------------------------------------------
// B. AUTHENTICATION ROUTES
// --------------------------------------------------

app.use("/api/auth", authRoutes);

app.use("/api/admin/auth", adminAuthRoutes);


// --------------------------------------------------
// C. ADMINISTRATION ROUTES
// --------------------------------------------------

app.use(
    "/api/admin/management",
    adminManagementRoutes
);

app.use(
    "/api/admin/customers",
    adminCustomerRoutes
);

app.use(
    "/api/admin/plants",
    adminPlantRoutes
);


// --------------------------------------------------
// D. CUSTOMER CHECKOUT ROUTES
// --------------------------------------------------

app.use(
    "/api/cart",
    checkoutRoutes.cartRouter
);

app.use(
    "/api/favorites",
    favoriteRoutes
);

app.use(
    "/api/orders",
    checkoutRoutes.orderRouter
);


// --------------------------------------------------
// E. CUSTOMER PAYMENT RECOVERY ROUTES
// --------------------------------------------------

if (paymentReconciliationRoutes) {

    app.use(
        "/api/payments/reconciliation",
        paymentReconciliationRoutes
    );

}


// --------------------------------------------------
// F. PAYMENT ROUTES
// --------------------------------------------------

app.use(
    "/api/payments",
    paymentRoutes
);


// --------------------------------------------------
// G. ADMIN PAYMENT ROUTES
// --------------------------------------------------

if (adminPaymentRoutes) {

    app.use(
        "/api/admin/payments",
        adminPaymentRoutes
    );

}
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

// ==================================================
// 12. APPLICATION LIFECYCLE STATE
// ==================================================

const SHUTDOWN_TIMEOUT_MS = 30000;

let shuttingDown = false;

let shutdownPromise = null;

let exitCode = 0;


// ==================================================
// 13. CONTROLLED HTTP SERVER STARTUP
// ==================================================

const server = app.listen(
    PORT,
    "0.0.0.0"
);


// ==================================================
// 14. START BACKGROUND WORKERS
// ==================================================

server.once("listening", async () => {

    if (shuttingDown) {
        return;
    }

    console.log(
        `The Plant Park Backend running on port ${PORT}`
    );

    try {

        const started =
            await workerCoordinator.start();

        if (shuttingDown) {
            return;
        }

        if (started !== true) {

            throw new Error(
                "WORKER_COORDINATOR_STARTUP_FAILED"
            );

        }

        const status =
            workerCoordinator.getStatus();

        console.log(
            `Worker coordinator ready. ` +
            `Enabled: ${status.enabledWorkers}. ` +
            `Active: ${status.activeWorkers}.`
        );

    } catch {

        console.error(
            "Background worker startup failed."
        );

        void shutdown(
            "WORKER_STARTUP_FAILURE",
            1
        );

    }

});


// ==================================================
// 15. HTTP SERVER ERROR HANDLING
// ==================================================

server.on("error", () => {

    console.error(
        "HTTP server encountered an error."
    );

    void shutdown(
        "HTTP_SERVER_FAILURE",
        1
    );

});


// ==================================================
// 16. STOP ACCEPTING HTTP REQUESTS
// ==================================================

function closeHttpServer() {

    return new Promise((resolve, reject) => {

        server.close(error => {

            if (
                error &&
                error.code !== "ERR_SERVER_NOT_RUNNING"
            ) {

                reject(error);

                return;

            }

            resolve();

        });

        // Close idle keep-alive connections.
        // Active requests are allowed to finish.

        server.closeIdleConnections?.();

    });

}


// ==================================================
// 17. CENTRALIZED GRACEFUL SHUTDOWN
// ==================================================

function shutdown(
    signal,
    requestedExitCode = 0
) {

    // Preserve failure status even when another
    // shutdown request is already being processed.

    exitCode = Math.max(
        exitCode,
        requestedExitCode
    );


    if (shutdownPromise !== null) {

        return shutdownPromise;

    }


    shuttingDown = true;


    console.log(
        `${signal} received. Shutting down...`
    );


    // ----------------------------------------------
    // A. HARD SHUTDOWN DEADLINE
    // ----------------------------------------------

    const timeout = setTimeout(() => {

        console.error(
            "Graceful shutdown timed out."
        );

        process.exit(1);

    }, SHUTDOWN_TIMEOUT_MS);


    // ----------------------------------------------
    // B. DRAIN HTTP AND BACKGROUND WORKERS
    // ----------------------------------------------

    shutdownPromise = Promise.resolve()

        .then(async () => {

            const results =
                await Promise.allSettled([

                    Promise.resolve()
                        .then(closeHttpServer),

                    Promise.resolve()
                        .then(() =>
                            workerCoordinator.stop()
                        )

                ]);


            const httpResult = results[0];

            const workerResult = results[1];


            if (httpResult.status === "rejected") {

                console.error(
                    "HTTP server shutdown failed."
                );

                exitCode = 1;

            } else {

                console.log(
                    "HTTP requests drained."
                );

            }


            if (workerResult.status === "rejected") {

                console.error(
                    "Background worker shutdown failed."
                );

                exitCode = 1;

            } else {

                console.log(
                    "Background workers stopped."
                );

            }


            // --------------------------------------
            // C. VERIFY SAFE DATABASE SHUTDOWN
            // --------------------------------------

            if (
                httpResult.status === "rejected" ||
                workerResult.status === "rejected"
            ) {

                // Do not close the pool underneath
                // operations whose draining failed.

                throw new Error(
                    "APPLICATION_DRAIN_FAILED"
                );

            }


            // --------------------------------------
            // D. CLOSE POSTGRESQL CONNECTION POOL
            // --------------------------------------

            await pool.end();

            console.log(
                "Database connection pool closed."
            );

        })

        .catch(() => {

            exitCode = 1;

            console.error(
                "Application shutdown failed."
            );

        })

        .finally(() => {

            clearTimeout(timeout);

            if (exitCode === 0) {

                console.log(
                    "Graceful shutdown completed."
                );

            } else {

                console.error(
                    "Application exiting with failure."
                );

            }

            process.exit(exitCode);

        });


    return shutdownPromise;

}


// ==================================================
// 18. OPERATING SYSTEM SIGNAL HANDLERS
// ==================================================

process.on("SIGTERM", () => {

    void shutdown("SIGTERM");

});


process.on("SIGINT", () => {

    void shutdown("SIGINT");

});


// ==================================================
// END OF APPLICATION ENTRY POINT
// ==================================================