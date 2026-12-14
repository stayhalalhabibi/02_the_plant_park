
"use strict";

// ==================================================
// THE PLANT PARK
// DURABLE PAYMENT WEBHOOK HTTP ENDPOINT
// ==================================================

const express = require("express");

const {
    PaymentError
} = require("../utils/paymentValidation");

const {
    MAX_WEBHOOK_BODY_BYTES
} = require("../utils/paymentSignature");

const {
    getPaymentWebhookService
} = require("../utils/paymentWebhook");

const router = express.Router();


// ==================================================
// 1. RAW WEBHOOK BODY PARSER
// ==================================================

// This router must be mounted before express.json().
//
// Razorpay signatures must be verified against the
// original request bytes, not reconstructed JSON.

const rawWebhookParser = express.raw({

    type: "application/json",

    limit: MAX_WEBHOOK_BODY_BYTES,

    inflate: false

});


// ==================================================
// 2. DURABLY ACCEPTED EVENT STATES
// ==================================================

const RECOVERABLE_STATES = Object.freeze([

    "received",

    "processing",

    "retry_required"

]);

const ACCEPTED_FINAL_STATES = Object.freeze([

    "processed",

    "ignored",

    "review_required"

]);


// ==================================================
// 3. VALIDATE DURABLE ACCEPTANCE
// ==================================================

function isDurablyAccepted(result) {

    if (
        !result ||
        typeof result !== "object" ||

        typeof result.eventId !== "string" ||

        !/^[1-9][0-9]{0,18}$/.test(
            result.eventId
        ) ||

        BigInt(result.eventId) >
            9223372036854775807n
    ) {

        return false;

    }


    // These events have either completed processing,
    // been intentionally ignored, or been preserved
    // for administrative review.

    if (
        ACCEPTED_FINAL_STATES.includes(
            result.processingStatus
        )
    ) {

        return true;

    }


    // Unresolved events must contain sufficient
    // durable recovery information before we
    // acknowledge their acceptance.

    if (
        RECOVERABLE_STATES.includes(
            result.processingStatus
        ) &&

        result.recoveryReady === true
    ) {

        return true;

    }


    return false;

}


// ==================================================
// 4. SAFE ERROR LOGGING
// ==================================================

function safeErrorCode(error) {

    if (
        typeof error?.code === "string" &&

        /^[A-Za-z0-9_]{1,100}$/.test(
            error.code
        )
    ) {

        return error.code;

    }

    return "WEBHOOK_REQUEST_FAILED";

}


function logWebhookError(error) {

    console.error(

        "[PaymentWebhook]",

        safeErrorCode(error)

    );

}


// ==================================================
// 5. RESPONSE CACHE PROTECTION
// ==================================================

router.use((req, res, next) => {

    res.setHeader(

        "Cache-Control",

        "no-store"

    );

    next();

});


// ==================================================
// 6. RECEIVE RAZORPAY WEBHOOK
// ==================================================

router.post(

    "/",

    rawWebhookParser,

    async (req, res) => {

        try {

            // A. Validate content type.

            if (!req.is("application/json")) {

                return res.status(415).json({

                    received: false,

                    message:
                        "Unsupported content type."

                });

            }


            // B. Require original request bytes.

            if (
                !Buffer.isBuffer(req.body) ||

                req.body.length === 0
            ) {

                return res.status(400).json({

                    received: false,

                    message:
                        "Invalid webhook body."

                });

            }


            // C. Enforce maximum body size.

            if (
                req.body.length >
                    MAX_WEBHOOK_BODY_BYTES
            ) {

                return res.status(413).json({

                    received: false,

                    message:
                        "Webhook body is too large."

                });

            }


            // D. Read Razorpay authentication headers.

            const signature = req.get(
                "x-razorpay-signature"
            );

            const eventId = req.get(
                "x-razorpay-event-id"
            );


            if (
                typeof signature !== "string" ||

                typeof eventId !== "string"
            ) {

                return res.status(400).json({

                    received: false,

                    message:
                        "Missing webhook headers."

                });

            }


            // E. Authenticate and durably register.
            //
            // receiveWebhook() must complete its
            // database transaction before returning.

            const service =
                getPaymentWebhookService();


            const result =
                await service.receiveWebhook({

                    rawBody:
                        req.body,

                    signature,

                    eventId

                });


            // F. Confirm durable acceptance.
            //
            // Do not acknowledge unresolved events
            // that lack recovery information.

            if (!isDurablyAccepted(result)) {

                console.error(

                    "[PaymentWebhook]",

                    "WEBHOOK_DURABLE_ACCEPTANCE_FAILED"

                );


                return res.status(503).json({

                    received: false,

                    message:
                        "Webhook temporarily unavailable."

                });

            }


            // G. Acknowledge durable acceptance.
            //
            // This does NOT mean that payment has
            // been captured or the order fulfilled.
            //
            // Background processing is independent.

            return res.status(200).json({

                received: true

            });


        } catch (error) {

            logWebhookError(error);


            // Preserve known request-level errors
            // without exposing internal details.

            if (error instanceof PaymentError) {

                if (
                    [
                        400,
                        401,
                        403,
                        409,
                        413,
                        415
                    ].includes(error.status)
                ) {

                    return res.status(
                        error.status
                    ).json({

                        received: false,

                        message:
                            "Webhook request rejected."

                    });

                }

            }


            // Database failures, uncertain commits,
            // configuration failures and unknown
            // errors must not be acknowledged.

            return res.status(503).json({

                received: false,

                message:
                    "Webhook temporarily unavailable."

            });

        }

    }

);


// ==================================================
// 7. RAW BODY PARSER ERROR HANDLING
// ==================================================

router.use((error, req, res, next) => {

    if (res.headersSent) {

        return next(error);

    }


    logWebhookError(error);


    if (
        error?.type === "entity.too.large" ||

        error?.status === 413
    ) {

        return res.status(413).json({

            received: false,

            message:
                "Webhook body is too large."

        });

    }


    if (
        error?.type === "encoding.unsupported" ||

        error?.type === "charset.unsupported" ||

        error?.status === 415
    ) {

        return res.status(415).json({

            received: false,

            message:
                "Unsupported webhook encoding."

        });

    }


    if (
        error?.type === "request.aborted" ||

        error?.type === "request.size.invalid" ||

        error?.type === "entity.parse.failed" ||

        error?.status === 400
    ) {

        return res.status(400).json({

            received: false,

            message:
                "Invalid webhook request."

        });

    }


    return res.status(503).json({

        received: false,

        message:
            "Webhook temporarily unavailable."

    });

});


// ==================================================
// 8. PUBLIC EXPORT
// ==================================================

module.exports = router;
