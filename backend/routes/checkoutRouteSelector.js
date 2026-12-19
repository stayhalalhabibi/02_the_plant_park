
"use strict";

// ======================================================
// THE PLANT PARK
// CHECKOUT ROUTE SELECTOR
// ======================================================

// Selects a consistent cart and order route generation.
//
// This module does not:
// - Mount routes
// - Start the server
// - Execute database queries
// - Activate workers
// - Modify runtime configuration


// ======================================================
// 1. CHECKOUT ROUTE MODES
// ======================================================

const CHECKOUT_ROUTE_MODES = Object.freeze({

    LEGACY: "legacy",

    V2: "v2"

});


// ======================================================
// 2. VALIDATE RUNTIME CONFIGURATION
// ======================================================

function validateCheckoutRuntimeConfig(config) {

    if (
        !config ||
        typeof config !== "object" ||
        Array.isArray(config)
    ) {

        throw new TypeError(
            "Checkout runtime configuration is required."
        );

    }

    if (
        typeof config.paymentV2Enabled !== "boolean"
    ) {

        throw new TypeError(
            "paymentV2Enabled must be a boolean."
        );

    }

    return config.paymentV2Enabled;

}


// ======================================================
// 3. RESOLVE CHECKOUT ROUTE MODE
// ======================================================

function resolveCheckoutRouteMode(config) {

    const enabled =
        validateCheckoutRuntimeConfig(config);

    return enabled

        ? CHECKOUT_ROUTE_MODES.V2

        : CHECKOUT_ROUTE_MODES.LEGACY;

}


// ======================================================
// 4. DEFAULT ROUTE LOADERS
// ======================================================

// Lazy loading prevents unselected route modules
// from being loaded by this selector.

const DEFAULT_ROUTE_LOADERS = Object.freeze({

    legacy: Object.freeze({

        cart: () => require("./cartRoutes"),

        orders: () => require("./orderRoutes")

    }),

    v2: Object.freeze({

        cart: () => require("./cartRoutesV2"),

        orders: () => require("./orderRoutesV2")

    })

});


// ======================================================
// 5. VALIDATE ROUTE LOADERS
// ======================================================

function validateRouteLoaders(loaders, mode) {

    if (
        !loaders ||
        typeof loaders !== "object"
    ) {

        throw new TypeError(
            "Checkout route loaders are required."
        );

    }

    const selected = loaders[mode];

    if (
        !selected ||
        typeof selected.cart !== "function" ||
        typeof selected.orders !== "function"
    ) {

        throw new TypeError(
            "Invalid checkout route loader configuration."
        );

    }

    return selected;

}


// ======================================================
// 6. VALIDATE EXPRESS ROUTER
// ======================================================

function validateRouter(router, name) {

    if (
        typeof router !== "function" ||
        typeof router.use !== "function" ||
        typeof router.handle !== "function"
    ) {

        throw new TypeError(
            `Invalid ${name} router.`
        );

    }

    return router;

}


// ======================================================
// 7. CREATE CHECKOUT ROUTE SELECTION
// ======================================================

function createCheckoutRouteSelection({

    config,

    loaders = DEFAULT_ROUTE_LOADERS

} = {}) {

    const mode =
        resolveCheckoutRouteMode(config);

    const selected =
        validateRouteLoaders(loaders, mode);

    // Load only the selected route generation.

    const cartRouter = validateRouter(

        selected.cart(),

        "cart"

    );

    const orderRouter = validateRouter(

        selected.orders(),

        "order"

    );

    if (cartRouter === orderRouter) {

        throw new Error(
            "Cart and order routers must be distinct."
        );

    }

    // Return a consistent route selection.
    // Actual mounting remains the server's responsibility.

    return Object.freeze({

        mode,

        paymentV2Enabled:
            mode === CHECKOUT_ROUTE_MODES.V2,

        cartRouter,

        orderRouter

    });

}


// ======================================================
// 8. EXPORT PUBLIC CONTRACT
// ======================================================

module.exports = Object.freeze({

    CHECKOUT_ROUTE_MODES,

    validateCheckoutRuntimeConfig,

    resolveCheckoutRouteMode,

    createCheckoutRouteSelection

});
