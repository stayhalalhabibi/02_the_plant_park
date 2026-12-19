
"use strict";

// ======================================================
// THE PLANT PARK
// PERSISTENT CHECKOUT SESSION
// ======================================================

const STORAGE_PREFIX = "tpp:checkout:v2:";

const SESSION_VERSION = 1;

const UUID_PATTERN =
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;


// ======================================================
// 1. CHECKOUT SESSION STATES
// ======================================================

export const CHECKOUT_STATES = Object.freeze({

    PREPARED: "prepared",

    CHECKOUT_PENDING: "checkout_pending",

    ORDER_CREATED: "order_created",

    PAYMENT_PENDING: "payment_pending",

    VERIFICATION_PENDING: "verification_pending",

    RECOVERY_REQUIRED: "recovery_required",

    REVIEW_REQUIRED: "review_required",

    FULFILLED: "fulfilled"

});

const VALID_STATES =
    Object.values(CHECKOUT_STATES);


// ======================================================
// 2. VALIDATE CUSTOMER ID
// ======================================================

function validateCustomerId(value) {

    if (
        !Number.isSafeInteger(value) ||
        value < 1 ||
        value > 2147483647
    ) {

        throw new Error(
            "Invalid checkout customer identity."
        );

    }

    return value;

}


// ======================================================
// 3. VALIDATE ORDER ID
// ======================================================

function validateOrderId(value) {

    if (
        !Number.isSafeInteger(value) ||
        value < 1 ||
        value > 2147483647
    ) {

        throw new Error(
            "Invalid checkout order identity."
        );

    }

    return value;

}


// ======================================================
// 4. STORAGE KEY
// ======================================================

function getStorageKey(customerId) {

    return (
        STORAGE_PREFIX +
        validateCustomerId(customerId)
    );

}


// ======================================================
// 5. REQUIRE BROWSER STORAGE
// ======================================================

function getStorage() {

    if (typeof window === "undefined") {

        throw new Error(
            "Checkout storage is unavailable."
        );

    }

    return window.localStorage;

}


// ======================================================
// 6. GENERATE SECURE IDEMPOTENCY KEY
// ======================================================

function generateCheckoutKey() {

    if (
        typeof globalThis.crypto?.randomUUID !==
            "function"
    ) {

        throw new Error(
            "Secure checkout key generation is unavailable."
        );

    }

    return globalThis.crypto.randomUUID();

}


// ======================================================
// 7. VALIDATE STORED SESSION
// ======================================================

function validateSession(session, customerId) {

    if (
        !session ||
        typeof session !== "object" ||
        Array.isArray(session) ||

        session.version !== SESSION_VERSION ||

        session.customerId !== customerId ||

        typeof session.idempotencyKey !== "string" ||

        !UUID_PATTERN.test(
            session.idempotencyKey
        ) ||

        !VALID_STATES.includes(session.state) ||

        !Number.isSafeInteger(session.createdAt) ||

        !Number.isSafeInteger(session.updatedAt) ||

        session.createdAt < 1 ||

        session.updatedAt < session.createdAt
    ) {

        throw new Error(
            "Existing checkout session requires inspection."
        );

    }

    if (session.orderId !== null) {

        validateOrderId(session.orderId);

    }

    if (
        [

            CHECKOUT_STATES.ORDER_CREATED,

            CHECKOUT_STATES.PAYMENT_PENDING,

            CHECKOUT_STATES.VERIFICATION_PENDING,

            CHECKOUT_STATES.FULFILLED

        ].includes(session.state) &&

        session.orderId === null
    ) {

        throw new Error(
            "Checkout session is missing its order identity."
        );

    }

    return Object.freeze({

        version: SESSION_VERSION,

        customerId: session.customerId,

        idempotencyKey: session.idempotencyKey,

        orderId: session.orderId,

        state: session.state,

        createdAt: session.createdAt,

        updatedAt: session.updatedAt

    });

}


// ======================================================
// 8. READ EXISTING SESSION
// ======================================================

export function readCheckoutSession(customerId) {

    customerId = validateCustomerId(customerId);

    const raw = getStorage().getItem(

        getStorageKey(customerId)

    );

    if (raw === null) {

        return null;

    }

    let session;

    try {

        session = JSON.parse(raw);

    } catch {

        // Never silently discard an unresolved session.

        throw new Error(
            "Stored checkout session is invalid. Recovery is required."
        );

    }

    return validateSession(session, customerId);

}


// ======================================================
// 9. PERSIST SESSION
// ======================================================

