
// ==================================================
// THE PLANT PARK
// Razorpay Payment Discovery Adapter
// ==================================================
//
// Read-only provider payment discovery.
//
// Does not:
// - Create provider orders.
// - Create or capture payments.
// - Initiate refunds.
// - Modify PostgreSQL records.
// - Authorize order fulfillment.
//
// ==================================================

"use strict";

const {

    PaymentError,

    PAYMENT_CURRENCY,

    isValidRazorpayOrderId,

    isValidRazorpayPaymentId,

    isValidAmountPaise

} = require("./paymentValidation");


const {

    isPlainObject

} = require("./inputValidation");


const {

    DEFAULT_FETCH_TIMEOUT_MS,

    validateFetchTimeout,

    waitForPaymentFetch,

    serializePaymentObservation,

    createRazorpayPaymentAdapter

} = require("./razorpayPaymentAdapter");


// ==================================================
// 1. DISCOVERY CONFIGURATION
// ==================================================

const MAX_DISCOVERED_PAYMENTS = 100;


const DISCOVERY_OUTCOMES = Object.freeze({

    PAYMENT_PENDING: "payment_pending",

    CAPTURE_FOUND: "capture_found",

    REVIEW_REQUIRED: "review_required",

    SEARCH_INCOMPLETE: "search_incomplete"

});


// ==================================================
// 2. SAFE ERROR CONSTRUCTION
// ==================================================

function reject(code, message, status = 400) {

    throw new PaymentError(

        code,

        message,

        status

    );

}


// ==================================================
// 3. VALIDATE PROVIDER CLIENT
// ==================================================

function validateDiscoveryProvider(client) {

    if (

        !client ||

        !client.orders ||

        typeof client.orders.fetchPayments !==
            "function" ||

        !client.payments ||

        typeof client.payments.fetch !==
            "function"

    ) {

        reject(

            "INVALID_DISCOVERY_PROVIDER",

            "Payment discovery is unavailable.",

            500

        );

    }

    return client;

}


// ==================================================
// 4. VALIDATE DISCOVERY OPTIONS
// ==================================================

function validateDiscoveryOptions(options = {}) {

    if (

        !isPlainObject(options) ||

        Reflect.ownKeys(options).some(

            key => ![

                "timeoutMs",

                "maxPayments"

            ].includes(key)

        )

    ) {

        reject(

            "INVALID_DISCOVERY_OPTIONS",

            "Invalid payment discovery configuration.",

            500

        );

    }


    const timeoutMs = validateFetchTimeout(

        options.timeoutMs === undefined

            ? DEFAULT_FETCH_TIMEOUT_MS

            : options.timeoutMs

    );


    const maxPayments =

        options.maxPayments === undefined

            ? MAX_DISCOVERED_PAYMENTS

            : options.maxPayments;


    if (

        !Number.isSafeInteger(maxPayments) ||

        maxPayments < 1 ||

        maxPayments > MAX_DISCOVERED_PAYMENTS

    ) {

        reject(

            "INVALID_DISCOVERY_LIMIT",

            "Invalid payment discovery limit.",

            500

        );

    }


    return Object.freeze({

        timeoutMs,

        maxPayments

    });

}


// ==================================================
// 5. VALIDATE TRUSTED DISCOVERY CONTEXT
// ==================================================

function validateDiscoveryContext(context) {

    if (!isPlainObject(context)) {

        reject(

            "INVALID_DISCOVERY_CONTEXT",

            "Invalid payment discovery context.",

            500

        );

    }


    const {

        providerOrderId,

        expectedAmountPaise,

        currency

    } = context;


    if (!isValidRazorpayOrderId(providerOrderId)) {

        reject(

            "INVALID_PROVIDER_ORDER_ID",

            "Invalid stored provider order ID.",

            500

        );

    }


    if (!isValidAmountPaise(expectedAmountPaise)) {

        reject(

            "INVALID_EXPECTED_PAYMENT",

            "Invalid expected payment amount.",

            500

        );

    }


    if (currency !== PAYMENT_CURRENCY) {

        reject(

            "PAYMENT_CURRENCY_MISMATCH",

            "Invalid expected payment currency.",

            409

        );

    }


    return Object.freeze({

        providerOrderId,

        expectedAmountPaise,

        currency

    });

}


// ==================================================
// 6. BUILD SAFE DISCOVERY RESULT
// ==================================================

