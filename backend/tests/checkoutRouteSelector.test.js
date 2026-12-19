"use strict";

// ==================================================
// THE PLANT PARK
// CHECKOUT ROUTE SELECTOR REGRESSION
// ==================================================

const test = require("node:test");

const assert = require("node:assert/strict");

const express = require("express");

const {
    loadPaymentRuntimeConfig
} = require("../config/paymentRuntime");

const {
    CHECKOUT_ROUTE_MODES,
    validateCheckoutRuntimeConfig,
    resolveCheckoutRouteMode,
    createCheckoutRouteSelection
} = require("../routes/checkoutRouteSelector");


// ==================================================
// 1. RUNTIME CONFIGURATION TESTS
// ==================================================

test("RS01: Legacy checkout is the default mode", () => {

    const config = loadPaymentRuntimeConfig({});

    assert.equal(
        resolveCheckoutRouteMode(config),
        CHECKOUT_ROUTE_MODES.LEGACY
    );

});


test("RS02: Explicit false selects legacy checkout", () => {

    const config = loadPaymentRuntimeConfig({

        PAYMENT_V2_ENABLED: "false"

    });

    assert.equal(
        resolveCheckoutRouteMode(config),
        CHECKOUT_ROUTE_MODES.LEGACY
    );

});


test("RS03: Explicit true selects Checkout V2", () => {

    const config = loadPaymentRuntimeConfig({

        PAYMENT_V2_ENABLED: "true"

    });

    assert.equal(
        resolveCheckoutRouteMode(config),
        CHECKOUT_ROUTE_MODES.V2
    );

});


// ==================================================
// 2. INVALID CONFIGURATION PROTECTION
// ==================================================

test("RS04: Missing runtime configuration is rejected", () => {

    assert.throws(() => {

        validateCheckoutRuntimeConfig();

    });

});


test("RS05: Null runtime configuration is rejected", () => {

    assert.throws(() => {

        validateCheckoutRuntimeConfig(null);

    });

});


test("RS06: Missing Payment V2 flag is rejected", () => {

    assert.throws(() => {

        validateCheckoutRuntimeConfig({});

    });

});


test("RS07: Non-boolean Payment V2 flags are rejected", () => {

    const invalidValues = [

        "true",

        "false",

        1,

        0,

        null,

        undefined,

        [],

        {}

    ];

    for (const value of invalidValues) {

        assert.throws(() => {

            validateCheckoutRuntimeConfig({

                paymentV2Enabled: value

            });

        });

    }

});


test("RS08: Valid boolean configuration is accepted", () => {

    for (const enabled of [true, false]) {

        assert.doesNotThrow(() => {

            validateCheckoutRuntimeConfig({

                paymentV2Enabled: enabled

            });

        });

    }

});


// ==================================================
// 3. MODE CONSTANTS
// ==================================================

test("RS09: Checkout mode constants are correct", () => {

    assert.equal(
        CHECKOUT_ROUTE_MODES.LEGACY,
        "legacy"
    );

    assert.equal(
        CHECKOUT_ROUTE_MODES.V2,
        "v2"
    );

});


test("RS10: Checkout mode constants are immutable", () => {

    assert.equal(
        Object.isFrozen(CHECKOUT_ROUTE_MODES),
        true
    );

    assert.throws(() => {

        CHECKOUT_ROUTE_MODES.LEGACY = "invalid";

    }, TypeError);

});


// ==================================================
// 4. SELECTOR CONFIGURATION SAFETY
// ==================================================

test("RS11: Selector rejects missing configuration", () => {

    assert.throws(() => {

        createCheckoutRouteSelection();

    });

});


test("RS12: Selector rejects invalid configuration", () => {

    assert.throws(() => {

        createCheckoutRouteSelection({

            config: {

                paymentV2Enabled: "true"

            }

        });

    });

});


test("RS13: Invalid configuration is rejected before loading routers", () => {

    let loaderAccessCount = 0;

    const loaders = new Proxy({}, {

        get() {

            loaderAccessCount++;

            throw new Error(
                "Router loader must not be accessed."
            );

        }

    });

    assert.throws(() => {

        createCheckoutRouteSelection({

            config: {

                paymentV2Enabled: null

            },

            loaders

        });

    });

    assert.equal(loaderAccessCount, 0);

});


// ==================================================
// 5. RUNTIME MODE ISOLATION
// ==================================================

test("RS14: Independent configurations remain isolated", () => {

    const legacyConfig =
        loadPaymentRuntimeConfig({});

    const v2Config =
        loadPaymentRuntimeConfig({

            PAYMENT_V2_ENABLED: "true"

        });

    assert.equal(
        resolveCheckoutRouteMode(legacyConfig),
        "legacy"
    );

    assert.equal(
        resolveCheckoutRouteMode(v2Config),
        "v2"
    );

    assert.equal(
        resolveCheckoutRouteMode(legacyConfig),
        "legacy"
    );

});


