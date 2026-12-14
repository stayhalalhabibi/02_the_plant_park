
"use strict";

// ==================================================
// THE PLANT PARK
// CENTRAL PAYMENT SERVICE
// ==================================================

// ==================================================
// 1. IMPORT EXISTING PAYMENT SERVICES
// ==================================================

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

            adapter: reconciliationAdapter

        });


    // ==============================================
    // 3. PUBLIC SERVICE INTERFACE
    // ==============================================

    return Object.freeze({

        createPayment:
            creationService.createPayment,

        verifyPayment:
            verificationService.verifyPayment,

        reconcileAttempt:
            reconciliationService.reconcileAttempt

    });

}


// ==================================================
// 4. PRODUCTION SERVICE INITIALIZATION
// ==================================================

let paymentServiceInstance = null;


function getPaymentService() {

    if (paymentServiceInstance !== null) {

        return paymentServiceInstance;

    }

    const pool = require("../config/db");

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
// 5. PUBLIC EXPORTS
// ==================================================

module.exports = {

    createPaymentService,

    getPaymentService

};
