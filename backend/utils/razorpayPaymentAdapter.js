"use strict";

const {
    PaymentError,
    isValidRazorpayPaymentId,
    isValidRazorpayOrderId,
    validateProviderPayment,
    validateCapturedPayment
} = require("./paymentValidation");

const {
    isPlainObject
} = require("./inputValidation");


// ==================================================
// 1. CONFIGURATION
// ==================================================

const DEFAULT_FETCH_TIMEOUT_MS = 15000;
const MIN_FETCH_TIMEOUT_MS = 100;
const MAX_FETCH_TIMEOUT_MS = 60000;


// ==================================================
// 2. SANITIZED PROVIDER ERROR
// ==================================================

class ProviderFetchError extends PaymentError {

    constructor() {

        super(
            "PROVIDER_PAYMENT_FETCH_FAILED",
            "Payment details are temporarily unavailable.",
            503
        );

        this.name = "ProviderFetchError";
    }
}


// ==================================================
// 3. TIMEOUT VALIDATION
// ==================================================

function validateFetchTimeout(value) {

    if (
        !Number.isSafeInteger(value) ||
        value < MIN_FETCH_TIMEOUT_MS ||
        value > MAX_FETCH_TIMEOUT_MS
    ) {

        throw new PaymentError(
            "INVALID_FETCH_TIMEOUT",
            "Invalid payment adapter configuration.",
            500
        );
    }

    return value;
}


// ==================================================
// 4. PROVIDER CLIENT VALIDATION
// ==================================================

function validatePaymentProviderClient(client) {

    if (
        !client ||
        !client.payments ||
        typeof client.payments.fetch !== "function"
    ) {

        throw new PaymentError(
            "INVALID_PAYMENT_PROVIDER",
            "Payment provider is unavailable.",
            500
        );
    }

    return client;
}


// ==================================================
// 5. PAYMENT IDENTITY VALIDATION
// ==================================================

function validateFetchIdentity(paymentId, orderId) {

    if (!isValidRazorpayPaymentId(paymentId)) {

        throw new PaymentError(
            "INVALID_PROVIDER_PAYMENT_ID",
            "Invalid payment identifier.",
            400
        );
    }

    if (!isValidRazorpayOrderId(orderId)) {

        throw new PaymentError(
            "INVALID_PROVIDER_ORDER_ID",
            "Invalid payment order identifier.",
            400
        );
    }

    return Object.freeze({
        paymentId,
        orderId
    });
}


// ==================================================
// 6. BOUNDED PROVIDER WAIT
// ==================================================

async function waitForPaymentFetch(
    operation,
    timeoutMs
) {

    validateFetchTimeout(timeoutMs);

    if (typeof operation !== "function") {

        throw new PaymentError(
            "INVALID_FETCH_OPERATION",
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
                        new ProviderFetchError()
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
// 7. SAFE PAYMENT RESPONSE
// ==================================================

function serializePaymentObservation(payment) {

    const validated =
        validateProviderPayment(payment);

    return Object.freeze({

        entity: "payment",

        id: validated.id,

        order_id: validated.order_id,

        amount: validated.amount,

        currency: validated.currency,

        status: validated.status,

        captured: validated.captured,

        amount_refunded:
            validated.amount_refunded
    });
}


// ==================================================
// 8. CREATE PAYMENT FETCH ADAPTER
// ==================================================

function createRazorpayPaymentAdapter(
    providerClient,
    options = {}
) {

    validatePaymentProviderClient(
        providerClient
    );

    if (
        !isPlainObject(options) ||
        Reflect.ownKeys(options).some(
            key => key !== "timeoutMs"
        )
    ) {

        throw new PaymentError(
            "INVALID_FETCH_OPTIONS",
            "Invalid payment adapter configuration.",
            500
        );
    }

    const timeoutMs = validateFetchTimeout(

        options.timeoutMs === undefined

            ? DEFAULT_FETCH_TIMEOUT_MS

            : options.timeoutMs
    );


    // ==============================================
    // 9. FETCH AND VALIDATE PAYMENT OBSERVATION
    // ==============================================

    async function fetchPayment(
        paymentId,
        storedOrderId
    ) {

        const identity = validateFetchIdentity(
            paymentId,
            storedOrderId
        );

        let response;

        try {

            // Exactly one application-level
            // read-only provider request.

            response = await waitForPaymentFetch(

                () => providerClient.payments.fetch(
                    identity.paymentId
                ),

                timeoutMs
            );

        } catch {

            // Do not expose provider credentials,
            // raw responses or private errors.

            throw new ProviderFetchError();
        }

        let observed;

        try {

            observed =
                serializePaymentObservation(
                    response
                );

        } catch {

            throw new PaymentError(
                "INVALID_PROVIDER_PAYMENT",
                "Payment provider returned invalid details.",
                502
            );
        }

        // Bind provider response to the exact
        // requested payment and stored order.

        if (
            observed.id !== identity.paymentId ||
            observed.order_id !== identity.orderId
        ) {

            throw new PaymentError(
                "PAYMENT_IDENTITY_MISMATCH",
                "Payment identity could not be verified.",
                409
            );
        }

        // Preserve authorized, captured, refunded
        // and other recognized observations.
        //
        // Observation does NOT authorize fulfillment.

        return observed;
    }


    // ==============================================
    // 10. STRICT CAPTURE ELIGIBILITY CHECK
    // ==============================================

    async function fetchCapturedPayment(
        expected
    ) {

        if (!isPlainObject(expected)) {

            throw new PaymentError(
                "INVALID_EXPECTED_PAYMENT",
                "Invalid payment verification context.",
                500
            );
        }

        const {
            paymentId,
            orderId,
            amount
        } = expected;

        validateFetchIdentity(
            paymentId,
            orderId
        );

        if (
            !Number.isSafeInteger(amount) ||
            amount < 1 ||
            amount > 9999999999
        ) {

            throw new PaymentError(
                "INVALID_EXPECTED_PAYMENT",
                "Invalid expected payment amount.",
                500
            );
        }

        const observed = await fetchPayment(
            paymentId,
            orderId
        );

        // Reuse existing strict capture validation.

        validateCapturedPayment(
            observed,
            {
                paymentId,
                orderId,
                amount
            }
        );

        return observed;
    }


    // ==============================================
    // 11. PUBLIC SERVICE INTERFACE
    // ==============================================

    return Object.freeze({

        fetchPayment,

        fetchCapturedPayment
    });
}


// ==================================================
// 12. EXPORTS
// ==================================================

module.exports = {

    DEFAULT_FETCH_TIMEOUT_MS,

    MIN_FETCH_TIMEOUT_MS,

    MAX_FETCH_TIMEOUT_MS,

    ProviderFetchError,

    validateFetchTimeout,

    validatePaymentProviderClient,

    validateFetchIdentity,

    waitForPaymentFetch,

    serializePaymentObservation,

    createRazorpayPaymentAdapter
};
