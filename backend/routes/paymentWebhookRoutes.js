
"use strict";

// ==================================================
// THE PLANT PARK
// RAZORPAY PAYMENT WEBHOOK ROUTES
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


// ==================================================
// 1. INITIALIZE ROUTER
// ==================================================

const router = express.Router();


// ==================================================
// 2. RAW WEBHOOK BODY MIDDLEWARE
// ==================================================

const rawWebhookBody = express.raw({

    type: "application/json",

    limit: MAX_WEBHOOK_BODY_BYTES,

    inflate: false

});


// ==================================================
// 3. RECEIVE RAZORPAY WEBHOOK
//
// POST /api/payments/webhook
// ==================================================

router.post(

    "/",

    rawWebhookBody,

    async (req, res) => {

        res.set("Cache-Control", "no-store");

        try {

            // --------------------------------------
            // A. VALIDATE CONTENT TYPE
            // --------------------------------------

            if (!req.is("application/json")) {

                return res.status(415).json({

                    message:
                        "Unsupported webhook content type."

                });

            }


            // --------------------------------------
            // B. EXTRACT WEBHOOK HEADERS
            // --------------------------------------

            const signature =
                req.get("x-razorpay-signature");

            const eventId =
                req.get("x-razorpay-event-id");


            // --------------------------------------
            // C. VALIDATE REQUIRED INPUT
            // --------------------------------------

            if (

                !Buffer.isBuffer(req.body) ||

                typeof signature !== "string" ||

                typeof eventId !== "string"

            ) {

                return res.status(400).json({

                    message:
                        "Invalid webhook request."

                });

            }


            // --------------------------------------
            // D. INITIALIZE WEBHOOK SERVICE
            // --------------------------------------

            const webhookService =
                getPaymentWebhookService();


            // --------------------------------------
            // E. AUTHENTICATE AND REGISTER EVENT
            // --------------------------------------

            const result =
                await webhookService.receiveWebhook({

                    rawBody: req.body,

                    signature,

                    eventId

                });


            // --------------------------------------
            // F. ACKNOWLEDGE TERMINAL EVENTS ONLY
            // --------------------------------------

            if (result.terminal === true) {

                return res.status(200).json({

                    received: true

                });

            }


            // --------------------------------------
            // G. UNRESOLVED EVENT
            // --------------------------------------

            // Registration alone does not prove
            // successful financial processing.
            //
            // Temporary response until durable
            // processing architecture is integrated.

            return res.status(503).json({

                message:
                    "Webhook processing is pending."

            });


        } catch (error) {

            // --------------------------------------
            // H. SANITIZED ERROR HANDLING
            // --------------------------------------

            const knownError =
                error instanceof PaymentError;

            const status =
                knownError &&
                [400, 409, 413].includes(error.status)

                    ? error.status

                    : 503;


            console.error(

                "Payment webhook error:",

                knownError

                    ? error.code

                    : "UNEXPECTED_WEBHOOK_ERROR"

            );


            return res.status(status).json({

                message:

                    status === 503

                        ? "Webhook service is unavailable."

                        : "Webhook request rejected."

            });

        }

    }

);


// ==================================================
// 4. RAW BODY PARSING ERROR HANDLER
// ==================================================

router.use((error, req, res, next) => {

    if (res.headersSent) {

        return next(error);

    }

    res.set("Cache-Control", "no-store");

    if (error.type === "entity.too.large") {

        return res.status(413).json({

            message:
                "Webhook payload is too large."

        });

    }

    if (error.type === "encoding.unsupported") {

        return res.status(415).json({

            message:
                "Unsupported webhook encoding."

        });

    }

    return res.status(400).json({

        message:
            "Invalid webhook request."

    });

});


// ==================================================
// 5. EXPORT ROUTER
// ==================================================

module.exports = router;