function persistSession(session) {

    const validated = validateSession(

        session,

        session.customerId

    );

    const storage = getStorage();

    const key = getStorageKey(

        validated.customerId

    );

    const serialized = JSON.stringify(validated);

    storage.setItem(key, serialized);

    if (storage.getItem(key) !== serialized) {

        throw new Error(
            "Checkout session could not be persisted."
        );

    }

    return validated;

}


// ======================================================
// 10. CREATE OR REUSE CHECKOUT SESSION
// ======================================================

export function getOrCreateCheckoutSession(
    customerId
) {

    customerId = validateCustomerId(customerId);

    const existing = readCheckoutSession(

        customerId

    );

    // Never automatically replace an existing key.

    if (existing !== null) {

        return existing;

    }

    const now = Date.now();

    return persistSession({

        version: SESSION_VERSION,

        customerId,

        idempotencyKey: generateCheckoutKey(),

        orderId: null,

        state: CHECKOUT_STATES.PREPARED,

        createdAt: now,

        updatedAt: now

    });

}


// ======================================================
// 11. ALLOWED STATE TRANSITIONS
// ======================================================

const TRANSITIONS = Object.freeze({

    prepared: [

        "checkout_pending"

    ],

    checkout_pending: [

        "order_created",

        "recovery_required",

        "review_required"

    ],

    order_created: [

        "payment_pending",

        "recovery_required",

        "review_required",

        "fulfilled"

    ],

    payment_pending: [

        "verification_pending",

        "recovery_required",

        "review_required",

        "fulfilled"

    ],

    verification_pending: [

        "recovery_required",

        "review_required",

        "fulfilled"

    ],

    recovery_required: [

        "checkout_pending",

        "order_created",

        "review_required",

        "fulfilled"

    ],

    review_required: [

        "fulfilled"

    ],

    fulfilled: []

});


// ======================================================
// 12. UPDATE CHECKOUT SESSION
// ======================================================

export function updateCheckoutSession(

    customerId,

    expectedKey,

    nextState,

    orderId = undefined

) {

    const current = readCheckoutSession(

        customerId

    );

    if (
        current === null ||
        current.idempotencyKey !== expectedKey
    ) {

        throw new Error(
            "Checkout session identity has changed."
        );

    }

    if (
        nextState !== current.state &&

        !TRANSITIONS[current.state]
            .includes(nextState)
    ) {

        throw new Error(
            "Invalid checkout state transition."
        );

    }

    const nextOrderId = orderId === undefined

        ? current.orderId

        : validateOrderId(orderId);

    // Never replace an existing order identity.

    if (
        current.orderId !== null &&

        nextOrderId !== current.orderId
    ) {

        throw new Error(
            "Existing checkout order cannot be replaced."
        );

    }

    return persistSession({

        ...current,

        orderId: nextOrderId,

        state: nextState,

        updatedAt: Math.max(

            Date.now(),

            current.updatedAt

        )

    });

}


// ======================================================
// 13. ATTACH EXISTING ORDER
// ======================================================

export function attachCheckoutOrder(

    customerId,

    expectedKey,

    orderId

) {

    return updateCheckoutSession(

        customerId,

        expectedKey,

        CHECKOUT_STATES.ORDER_CREATED,

        orderId

    );

}


// ======================================================
// 14. RECORD CONFIRMED FULFILLMENT
// ======================================================

// Call only after authoritative backend confirmation.
// Browser storage is not financial proof.

export function markCheckoutFulfilled(

    customerId,

    expectedKey,

    orderId

) {

    const current = readCheckoutSession(customerId);

    if (
        !current ||
        current.orderId !== orderId
    ) {

        throw new Error(
            "Checkout fulfillment identity mismatch."
        );

    }

    return updateCheckoutSession(

        customerId,

        expectedKey,

        CHECKOUT_STATES.FULFILLED,

        orderId

    );

}


// ======================================================
// 15. CLEAR COMPLETED CHECKOUT
// ======================================================

// Unresolved checkout sessions cannot be cleared
// using this function.

export function clearCompletedCheckoutSession(

    customerId,

    expectedKey

) {

    const current = readCheckoutSession(

        customerId

    );

    if (current === null) {

        return false;

    }

    if (
        current.idempotencyKey !== expectedKey ||

        current.state !==
            CHECKOUT_STATES.FULFILLED
    ) {

        throw new Error(
            "Unresolved checkout session cannot be cleared."
        );

    }

    getStorage().removeItem(

        getStorageKey(customerId)

    );

    return true;

}


// ======================================================
// END OF CHECKOUT SESSION
// ======================================================