// ==================================================
// END OF INITIAL ROUTE SELECTOR REGRESSION
// ==================================================
// ==================================================
// 6. MOCK ROUTER FIXTURE
// ==================================================

function createRouteLoaderFixture() {

    const calls = [];

    const routers = {

        legacyCart: express.Router(),

        legacyOrders: express.Router(),

        v2Cart: express.Router(),

        v2Orders: express.Router()

    };

    const loaders = {

        legacy: {

            cart() {

                calls.push("legacy.cart");

                return routers.legacyCart;

            },

            orders() {

                calls.push("legacy.orders");

                return routers.legacyOrders;

            }

        },

        v2: {

            cart() {

                calls.push("v2.cart");

                return routers.v2Cart;

            },

            orders() {

                calls.push("v2.orders");

                return routers.v2Orders;

            }

        }

    };

    return {

        calls,

        routers,

        loaders

    };

}


// ==================================================
// 7. ACTUAL ROUTER SELECTION
// ==================================================

test("RS15: Legacy mode selects the correct router pair", () => {

    const fixture = createRouteLoaderFixture();

    const selection = createCheckoutRouteSelection({

        config: loadPaymentRuntimeConfig({}),

        loaders: fixture.loaders

    });

    assert.equal(selection.mode, "legacy");

    assert.equal(selection.paymentV2Enabled, false);

    assert.strictEqual(
        selection.cartRouter,
        fixture.routers.legacyCart
    );

    assert.strictEqual(
        selection.orderRouter,
        fixture.routers.legacyOrders
    );

});


test("RS16: V2 mode selects the correct router pair", () => {

    const fixture = createRouteLoaderFixture();

    const selection = createCheckoutRouteSelection({

        config: loadPaymentRuntimeConfig({

            PAYMENT_V2_ENABLED: "true"

        }),

        loaders: fixture.loaders

    });

    assert.equal(selection.mode, "v2");

    assert.equal(selection.paymentV2Enabled, true);

    assert.strictEqual(
        selection.cartRouter,
        fixture.routers.v2Cart
    );

    assert.strictEqual(
        selection.orderRouter,
        fixture.routers.v2Orders
    );

});


// ==================================================
// 8. LAZY LOADING PROTECTION
// ==================================================

test("RS17: Legacy mode never invokes V2 loaders", () => {

    const fixture = createRouteLoaderFixture();

    createCheckoutRouteSelection({

        config: loadPaymentRuntimeConfig({}),

        loaders: fixture.loaders

    });

    assert.deepEqual(fixture.calls, [

        "legacy.cart",

        "legacy.orders"

    ]);

});


test("RS18: V2 mode never invokes legacy loaders", () => {

    const fixture = createRouteLoaderFixture();

    createCheckoutRouteSelection({

        config: loadPaymentRuntimeConfig({

            PAYMENT_V2_ENABLED: "true"

        }),

        loaders: fixture.loaders

    });

    assert.deepEqual(fixture.calls, [

        "v2.cart",

        "v2.orders"

    ]);

});


test("RS19: Unselected loader generation is never accessed", () => {

    for (const enabled of [false, true]) {

        const fixture = createRouteLoaderFixture();

        const selectedMode = enabled ? "v2" : "legacy";

        const unselectedMode = enabled ? "legacy" : "v2";

        const loaders = {

            [selectedMode]: fixture.loaders[selectedMode]

        };

        Object.defineProperty(loaders, unselectedMode, {

            get() {

                throw new Error(
                    "Unselected generation was accessed."
                );

            }

        });

        assert.doesNotThrow(() => {

            createCheckoutRouteSelection({

                config: {

                    paymentV2Enabled: enabled

                },

                loaders

            });

        });

    }

});


// ==================================================
// 9. INVALID LOADER PROTECTION
// ==================================================

test("RS20: Null route loaders are rejected", () => {

    assert.throws(() => {

        createCheckoutRouteSelection({

            config: loadPaymentRuntimeConfig({}),

            loaders: null

        });

    }, TypeError);

});


test("RS21: Missing selected generation is rejected", () => {

    assert.throws(() => {

        createCheckoutRouteSelection({

            config: loadPaymentRuntimeConfig({}),

            loaders: {}

        });

    }, TypeError);

});


test("RS22: Missing cart loader is rejected", () => {

    assert.throws(() => {

        createCheckoutRouteSelection({

            config: loadPaymentRuntimeConfig({}),

            loaders: {

                legacy: {

                    orders: () => express.Router()

                }

            }

        });

    }, TypeError);

});


test("RS23: Missing order loader is rejected", () => {

    assert.throws(() => {

        createCheckoutRouteSelection({

            config: loadPaymentRuntimeConfig({}),

            loaders: {

                legacy: {

                    cart: () => express.Router()

                }

            }

        });

    }, TypeError);

});