function buildDiscoveryResult({

    outcome,

    reason,

    payments = [],

    candidate = null

}) {

    return Object.freeze({

        outcome,

        reason,

        payments: Object.freeze([

            ...payments

        ]),

        paymentCount: payments.length,

        candidate,

        requiresReview:

            outcome ===
                DISCOVERY_OUTCOMES.REVIEW_REQUIRED,

        searchComplete:

            outcome !==
                DISCOVERY_OUTCOMES.SEARCH_INCOMPLETE

    });

}


// ==================================================
// 7. VALIDATE PROVIDER COLLECTION
// ==================================================

function validatePaymentCollection(

    response,

    maxPayments

) {

    if (

        !isPlainObject(response) ||

        response.entity !== "collection" ||

        !Array.isArray(response.items) ||

        !Number.isSafeInteger(response.count) ||

        response.count < 0 ||

        response.count !== response.items.length

    ) {

        return null;

    }


    // A collection at the configured limit
    // may have been truncated by the provider.
    //
    // Do not assume that additional payments
    // do not exist.

    if (response.items.length >= maxPayments) {

        return null;

    }


    return response.items;

}


// ==================================================
// 8. IDENTIFY FINANCIAL PAYMENT EVIDENCE
// ==================================================

function hasFinancialEvidence(payment) {

    return (

        payment.status === "captured" ||

        payment.status === "refunded" ||

        payment.captured === true ||

        payment.amount_refunded > 0

    );

}


// ==================================================
// 9. CLASSIFY DISCOVERED PAYMENT EVIDENCE
// ==================================================

function classifyDiscoveredPayments(

    payments,

    context

) {

    const financialPayments = payments.filter(

        hasFinancialEvidence

    );


    // Multiple financial payments associated
    // with one provider order require review.

    if (financialPayments.length > 1) {

        return buildDiscoveryResult({

            outcome:

                DISCOVERY_OUTCOMES.REVIEW_REQUIRED,

            reason:

                "COMPETING_PROVIDER_PAYMENTS",

            payments

        });

    }


    if (financialPayments.length === 0) {

        return buildDiscoveryResult({

            outcome:

                DISCOVERY_OUTCOMES.PAYMENT_PENDING,

            reason:

                "NO_CAPTURED_PAYMENT",

            payments

        });

    }


    const candidate = financialPayments[0];


    // Refunds must never trigger automatic
    // order fulfillment.

    if (

        candidate.status === "refunded" ||

        candidate.amount_refunded !== 0

    ) {

        return buildDiscoveryResult({

            outcome:

                DISCOVERY_OUTCOMES.REVIEW_REQUIRED,

            reason:

                "PAYMENT_REFUND_REVIEW_REQUIRED",

            payments

        });

    }


    // Validate capture state consistency.

    if (

        candidate.status !== "captured" ||

        candidate.captured !== true

    ) {

        return buildDiscoveryResult({

            outcome:

                DISCOVERY_OUTCOMES.REVIEW_REQUIRED,

            reason:

                "PROVIDER_CAPTURE_STATE_CONFLICT",

            payments

        });

    }


    // Validate exact payment amount.

    if (

        candidate.amount !==

        context.expectedAmountPaise

    ) {

        return buildDiscoveryResult({

            outcome:

                DISCOVERY_OUTCOMES.REVIEW_REQUIRED,

            reason:

                "PAYMENT_AMOUNT_MISMATCH",

            payments

        });

    }


    // Validate exact currency.

    if (candidate.currency !== context.currency) {

        return buildDiscoveryResult({

            outcome:

                DISCOVERY_OUTCOMES.REVIEW_REQUIRED,

            reason:

                "PAYMENT_CURRENCY_MISMATCH",

            payments

        });

    }


    return buildDiscoveryResult({

        outcome:

            DISCOVERY_OUTCOMES.CAPTURE_FOUND,

        reason:

            "CAPTURED_PAYMENT_DISCOVERED",

        payments,

        candidate

    });

}


// ==================================================
// 10. CREATE DISCOVERY ADAPTER
// ==================================================

