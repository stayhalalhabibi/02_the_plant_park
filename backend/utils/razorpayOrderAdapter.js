"use strict";

const {
    PaymentError,
    PAYMENT_CURRENCY,
    normalizeStoredAmountPaise,
    isValidReceipt,
    validateProviderOrder
} = require("./paymentValidation");

const {
    validateAttemptId
} = require("./paymentAttempts");

const {
    isPlainObject
} = require("./inputValidation");


// ==================================================
// 1. ADAPTER CONFIGURATION
// ==================================================

const DEFAULT_TIMEOUT_MS = 15000;
const MIN_TIMEOUT_MS = 100;
const MAX_TIMEOUT_MS = 60000;


// ==================================================
// 2. SAFE ADAPTER ERROR
// ==================================================

class ProviderCreationError extends PaymentError {

    constructor() {

        super(
            "PROVIDER_CREATION_UNCERTAIN",
            "Payment creation requires reconciliation.",
            503
        );

        this.name = "ProviderCreationError";

        this.outcomeUncertain = true;
    }
}


// ==================================================
// 3. VALIDATE TIMEOUT
// ==================================================

function validateTimeout(value) {

    if (
        !Number.isSafeInteger(value) ||
        value < MIN_TIMEOUT_MS ||
        value > MAX_TIMEOUT_MS
    ) {

        throw new PaymentError(
            "INVALID_PROVIDER_TIMEOUT",
            "Invalid payment adapter configuration.",
            500
        );
    }

    return value;
}


// ==================================================
// 4. VALIDATE INJECTED PROVIDER CLIENT
// ==================================================

function validateProviderClient(client) {

    if (
        !client ||
        !client.orders ||
        typeof client.orders.create !== "function"
    ) {

        throw new PaymentError(
            "INVALID_PROVIDER_CLIENT",
            "Payment provider is unavailable.",
            500
        );
    }

    return client;
}


// ==================================================
// 5. BUILD TRUSTED PROVIDER REQUEST
// ==================================================

function buildProviderOrderRequest(attempt) {

    if (!isPlainObject(attempt)) {

        throw new PaymentError(
            "INVALID_PAYMENT_ATTEMPT",
            "Invalid stored payment attempt.",
            500
        );
    }

    validateAttemptId(attempt.id);

    if (
        attempt.state !== "creating" ||
        attempt.razorpay_order_id !== null
    ) {

        throw new PaymentError(
            "ATTEMPT_NOT_CREATABLE",
            "Payment attempt cannot create another order.",
            409
        );
    }

    if (
        attempt.currency !== PAYMENT_CURRENCY ||
        !isValidReceipt(attempt.receipt)
    ) {

        throw new PaymentError(
            "INVALID_ATTEMPT_CONFIGURATION",
            "Invalid stored payment configuration.",
            500
        );
    }

    const amount = normalizeStoredAmountPaise(
        attempt.amount_paise
    );

    return Object.freeze({

        amount,

        currency: PAYMENT_CURRENCY,

        receipt: attempt.receipt,

        partial_payment: false
    });
}


// ==================================================
// 6. BOUNDED RESPONSE WAIT
// ==================================================

// This limits how long our application waits.
//
// It does NOT guarantee that the underlying HTTP
// request was cancelled.
//
// A timeout must therefore be treated as uncertain.

async function waitForProvider(
    operation,
    timeoutMs
) {

    validateTimeout(timeoutMs);

    if (typeof operation !== "function") {

        throw new PaymentError(
            "INVALID_PROVIDER_OPERATION",
            "Invalid payment operation.",
            500
        );
    }

    let timer;

    try {

        const timeout = new Promise(
            (_, reject) => {

                timer = setTimeout(
                    () => reject(
                        new ProviderCreationError()
                    ),
                    timeoutMs
                );
            }
        );

        const request = Promise.resolve()
            .then(operation);

        return await Promise.race([
            request,
            timeout
        ]);

    } finally {

        clearTimeout(timer);
    }
}


// ==================================================
// 7. CREATE RAZORPAY ORDER ADAPTER
// ==================================================

function createRazorpayOrderAdapter(
    providerClient,
    options = {}
) {

    validateProviderClient(providerClient);

    if (
        !isPlainObject(options) ||
        Reflect.ownKeys(options).some(
            key => key !== "timeoutMs"
        )
    ) {

        throw new PaymentError(
            "INVALID_ADAPTER_OPTIONS",
            "Invalid payment adapter configuration.",
            500
        );
    }

    const timeoutMs = validateTimeout(
        options.timeoutMs === undefined
            ? DEFAULT_TIMEOUT_MS
            : options.timeoutMs
    );

    // ----------------------------------------------
    // CREATE EXACTLY ONE APPLICATION-LEVEL REQUEST
    // ----------------------------------------------

    async function createOrder(attempt) {

        // Validation happens before network access.

        const request = buildProviderOrderRequest(
            attempt
        );

        try {

            const response = await waitForProvider(
                () => providerClient.orders.create({
                    ...request
                }),
                timeoutMs
            );

            const validated = validateProviderOrder(
                response,
                {
                    amount: request.amount,
                    receipt: request.receipt
                }
            );

            // A new order must not enable
            // partial payment.

            if (
                Object.hasOwn(
                    response,
                    "partial_payment"
                ) &&
                response.partial_payment !== false
            ) {

                throw new ProviderCreationError();
            }

            // Return only validated provider fields.
            // Keep entity for linkProviderOrder().

            return Object.freeze({

                entity: "order",

                id: validated.id,

                amount: validated.amount,

                currency: validated.currency,

                receipt: validated.receipt,

                status: validated.status
            });

        } catch {

            // Never expose provider errors,
            // credentials, raw HTTP responses
            // or customer information.
            //
            // Never retry creation automatically.

            throw new ProviderCreationError();
        }
    }

    return Object.freeze({
        createOrder
    });
}


// ==================================================
// 8. PUBLIC EXPORTS
// ==================================================

module.exports = {

    DEFAULT_TIMEOUT_MS,

    MIN_TIMEOUT_MS,

    MAX_TIMEOUT_MS,

    ProviderCreationError,

    validateTimeout,

    validateProviderClient,

    buildProviderOrderRequest,

    waitForProvider,

    createRazorpayOrderAdapter
};