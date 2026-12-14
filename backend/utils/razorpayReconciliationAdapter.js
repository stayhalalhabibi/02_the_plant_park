
"use strict";

const {
    PaymentError,
    PAYMENT_CURRENCY,
    normalizeStoredAmountPaise,
    isValidReceipt,
    isValidRazorpayOrderId,
    validateProviderOrder
} = require("./paymentValidation");

const {
    validateAttemptId
} = require("./paymentAttempts");

const {
    isPlainObject
} = require("./inputValidation");

const {
    validateFetchTimeout,
    waitForPaymentFetch
} = require("./razorpayPaymentAdapter");


// ==================================================
// 1. CONFIGURATION
// ==================================================

const DEFAULT_RECONCILIATION_TIMEOUT_MS = 15000;

const SEARCH_PAGE_SIZE = 100;

const MAX_SEARCH_PAGES = 5;


// ==================================================
// 2. SANITIZED ERROR
// ==================================================

class ProviderReconciliationError extends PaymentError {

    constructor() {

        super(
            "PROVIDER_RECONCILIATION_UNAVAILABLE",
            "Payment reconciliation is temporarily unavailable.",
            503
        );

        this.name = "ProviderReconciliationError";
    }
}


// ==================================================
// 3. VALIDATE PROVIDER CLIENT
// ==================================================

function validateReconciliationClient(client) {

    if (
        !client ||
        !client.orders ||
        typeof client.orders.all !== "function" ||
        typeof client.orders.fetch !== "function"
    ) {

        throw new PaymentError(
            "INVALID_RECONCILIATION_CLIENT",
            "Payment reconciliation is unavailable.",
            500
        );
    }

    return client;
}


// ==================================================
// 4. VALIDATE STORED ATTEMPT
// ==================================================

function buildReconciliationContext(attempt) {

    if (!isPlainObject(attempt)) {

        throw new PaymentError(
            "INVALID_RECONCILIATION_ATTEMPT",
            "Invalid stored payment attempt.",
            500
        );
    }

    validateAttemptId(attempt.id);

    if (
        !["creating", "creation_unknown"]
            .includes(attempt.state) ||
        attempt.razorpay_order_id !== null
    ) {

        throw new PaymentError(
            "ATTEMPT_NOT_RECONCILABLE",
            "Payment attempt requires a different recovery procedure.",
            409
        );
    }

    if (
        attempt.currency !== PAYMENT_CURRENCY ||
        !isValidReceipt(attempt.receipt)
    ) {

        throw new PaymentError(
            "INVALID_RECONCILIATION_CONTEXT",
            "Invalid stored payment configuration.",
            500
        );
    }

    return Object.freeze({

        attemptId: attempt.id,

        receipt: attempt.receipt,

        amount: normalizeStoredAmountPaise(
            attempt.amount_paise
        ),

        currency: PAYMENT_CURRENCY
    });
}


// ==================================================
// 5. VALIDATE COLLECTION RESPONSE
// ==================================================

function validateOrderCollection(response) {

    if (
        !isPlainObject(response) ||
        response.entity !== "collection" ||
        !Number.isSafeInteger(response.count) ||
        response.count < 0 ||
        !Array.isArray(response.items) ||
        response.count !== response.items.length ||
        response.items.length > SEARCH_PAGE_SIZE
    ) {

        throw new ProviderReconciliationError();
    }

    return response.items;
}


// ==================================================
// 6. VALIDATE PROVIDER ORDER EVIDENCE
// ==================================================

function validateOrderEvidence(order, context) {

    const validated = validateProviderOrder(
        order,
        {
            amount: context.amount,
            receipt: context.receipt
        }
    );

    if (
        validated.currency !== context.currency ||
        (
            Object.hasOwn(order, "partial_payment") &&
            order.partial_payment !== false
        )
    ) {

        throw new ProviderReconciliationError();
    }

    return Object.freeze({

        entity: "order",

        id: validated.id,

        amount: validated.amount,

        currency: validated.currency,

        receipt: validated.receipt,

        status: validated.status
    });
}


// ==================================================
// 7. CREATE READ-ONLY RECONCILIATION ADAPTER
// ==================================================

