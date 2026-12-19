"use strict";

const {
    PaymentError,
    PAYMENT_CURRENCY,
    validateCustomerId,
    validateOrderId,
    isValidRazorpayOrderId,
    isValidRazorpayPaymentId,
    isValidAmountPaise,
    normalizeStoredAmountPaise,
    validateProviderPayment
} = require("./paymentValidation");

const {
    isPlainObject
} = require("./inputValidation");

const {
    validateAttemptId,
    lockPaymentAttempt
} = require("./paymentAttempts");

const {
    assertVerificationAttempt
} = require("./paymentVerificationContext");

const {
    runTransaction,
    lockOrder
} = require("./orderLifecycle");

const {
    validateFinancialFence,
    lockFinancialFence,
    assertFinancialFenceIdentity,
    assertFinancialFenceActive
} = require("./paymentFinancialFence");

const {
    findFulfillmentMarker,
    evaluateFinancialReplay
} = require("./paymentReplayState");


// ==================================================
// 1. VALIDATE INTERNAL VERIFICATION CONTEXT
// ==================================================

function validateRecordingContext(context) {

    if (!isPlainObject(context)) {

        throw new PaymentError(
            "INVALID_RECORDING_CONTEXT",
            "Payment verification context is invalid.",
            500
        );
    }

    const customerId =
        validateCustomerId(context.customerId);

    const orderId =
        validateOrderId(context.orderId);

    const attemptId =
        validateAttemptId(context.attemptId);

    if (
        !isValidRazorpayOrderId(
            context.providerOrderId
        ) ||
        !isValidRazorpayPaymentId(
            context.providerPaymentId
        ) ||
        !isValidAmountPaise(
            context.expectedAmountPaise
        ) ||
        context.currency !== PAYMENT_CURRENCY
    ) {

        throw new PaymentError(
            "INVALID_RECORDING_CONTEXT",
            "Payment verification context is invalid.",
            500
        );
    }

    return Object.freeze({

        customerId,

        orderId,

        attemptId,

        providerOrderId:
            context.providerOrderId,

        providerPaymentId:
            context.providerPaymentId,

        expectedAmountPaise:
            context.expectedAmountPaise,

        currency:
            PAYMENT_CURRENCY
    });
}


// ==================================================
// 2. BIND OBSERVATION TO VERIFIED CONTEXT
// ==================================================

function validateBoundObservation(
    context,
    observation
) {

    const payment =
        validateProviderPayment(observation);

    if (
        payment.id !== context.providerPaymentId ||
        payment.order_id !== context.providerOrderId
    ) {

        throw new PaymentError(
            "PAYMENT_IDENTITY_MISMATCH",
            "Payment identity could not be verified.",
            409
        );
    }

    return Object.freeze(payment);
}


// ==================================================
// 3. CLASSIFY FINANCIAL EVIDENCE
// ==================================================

function classifyObservation(
    payment,
    expectedAmount
) {

    if (!isValidAmountPaise(expectedAmount)) {

        throw new PaymentError(
            "INVALID_EXPECTED_PAYMENT",
            "Invalid expected payment amount.",
            500
        );
    }

    if (payment.amount !== expectedAmount) {

        return {
            eligible: false,
            review: true,
            reason: "PAYMENT_AMOUNT_MISMATCH"
        };
    }

    if (payment.currency !== PAYMENT_CURRENCY) {

        return {
            eligible: false,
            review: true,
            reason: "PAYMENT_CURRENCY_MISMATCH"
        };
    }

    if (
        payment.amount_refunded > 0 ||
        payment.status === "refunded"
    ) {

        return {
            eligible: false,
            review: true,
            reason: "PAYMENT_REFUND_DETECTED"
        };
    }

    if (
        payment.status === "captured" &&
        payment.captured === true
    ) {

        return {
            eligible: true,
            review: false,
            reason: "CAPTURE_OBSERVED"
        };
    }

    if (
        payment.status === "captured" ||
        payment.captured === true
    ) {

        return {
            eligible: false,
            review: true,
            reason: "INCONSISTENT_CAPTURE_STATUS"
        };
    }

    return {
        eligible: false,
        review: false,
        reason: "PAYMENT_NOT_CAPTURED"
    };
}