function createRazorpayPaymentDiscoveryAdapter(

    providerClient,

    options = {}

) {

    validateDiscoveryProvider(providerClient);


    const config =

        validateDiscoveryOptions(options);


    const paymentAdapter =

        createRazorpayPaymentAdapter(

            providerClient,

            {

                timeoutMs: config.timeoutMs

            }

        );


    // ==============================================
    // 11. DISCOVER PAYMENTS FOR EXISTING ORDER
    // ==============================================

    async function discoverPayments(context) {

        const expected =

            validateDiscoveryContext(context);


        let response;


        try {

            response = await waitForPaymentFetch(

                () =>

                    providerClient.orders.fetchPayments(

                        expected.providerOrderId

                    ),

                config.timeoutMs

            );

        } catch {

            reject(

                "PROVIDER_PAYMENT_DISCOVERY_FAILED",

                "Payment discovery is temporarily unavailable.",

                503

            );

        }


        const items = validatePaymentCollection(

            response,

            config.maxPayments

        );


        if (items === null) {

            return buildDiscoveryResult({

                outcome:

                    DISCOVERY_OUTCOMES.SEARCH_INCOMPLETE,

                reason:

                    "INCOMPLETE_PROVIDER_COLLECTION"

            });

        }


        const discovered = [];

        const seenPaymentIds = new Set();


        // ==========================================
        // 12. VALIDATE EVERY DISCOVERED PAYMENT
        // ==========================================

        for (const item of items) {

            let payment;


            try {

                payment =

                    serializePaymentObservation(

                        item

                    );

            } catch {

                return buildDiscoveryResult({

                    outcome:

                        DISCOVERY_OUTCOMES.SEARCH_INCOMPLETE,

                    reason:

                        "INVALID_PROVIDER_PAYMENT_COLLECTION"

                });

            }


            if (

                !isValidRazorpayPaymentId(

                    payment.id

                ) ||

                payment.order_id !==

                    expected.providerOrderId

            ) {

                return buildDiscoveryResult({

                    outcome:

                        DISCOVERY_OUTCOMES.REVIEW_REQUIRED,

                    reason:

                        "PAYMENT_IDENTITY_MISMATCH"

                });

            }


            if (seenPaymentIds.has(payment.id)) {

                return buildDiscoveryResult({

                    outcome:

                        DISCOVERY_OUTCOMES.SEARCH_INCOMPLETE,

                    reason:

                        "DUPLICATE_PROVIDER_PAYMENT_ID"

                });

            }


            seenPaymentIds.add(payment.id);

            discovered.push(payment);

        }


        // ==========================================
        // 13. CLASSIFY COLLECTION EVIDENCE
        // ==========================================

        const result =

            classifyDiscoveredPayments(

                discovered,

                expected

            );


        if (

            result.outcome !==

            DISCOVERY_OUTCOMES.CAPTURE_FOUND

        ) {

            return result;

        }


        // ==========================================
        // 14. REFETCH CAPTURED PAYMENT
        // ==========================================
        //
        // Collection evidence alone must not be
        // treated as the final payment observation.
        //
        // Fetch the exact payment independently.

        const verified =

            await paymentAdapter.fetchPayment(

                result.candidate.id,

                expected.providerOrderId

            );


        // A payment's financial identity must
        // remain consistent across both reads.

        if (

            verified.id !== result.candidate.id ||

            verified.amount !==
                result.candidate.amount ||

            verified.currency !==
                result.candidate.currency

        ) {

            return buildDiscoveryResult({

                outcome:

                    DISCOVERY_OUTCOMES.REVIEW_REQUIRED,

                reason:

                    "PROVIDER_PAYMENT_EVIDENCE_CONFLICT",

                payments: discovered

            });

        }


        // Replace collection evidence with the
        // independently fetched payment.

        const refreshedPayments = discovered.map(

            payment =>

                payment.id === verified.id

                    ? verified

                    : payment

        );


        const refreshedResult =

            classifyDiscoveredPayments(

                refreshedPayments,

                expected

            );


        // A previously captured payment must
        // not silently become an unpaid order.

        if (

            refreshedResult.outcome ===

            DISCOVERY_OUTCOMES.PAYMENT_PENDING

        ) {

            return buildDiscoveryResult({

                outcome:

                    DISCOVERY_OUTCOMES.REVIEW_REQUIRED,

                reason:

                    "PROVIDER_CAPTURE_STATE_REGRESSION",

                payments: refreshedPayments

            });

        }


        return refreshedResult;

    }


    // ==============================================
    // 15. PUBLIC ADAPTER INTERFACE
    // ==============================================

    return Object.freeze({

        discoverPayments

    });

}


// ==================================================
// 16. MODULE EXPORTS
// ==================================================

module.exports = Object.freeze({

    MAX_DISCOVERED_PAYMENTS,

    DISCOVERY_OUTCOMES,

    validateDiscoveryProvider,

    validateDiscoveryOptions,

    validateDiscoveryContext,

    validatePaymentCollection,

    hasFinancialEvidence,

    classifyDiscoveredPayments,

    createRazorpayPaymentDiscoveryAdapter

});


// ==================================================
// END OF PAYMENT DISCOVERY ADAPTER
// ==================================================