function createRazorpayReconciliationAdapter(
    providerClient,
    options = {}
) {

    validateReconciliationClient(providerClient);

    if (
        !isPlainObject(options) ||
        Reflect.ownKeys(options).some(
            key => key !== "timeoutMs"
        )
    ) {

        throw new PaymentError(
            "INVALID_RECONCILIATION_OPTIONS",
            "Invalid reconciliation configuration.",
            500
        );
    }

    const timeoutMs = validateFetchTimeout(

        options.timeoutMs === undefined

            ? DEFAULT_RECONCILIATION_TIMEOUT_MS

            : options.timeoutMs
    );


    // ==============================================
    // 8. SAFE PROVIDER REQUEST
    // ==============================================

    async function readProvider(operation) {

        try {

            return await waitForPaymentFetch(
                operation,
                timeoutMs
            );

        } catch {

            throw new ProviderReconciliationError();
        }
    }


    // ==============================================
    // 9. DISCOVER ORDER BY STORED RECEIPT
    // ==============================================

    async function discoverOrder(attempt) {

        const context =
            buildReconciliationContext(attempt);

        const seenIds = new Set();

        let candidate = null;

        let searchComplete = false;

        for (
            let page = 0;
            page < MAX_SEARCH_PAGES;
            page++
        ) {

            const response = await readProvider(
                () => providerClient.orders.all({

                    receipt: context.receipt,

                    count: SEARCH_PAGE_SIZE,

                    skip: page * SEARCH_PAGE_SIZE
                })
            );

            const items =
                validateOrderCollection(response);

            for (const item of items) {

                if (
                    !isPlainObject(item) ||
                    item.entity !== "order" ||
                    !isValidRazorpayOrderId(item.id) ||
                    !isValidReceipt(item.receipt)
                ) {

                    throw new ProviderReconciliationError();
                }

                // Duplicate pages or unstable results
                // must not authorize reconciliation.

                if (seenIds.has(item.id)) {

                    return Object.freeze({

                        outcome: "search_incomplete",

                        attemptId: context.attemptId
                    });
                }

                seenIds.add(item.id);

                // Require exact receipt equality.

                if (item.receipt !== context.receipt) {
                    continue;
                }

                if (candidate !== null) {

                    return Object.freeze({

                        outcome: "ambiguous",

                        attemptId: context.attemptId
                    });
                }

                candidate = item;
            }

            if (items.length < SEARCH_PAGE_SIZE) {

                searchComplete = true;

                break;
            }
        }


        // ==========================================
        // 10. INCOMPLETE SEARCH
        // ==========================================

        if (!searchComplete) {

            return Object.freeze({

                outcome: "search_incomplete",

                attemptId: context.attemptId
            });
        }


        // ==========================================
        // 11. NO MATCH IS NOT PROOF OF ABSENCE
        // ==========================================

        if (candidate === null) {

            return Object.freeze({

                outcome: "not_found",

                attemptId: context.attemptId
            });
        }


        // ==========================================
        // 12. VERIFY DISCOVERED ORDER
        // ==========================================

        try {

            validateOrderEvidence(
                candidate,
                context
            );

        } catch {

            return Object.freeze({

                outcome: "conflict",

                attemptId: context.attemptId
            });
        }

        const fetched = await readProvider(

            () => providerClient.orders.fetch(
                candidate.id
            )
        );

        let verified;

        try {

            verified = validateOrderEvidence(
                fetched,
                context
            );

            if (verified.id !== candidate.id) {

                throw new ProviderReconciliationError();
            }

        } catch {

            return Object.freeze({

                outcome: "conflict",

                attemptId: context.attemptId
            });
        }


        // ==========================================
        // 13. RETURN VERIFIED OBSERVATION ONLY
        // ==========================================

        return Object.freeze({

            outcome: "matched",

            attemptId: context.attemptId,

            order: verified
        });
    }


    // ==============================================
    // 14. PUBLIC INTERFACE
    // ==============================================

    return Object.freeze({

        discoverOrder
    });
}


// ==================================================
// 15. EXPORTS
// ==================================================

module.exports = {

    DEFAULT_RECONCILIATION_TIMEOUT_MS,

    SEARCH_PAGE_SIZE,

    MAX_SEARCH_PAGES,

    ProviderReconciliationError,

    validateReconciliationClient,

    buildReconciliationContext,

    validateOrderCollection,

    validateOrderEvidence,

    createRazorpayReconciliationAdapter
};