// ==================================================
// 4. LOCK EXISTING PAYMENT TRANSACTION
// ==================================================

async function findPaymentTransaction(
    client,
    paymentId
) {

    const result = await client.query(
        `
        SELECT *
        FROM public.payment_transactions
        WHERE razorpay_payment_id = $1
        FOR UPDATE
        `,
        [paymentId]
    );

    if (result.rows.length > 1) {

        throw new PaymentError(
            "DUPLICATE_PAYMENT_TRANSACTIONS",
            "Payment requires reconciliation.",
            500
        );
    }

    return result.rows[0] || null;
}


// ==================================================
// 5. PROTECT IMMUTABLE PAYMENT IDENTITY
// ==================================================

function assertTransactionIdentity(
    transaction,
    attemptId,
    payment
) {

    if (
        transaction.payment_attempt_id !== attemptId ||
        transaction.razorpay_payment_id !== payment.id ||
        normalizeStoredAmountPaise(
            transaction.amount_paise
        ) !== payment.amount ||
        transaction.currency !== payment.currency
    ) {

        throw new PaymentError(
            "PAYMENT_TRANSACTION_CONFLICT",
            "Payment requires reconciliation.",
            409
        );
    }

    return true;
}


// ==================================================
// 6. PREVENT FINANCIAL STATUS REGRESSION
// ==================================================

function mergeProviderEvidence(
    existing,
    payment
) {

    const previousRefund =
        Number(existing.amount_refunded_paise);

    if (
        !Number.isSafeInteger(previousRefund) ||
        previousRefund < 0 ||
        previousRefund > payment.amount
    ) {

        throw new PaymentError(
            "INVALID_STORED_REFUND",
            "Payment requires reconciliation.",
            500
        );
    }

    const previous =
        existing.provider_status;

    const incoming =
        payment.status;

    const allowedTransitions = {

        created: [
            "created",
            "authorized",
            "captured",
            "failed",
            "refunded"
        ],

        authorized: [
            "authorized",
            "captured",
            "failed",
            "refunded"
        ],

        captured: [
            "captured",
            "refunded"
        ],

        refunded: [
            "refunded"
        ],

        failed: [
            "failed"
        ]
    };

    const allowed =
        allowedTransitions[previous];

    if (!allowed) {

        throw new PaymentError(
            "INVALID_STORED_PAYMENT_STATUS",
            "Payment requires reconciliation.",
            500
        );
    }

    const conflict =
        !allowed.includes(incoming) ||
        payment.amount_refunded < previousRefund;

    return {

        providerStatus:
            conflict ? previous : incoming,

        amountRefunded:
            Math.max(
                previousRefund,
                payment.amount_refunded
            ),

        conflict
    };
}


// ==================================================
// 7. DETECT OTHER FINANCIAL PAYMENTS FOR ORDER
// ==================================================

async function hasOtherFinancialPayment(
    client,
    orderId,
    paymentId
) {

    const result = await client.query(
        `
        SELECT EXISTS (
            SELECT 1
            FROM public.payment_transactions pt
            JOIN public.payment_attempts pa
              ON pa.id = pt.payment_attempt_id
            WHERE pa.order_id = $1
              AND pt.razorpay_payment_id <> $2
              AND (
                  pt.provider_status IN (
                      'captured',
                      'refunded'
                  )
                  OR pt.amount_refunded_paise > 0
                  OR pt.processing_status IN (
                      'completed',
                      'refund_pending',
                      'refunded'
                  )
              )
        ) AS found
        `,
        [orderId, paymentId]
    );

    return result.rows[0].found === true;
}