test("RS24: Non-function loaders are rejected", () => {

    assert.throws(() => {

        createCheckoutRouteSelection({

            config: loadPaymentRuntimeConfig({}),

            loaders: {

                legacy: {

                    cart: express.Router(),

                    orders: "invalid"

                }

            }

        });

    }, TypeError);

});


// ==================================================
// 10. INVALID ROUTER PROTECTION
// ==================================================

test("RS25: Invalid cart router is rejected", () => {

    const fixture = createRouteLoaderFixture();

    fixture.loaders.legacy.cart = () => null;

    assert.throws(() => {

        createCheckoutRouteSelection({

            config: loadPaymentRuntimeConfig({}),

            loaders: fixture.loaders

        });

    }, /Invalid cart router/);

});


test("RS26: Invalid order router is rejected", () => {

    const fixture = createRouteLoaderFixture();

    fixture.loaders.legacy.orders = () => ({});

    assert.throws(() => {

        createCheckoutRouteSelection({

            config: loadPaymentRuntimeConfig({}),

            loaders: fixture.loaders

        });

    }, /Invalid order router/);

});


test("RS27: Plain functions are not accepted as routers", () => {

    const fixture = createRouteLoaderFixture();

    fixture.loaders.legacy.cart = () => function () {};

    assert.throws(() => {

        createCheckoutRouteSelection({

            config: loadPaymentRuntimeConfig({}),

            loaders: fixture.loaders

        });

    }, /Invalid cart router/);

});


test("RS28: Cart and order routers must be distinct", () => {

    const sharedRouter = express.Router();

    assert.throws(() => {

        createCheckoutRouteSelection({

            config: loadPaymentRuntimeConfig({}),

            loaders: {

                legacy: {

                    cart: () => sharedRouter,

                    orders: () => sharedRouter

                }

            }

        });

    }, /must be distinct/);

});


// ==================================================
// 11. LOADER FAILURE PROTECTION
// ==================================================

test("RS29: Cart loader failure prevents order loading", () => {

    const fixture = createRouteLoaderFixture();

    const expectedError = new Error(
        "Mock cart loader failure."
    );

    fixture.loaders.legacy.cart = () => {

        fixture.calls.push("legacy.cart");

        throw expectedError;

    };

    assert.throws(() => {

        createCheckoutRouteSelection({

            config: loadPaymentRuntimeConfig({}),

            loaders: fixture.loaders

        });

    }, error => error === expectedError);

    assert.deepEqual(fixture.calls, [

        "legacy.cart"

    ]);

});


test("RS30: Order loader failure does not trigger fallback", () => {

    const fixture = createRouteLoaderFixture();

    const expectedError = new Error(
        "Mock order loader failure."
    );

    fixture.loaders.v2.orders = () => {

        fixture.calls.push("v2.orders");

        throw expectedError;

    };

    assert.throws(() => {

        createCheckoutRouteSelection({

            config: loadPaymentRuntimeConfig({

                PAYMENT_V2_ENABLED: "true"

            }),

            loaders: fixture.loaders

        });

    }, error => error === expectedError);

    assert.deepEqual(fixture.calls, [

        "v2.cart",

        "v2.orders"

    ]);

});


// ==================================================
// 12. IMMUTABILITY AND ISOLATION
// ==================================================

test("RS31: Route selection result is immutable", () => {

    const fixture = createRouteLoaderFixture();

    const selection = createCheckoutRouteSelection({

        config: loadPaymentRuntimeConfig({}),

        loaders: fixture.loaders

    });

    assert.equal(
        Object.isFrozen(selection),
        true
    );

    assert.throws(() => {

        selection.mode = "v2";

    }, TypeError);

    assert.throws(() => {

        selection.cartRouter = fixture.routers.v2Cart;

    }, TypeError);

});


test("RS32: Legacy and V2 selections remain isolated", () => {

    const fixture = createRouteLoaderFixture();

    const legacy = createCheckoutRouteSelection({

        config: loadPaymentRuntimeConfig({}),

        loaders: fixture.loaders

    });

    const v2 = createCheckoutRouteSelection({

        config: loadPaymentRuntimeConfig({

            PAYMENT_V2_ENABLED: "true"

        }),

        loaders: fixture.loaders

    });

    assert.notStrictEqual(legacy, v2);

    assert.notStrictEqual(
        legacy.cartRouter,
        v2.cartRouter
    );

    assert.notStrictEqual(
        legacy.orderRouter,
        v2.orderRouter
    );

    assert.equal(legacy.mode, "legacy");

    assert.equal(v2.mode, "v2");

});


// ==================================================
// END OF COMPLETE CHECKOUT ROUTE SELECTOR REGRESSION
// ==================================================