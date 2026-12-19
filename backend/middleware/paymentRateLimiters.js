"use strict";

// ======================================================
// THE PLANT PARK
// PAYMENT V2 RATE LIMITING MIDDLEWARE
// ======================================================

const { rateLimit } = require("express-rate-limit");

const {
    PaymentError,
    validateCustomerId
} = require("../utils/paymentValidation");


// ======================================================
// 1. DEFAULT RATE LIMIT CONFIGURATION
// ======================================================

const DEFAULT_PAYMENT_RATE_LIMITS = Object.freeze({

    windowMs: 5 * 60 * 1000,

    creationLimit: 10,

    verificationLimit: 20

});


// ======================================================
// 2. RATE LIMIT CONFIGURATION VALIDATION
// ======================================================

function validatePositiveInteger(
    value,
    name,
    maximum
) {

    if (
        !Number.isSafeInteger(value) ||
        value < 1 ||
        value > maximum
    ) {

        throw new TypeError(
            `Invalid payment rate limit configuration: ${name}`
        );
    }

    return value;
}


// ======================================================
// 3. AUTHENTICATED CUSTOMER IDENTITY GUARD
// ======================================================

function createPaymentCustomerGuard(operation) {

    if (
        operation !== "creation" &&
        operation !== "verification"
    ) {

        throw new TypeError(
            "Invalid payment customer guard operation."
        );
    }

    return function requireValidPaymentCustomer(
        req,
        res,
        next
    ) {

        res.set("Cache-Control", "no-store");

        try {

            validateCustomerId(req.user?.id);

        } catch (error) {

            if (
                error instanceof PaymentError &&
                error.status === 401
            ) {

                return res.status(401).json({

                    code: operation === "verification"
                        ? "PAYMENT_VERIFICATION_REJECTED"
                        : "PAYMENT_CREATION_REJECTED",

                    message: "Invalid customer identity.",

                    fulfilled: false,

                    recovery_required: true,

                    safe_to_retry_automatically: false,

                    recovery_action: "check_payment_status"

                });
            }

            return next(error);
        }

        return next();
    };
}

const requireValidPaymentCustomer =
    createPaymentCustomerGuard("verification");

const requireValidPaymentCreationCustomer =
    createPaymentCustomerGuard("creation");

// ======================================================
// 4. CUSTOMER RATE LIMIT KEY
// ======================================================

function createCustomerRateLimitKey(req) {

    const customerId =
        validateCustomerId(req.user?.id);

    return `customer:${customerId}`;
}


// ======================================================
// 5. RATE LIMIT RESPONSE
// ======================================================

function sendPaymentRateLimitResponse(
    req,
    res,
    operation
) {

    res.set("Cache-Control", "no-store");

    const verification =
        operation === "verification";

    return res.status(429).json({

        code: verification
            ? "PAYMENT_VERIFICATION_RATE_LIMIT"
            : "PAYMENT_CREATION_RATE_LIMIT",

        message: verification
            ? "Too many payment verification requests. Check your existing payment status. Do not pay again."
            : "Too many payment creation requests. Check your existing payment status before attempting another payment.",

        recovery_required: true,

        safe_to_retry_automatically: false,

        recovery_action: "check_payment_status"

    });
}

// ======================================================
// 6. CREATE CUSTOMER-SPECIFIC LIMITER
// ======================================================

function createCustomerPaymentLimiter({

    windowMs,

    limit,

    operation

}) {

    if (
        operation !== "creation" &&
        operation !== "verification"
    ) {

        throw new TypeError(
            "Invalid payment rate limit operation."
        );
    }

    return rateLimit({

        windowMs,

        limit,

        standardHeaders: "draft-8",

        legacyHeaders: false,

        identifier: `payment-${operation}`,

        skipSuccessfulRequests: false,

        skipFailedRequests: false,

        passOnStoreError: false,

        keyGenerator: createCustomerRateLimitKey,

        handler: (req, res) => {

            return sendPaymentRateLimitResponse(
                req,
                res,
                operation
            );
        }

    });
}


// ======================================================
// 7. PAYMENT RATE LIMITER FACTORY
// ======================================================

function createPaymentRateLimiters({

    windowMs =
        DEFAULT_PAYMENT_RATE_LIMITS.windowMs,

    creationLimit =
        DEFAULT_PAYMENT_RATE_LIMITS.creationLimit,

    verificationLimit =
        DEFAULT_PAYMENT_RATE_LIMITS.verificationLimit

} = {}) {

    windowMs = validatePositiveInteger(

        windowMs,

        "windowMs",

        24 * 60 * 60 * 1000

    );

    creationLimit = validatePositiveInteger(

        creationLimit,

        "creationLimit",

        10000

    );

    verificationLimit = validatePositiveInteger(

        verificationLimit,

        "verificationLimit",

        10000

    );


    // --------------------------------------------------
    // A. PAYMENT CREATION LIMITER
    // --------------------------------------------------

    const creationLimiter =
        createCustomerPaymentLimiter({

            windowMs,

            limit: creationLimit,

            operation: "creation"

        });


    // --------------------------------------------------
    // B. PAYMENT VERIFICATION LIMITER
    // --------------------------------------------------

    const verificationLimiter =
        createCustomerPaymentLimiter({

            windowMs,

            limit: verificationLimit,

            operation: "verification"

        });


    // --------------------------------------------------
    // C. RETURN INDEPENDENT LIMITERS
    // --------------------------------------------------

    return Object.freeze({

        creationLimiter,

        verificationLimiter

    });
}


// ======================================================
// 8. EXPORTS
// ======================================================

module.exports = Object.freeze({

    DEFAULT_PAYMENT_RATE_LIMITS,

    requireValidPaymentCustomer,

    requireValidPaymentCreationCustomer,

    createCustomerRateLimitKey,

    createPaymentRateLimiters

});