// ==================================================
// 8. CHECK CURRENT RESERVATION
// ==================================================

async function hasLiveReservation(
    client,
    orderId
) {

    const result = await client.query(
        `
        SELECT EXISTS (
            SELECT 1
            FROM public.orders
            WHERE id = $1
              AND status = 'pending'
              AND payment_status = 'pending'
              AND inventory_deducted = FALSE
              AND reservation_status = 'active'
              AND reservation_expires_at >
                  clock_timestamp()
        ) AS valid
        `,
        [orderId]
    );

    return result.rows[0].valid === true;
}


// ==================================================
// 9. INSERT DURABLE PAYMENT OBSERVATION
// ==================================================

async function insertPaymentTransaction(
    client,
    attemptId,
    payment,
    processingStatus
) {

    const result = await client.query(
        `
        INSERT INTO public.payment_transactions (
            payment_attempt_id,
            razorpay_payment_id,
            amount_paise,
            currency,
            provider_status,
            processing_status,
            amount_refunded_paise
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7)
        ON CONFLICT (razorpay_payment_id)
        DO NOTHING
        RETURNING *
        `,
        [
            attemptId,
            payment.id,
            payment.amount,
            payment.currency,
            payment.status,
            processingStatus,
            payment.amount_refunded
        ]
    );

    if (result.rows.length === 1) {

        return {
            inserted: true,
            transaction: result.rows[0]
        };
    }

    const existing =
        await findPaymentTransaction(
            client,
            payment.id
        );

    if (!existing) {

        throw new PaymentError(
            "PAYMENT_RECORDING_CONFLICT",
            "Payment requires reconciliation.",
            409
        );
    }

    return {
        inserted: false,
        transaction: existing
    };
}


// ==================================================
// 10. UPDATE EXISTING OBSERVATION
// ==================================================

async function updatePaymentTransaction(
    client,
    existing,
    evidence,
    processingStatus
) {

    // Never erase a completed/refunded marker.
    // Never silently clear an existing review.

    const preservedStates = [

        "completed",

        "refunded",

        "refund_pending",

        "review_required"
    ];

    const nextStatus =
        preservedStates.includes(
            existing.processing_status
        )

        ? existing.processing_status

        : processingStatus;

    const result = await client.query(
        `
        UPDATE public.payment_transactions
        SET provider_status = $1,
            amount_refunded_paise = $2,
            processing_status = $3,
            verified_at = clock_timestamp(),
            updated_at = clock_timestamp()
        WHERE id = $4
        RETURNING *
        `,
        [
            evidence.providerStatus,
            evidence.amountRefunded,
            nextStatus,
            existing.id
        ]
    );

    if (result.rows.length !== 1) {

        throw new PaymentError(
            "PAYMENT_UPDATE_FAILED",
            "Payment requires reconciliation.",
            500
        );
    }

    return result.rows[0];
}


