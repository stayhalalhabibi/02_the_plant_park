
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
    validateCustomerId,
    validateOrderId
} = require("../utils/paymentValidation");

const {
    validateAttemptId
} = require("../utils/paymentAttempts");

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
    assertContextTarget
} = require("../utils/adminReconciliationContext");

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

        // Validate authenticated customer identity.

        customerId =
            validateCustomerId(customerId);


        // Verify ownership, checkout signature
        // and authoritative provider evidence.

        const verification =
            await verificationService.verifyPayment(

                customerId,

                body
            );


        // Resolve verified financial evidence
        // through the shared fulfillment service.

        const fulfillment =
            await fulfillmentService.resolvePayment(

                customerId,

                verification
            );


        // Return the internal unified outcome.
        // HTTP routes must explicitly serialize it.

        return assertPaymentOutcomeConsistency(
            fulfillment
        );
    }


    // ==============================================
    // 4. CUSTOMER AND WORKER RECONCILIATION
    // ==============================================

    async function reconcileAttempt(
        customerId,
        orderId,
        attemptId,
        ...unexpectedArguments
    ) {

        // Ordinary reconciliation must not accept
        // administrative execution contexts.

        if (unexpectedArguments.length !== 0) {

            throw new PaymentError(
                "INVALID_RECONCILIATION_ARGUMENTS",
                "Invalid payment reconciliation request.",
                400
            );
        }


        customerId = validateCustomerId(
            customerId
        );

        orderId = validateOrderId(
            orderId
        );

        attemptId = validateAttemptId(
            attemptId
        );


        // Explicitly use the ordinary
        // reconciliation interface.

        return reconciliationService.reconcileAttempt(

            customerId,

            orderId,

            attemptId
        );
    }


    // ==============================================
    // 5. ADMINISTRATIVE PAYMENT RECONCILIATION
    // ==============================================

    async function reconcileAdminAttempt(
        customerId,
        orderId,
        attemptId,
        adminContext
    ) {

        // STEP A:
        // Validate the trusted payment target.

        customerId = validateCustomerId(
            customerId
        );

        orderId = validateOrderId(
            orderId
        );

        attemptId = validateAttemptId(
            attemptId
        );


        // STEP B:
        // Require a registered internal
        // administrative execution context.
        //
        // The context must originate from
        // a durable execution claim.
        //
        // Never construct it from an HTTP body.

        const trustedContext =
            assertContextTarget(

                adminContext,

                orderId,

                attemptId
            );


        // STEP C:
        // Delegate to the fenced reconciliation
        // implementation.
        //
        // Database-backed execution validation
        // occurs inside the reconciliation and
        // payment attempt transactions.
        //
        // Financial mutation and administrative
        // outcome persistence share a transaction.

        return reconciliationService.reconcileAttempt(

            customerId,

            orderId,

            attemptId,

            trustedContext
        );
    }


    // ==============================================
    // 6. PUBLIC SERVICE INTERFACE
    // ==============================================

    return Object.freeze({

        // Existing payment creation operation.

        createPayment:
            creationService.createPayment,


        // Existing verification-only operation.

        verifyPayment:
            verificationService.verifyPayment,


        // Shared customer verification
        // and fulfillment operation.

        verifyAndFulfillPayment,


        // Ordinary customer and worker
        // reconciliation operation.

        reconcileAttempt,


        // Internal administrative reconciliation.
        //
        // Requires a trusted execution context.
        // Not a directly exposed HTTP operation.

        reconcileAdminAttempt
    });
}


// ==================================================
// 7. RUNTIME SERVICE INITIALIZATION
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
// 8. PUBLIC EXPORTS
// ==================================================

module.exports = {

    createPaymentService,

    getPaymentService
};
