
"use strict";

const {
    assertPaymentOutcomeConsistency
} = require("../utils/paymentOutcomes");


// ==================================================
// THE PLANT PARK
// CENTRAL PAYMENT SERVICE
// ==================================================

const {
    PaymentError,
    validateCustomerId
} = require("../utils/paymentValidation");

const {
    createPaymentCreationService
} = require("../utils/paymentCreation");

const {
    createPaymentVerificationService
} = require("../utils/paymentVerification");

const {
    createPaymentReconciliationService
} = require("../utils/paymentReconciliation");

const {
    createRazorpayReconciliationAdapter
} = require("../utils/razorpayReconciliationAdapter");

const {
    createPaymentFulfillmentService
} = require("./paymentFulfillmentService");


// ==================================================
// 1. VALIDATE CENTRAL SERVICE DEPENDENCIES
// ==================================================

function validateDependencies(
    pool,
    providerClient
) {

    if (
        !pool ||
        typeof pool.connect !== "function" ||

        !providerClient ||
        typeof providerClient !== "object"
    ) {

        throw new PaymentError(

            "INVALID_PAYMENT_SERVICE_CONFIG",

            "Payment service is unavailable.",

            500

        );

    }

}


// ==================================================
// 2. CREATE CENTRAL PAYMENT SERVICE
// ==================================================

function createPaymentService({

    pool,

    providerClient,

    apiSecret,

    creationAdapterOptions = {},

    verificationAdapterOptions = {},

    reconciliationAdapterOptions = {}

} = {}) {

    validateDependencies(

        pool,

        providerClient

    );


    // ==============================================
    // A. PAYMENT CREATION SERVICE
    // ==============================================

    const creationService =
        createPaymentCreationService({

            pool,

            providerClient,

            adapterOptions:
                creationAdapterOptions

        });


    // ==============================================
    // B. PAYMENT VERIFICATION SERVICE
    // ==============================================

    const verificationService =
        createPaymentVerificationService({

            pool,

            providerClient,

            apiSecret,

            adapterOptions:
                verificationAdapterOptions

        });


    // ==============================================
    // C. RAZORPAY RECONCILIATION ADAPTER
    // ==============================================

    const reconciliationAdapter =
        createRazorpayReconciliationAdapter(

            providerClient,

            reconciliationAdapterOptions

        );


    // ==============================================
    // D. PAYMENT RECONCILIATION SERVICE
    // ==============================================

    const reconciliationService =
        createPaymentReconciliationService({

            pool,

            adapter:
                reconciliationAdapter

        });


    // ==============================================
    // E. SHARED PAYMENT FULFILLMENT SERVICE
    // ==============================================

    const fulfillmentService =
        createPaymentFulfillmentService({

            pool

        });


    // ==============================================
    // 3. VERIFY AND FULFILL CUSTOMER PAYMENT
    // ==============================================

    async function verifyAndFulfillPayment(

        customerId,

        body

    ) {

        // STEP A:
        // Validate authenticated customer identity.
        //
        // The customer ID must originate from
        // authenticated middleware, not request.body.

        customerId =
            validateCustomerId(customerId);


        // STEP B:
        // Verify ownership, checkout signature
        // and authoritative provider evidence.
        //
        // This operation also records the verified
        // financial evidence in the payment ledger.

        const verification =
            await verificationService.verifyPayment(

                customerId,

                body

            );


        // STEP C:
        // Resolve the verified payment through
        // the shared fulfillment service.
        //
        // Never pass the original HTTP request body
        // directly into the fulfillment service.

        const fulfillment =
            await fulfillmentService.resolvePayment(

                customerId,

                verification

            );


        // STEP D:
        // Return the internal unified outcome.
        //
        // Public HTTP routes must explicitly
        // serialize this result before returning it
        // to the customer.

        return assertPaymentOutcomeConsistency(
            fulfillment
        );

    }


    // ==============================================
    // 4. PUBLIC SERVICE INTERFACE
    // ==============================================

    return Object.freeze({

        // Existing payment creation operation.

        createPayment:
            creationService.createPayment,


        // Existing verification-only operation.
        // Preserved for backward compatibility.

        verifyPayment:
            verificationService.verifyPayment,


        // New customer verification and fulfillment
        // coordination operation.

        verifyAndFulfillPayment,


        // Existing payment reconciliation operation.

        reconcileAttempt:
            reconciliationService.reconcileAttempt

    });

}


// ==================================================
// 5. RUNTIME SERVICE INITIALIZATION
// ==================================================

let paymentServiceInstance = null;


function getPaymentService() {

    if (paymentServiceInstance !== null) {

        return paymentServiceInstance;

    }


    const pool =
        require("../config/db");


    const providerClient =
        require("../config/razorpay");


    paymentServiceInstance =
        createPaymentService({

            pool,

            providerClient,

            apiSecret:
                process.env.RAZORPAY_KEY_SECRET

        });


    return paymentServiceInstance;

}


// ==================================================
// 6. PUBLIC EXPORTS
// ==================================================

module.exports = {

    createPaymentService,

    getPaymentService

};