// ==================================================
// 11. UPDATE ATTEMPT WITHOUT DOWNGRADING FINAL STATE
// ==================================================
async function updateAttemptEvidence(
    client,
    attempt,
    eligible,
    review,
    reason
) {

    // Closed attempts remain immutable.

    if (attempt.state === "closed") {
        return attempt.state;
    }

    let nextState = attempt.state;
    let nextErrorCode = review ? reason : null;

    // ==================================================
    // F122: DURABLE POST-FULFILLMENT REVIEW
    // ==================================================

    if (attempt.state === "completed") {

        // Ordinary completed replays must not modify
        // completed financial history.

        if (!review) {
            return attempt.state;
        }

        // Preserve an existing persistent review marker.

        if (
            typeof attempt.last_error_code === "string" &&
            attempt.last_error_code.startsWith(
                "POST_FULFILLMENT_REVIEW_"
            )
        ) {
            return attempt.state;
        }

        // Record the review requirement without
        // changing the completed attempt state.

        nextErrorCode =
            "POST_FULFILLMENT_REVIEW_REQUIRED";

    } else {

        if (review) {

            nextState = "review_required";

        } else if (
            eligible &&
            attempt.state === "awaiting_payment"
        ) {

            nextState = "captured";
        }

        if (nextState === attempt.state) {

            return nextState;
        }
    }

    const result = await client.query(
        `
        UPDATE public.payment_attempts
        SET state = $1,
            last_error_code = $2,
            updated_at = clock_timestamp()
        WHERE id = $3
          AND state = $4
        RETURNING state
        `,
        [
            nextState,
            nextErrorCode,
            attempt.id,
            attempt.state
        ]
    );

    if (result.rows.length !== 1) {

        throw new PaymentError(
            "PAYMENT_ATTEMPT_UPDATE_FAILED",
            "Payment requires reconciliation.",
            500
        );
    }

    return result.rows[0].state;
}
// ==================================================
// 12. RECORD VERIFIED PAYMENT EVIDENCE
// ==================================================

async function recordPaymentObservation(
    pool,
    verificationContext,
    observation,
    financialFence = undefined
) {

    if (
        !pool ||
        typeof pool.connect !== "function"
    ) {

        throw new PaymentError(
            "INVALID_PAYMENT_DATABASE",
            "Payment recording is unavailable.",
            500
        );
    }

    const context =
        validateRecordingContext(
            verificationContext
        );

    const payment =
        validateBoundObservation(
            context,
            observation
        );

    // Customer verification does not require
    // a webhook processing claim.
    //
    // Webhook and recovery callers must provide a trusted
    // internal claim reference.

    const fence =
        validateFinancialFence(financialFence);

    return runTransaction(
        pool,
        async client => {

            // Fenced financial operations must acquire
            // the processing claim lock before financial locks.

            const lockedFence =
                await lockFinancialFence(
                    client,
                    fence
                );

            // Lock order first, then attempt.
            // Never call Razorpay inside this transaction.

            const order = await lockOrder(
                client,
                context.customerId,
                context.orderId
            );

            const attempt =
                await lockPaymentAttempt(
                    client,
                    context.orderId,
                    context.attemptId
                );

            assertFinancialFenceIdentity({

                fence: lockedFence,

                expected: context,

                order,

                attempt,

                payment

            });


            const expectedAmount =
                assertVerificationAttempt(
                    order,
                    attempt
                );

            if (
                attempt.razorpay_order_id !==
                    context.providerOrderId ||
                expectedAmount !==
                    context.expectedAmountPaise
            ) {

                throw new PaymentError(
                    "PAYMENT_CONTEXT_CHANGED",
                    "Payment requires reconciliation.",
                    409
                );
            }

            let decision =
                classifyObservation(
                    payment,
                    expectedAmount
                );

            let existing =
                await findPaymentTransaction(
                    client,
                    payment.id
                );

            if (existing) {

                assertTransactionIdentity(
                    existing,
                    attempt.id,
                    payment
                );
            }

            // Load the immutable fulfillment marker
            // while holding the customer order lock.

            const fulfillmentMarker =
                await findFulfillmentMarker(
                    client,
                    order.id
                );

            const replayState =
                evaluateFinancialReplay({

                    order,

                    attempt,

                    payment: existing,

                    marker: fulfillmentMarker

                });

            const completedReplay =
                replayState.alreadyCompleted;

            // Partial or inconsistent completion
            // evidence must not authorize fulfillment.

            if (replayState.reviewRequired) {

                decision = {

                    eligible: false,

                    review: true,

                    reason: decision.review
                        ? decision.reason
                        : replayState.reason

                };

            }

            if (decision.eligible) {

                const otherPayment =
                    await hasOtherFinancialPayment(
                        client,
                        order.id,
                        payment.id
                    );

                if (otherPayment) {

                    decision = {
                        eligible: false,
                        review: true,
                        reason: "MULTIPLE_ORDER_PAYMENTS"
                    };

                } else if (completedReplay) {

                    decision = {
                        eligible: false,
                        review: false,
                        reason: "ALREADY_COMPLETED"
                    };

                } else if (
                    ![
                        "awaiting_payment",
                        "captured"
                    ].includes(attempt.state)
                ) {

                    decision = {
                        eligible: false,
                        review: true,
                        reason: "ATTEMPT_REQUIRES_REVIEW"
                    };

                } else if (
                    !(await hasLiveReservation(
                        client,
                        order.id
                    ))
                ) {

                    decision = {
                        eligible: false,
                        review: true,
                        reason: "RESERVATION_NOT_FULFILLABLE"
                    };
                }
            }

            let inserted = false;

            if (!existing) {

                const result =
                    await insertPaymentTransaction(

                        client,

                        attempt.id,

                        payment,

                        decision.review
                            ? "review_required"
                            : "observed"
                    );

                inserted = result.inserted;
                existing = result.transaction;
            }

            assertTransactionIdentity(
                existing,
                attempt.id,
                payment
            );

            const evidence =
                mergeProviderEvidence(
                    existing,
                    payment
                );

            if (evidence.conflict) {

                decision = {
                    eligible: false,
                    review: true,
                    reason: "PROVIDER_EVIDENCE_CONFLICT"
                };
            }

            if (
                existing.processing_status ===
                    "review_required" ||
                existing.processing_status ===
                    "refund_pending" ||
                existing.processing_status ===
                    "refunded"
            ) {

                decision = {
                    eligible: false,
                    review: true,
                    reason: decision.review
                        ? decision.reason
                        : "TRANSACTION_REQUIRES_REVIEW"
                };
            }

            if (
                existing.processing_status ===
                    "completed" &&
                !completedReplay &&
                !decision.review
            ) {

                decision = {
                    eligible: false,
                    review: true,
                    reason: "FULFILLMENT_STATE_CONFLICT"
                };
            }

            let transaction = existing;

            if (!inserted) {

                transaction =
                    await updatePaymentTransaction(

                        client,

                        existing,

                        evidence,

                        decision.review
                            ? "review_required"
                            : "observed"
                    );
            }

            const attemptState =
                await updateAttemptEvidence(

                    client,

                    attempt,

                    decision.eligible,

                    decision.review,

                    decision.reason
                );

            // Recheck the financial processing lease using
            // the same financial transaction client.
            //
            // Failure triggers transaction rollback.

            await assertFinancialFenceActive(
                client,
                lockedFence
            );

            // This is an internal result.
            // It is NOT proof of completed fulfillment.

            return Object.freeze({

                orderId:
                    order.id,

                attemptId:
                    attempt.id,

                transactionId:
                    transaction.id,

                providerPaymentId:
                    payment.id,

                providerStatus:
                    transaction.provider_status,

                processingStatus:
                    transaction.processing_status,

                attemptState,

                inserted,

                replayed:
                    !inserted,

                fulfillmentCandidate:
                    decision.eligible &&
                    attemptState === "captured" &&
                    transaction.processing_status ===
                        "observed",

                reviewRequired:
                    decision.review,

                alreadyCompleted:
                    completedReplay &&
                    !decision.review &&
                    decision.reason ===
                        "ALREADY_COMPLETED",

                reason:
                    decision.reason
            });
        }
    );
}


// ==================================================
// 13. PUBLIC EXPORTS
// ==================================================

module.exports = {

    validateRecordingContext,

    validateBoundObservation,

    classifyObservation,

    findPaymentTransaction,

    assertTransactionIdentity,

    mergeProviderEvidence,

    hasOtherFinancialPayment,

    hasLiveReservation,

    insertPaymentTransaction,

    updatePaymentTransaction,

    updateAttemptEvidence,

    recordPaymentObservation
};
