
"use strict";

// ==================================================
// THE PLANT PARK
// ATOMIC ORDER FULFILLMENT SERVICE
// ==================================================
// Internal service only.
// Do not expose directly as an API.
// ==================================================

const {
    isValidBigIntId
} = require("./inputValidation");

const {
    acquireCheckoutLock
} = require("./checkoutIdempotency");

const {
    runTransaction,
    lockOrder,
    serializeOrder
} = require("./orderLifecycle");

const {
    aggregateItems,
    lockInventory,
    consumeReservation,
    assertReservationConsistency
} = require("./inventoryReservation");

const {
    PaymentError,
    validateCustomerId,
    validateOrderId,
    isValidRazorpayOrderId,
    isValidRazorpayPaymentId,
    normalizeStoredAmountPaise,
    rupeesToPaise
} = require("./paymentValidation");

const {
    validateFinancialFence,
    lockFinancialFence,
    assertFinancialFenceIdentity,
    assertFinancialFenceActive
} = require("./paymentFinancialFence");

const {
    assertCompletedFinancialReplay
} = require("./paymentReplayState");


// ==================================================
// 1. ERROR HANDLING
// ==================================================

function reject(code, message) {

    throw new PaymentError(
        code,
        message,
        409
    );

}


function requireOne(result, code) {

    if (result.rows.length !== 1) {

        reject(
            code,
            "Fulfillment requires reconciliation."
        );

    }

    return result.rows[0];

}


// ==================================================
// 2. VALIDATE INTERNAL PAYMENT REFERENCE
// ==================================================

function validateInternalReference(reference) {

    if (
        !reference ||

        typeof reference !== "object" ||

        !isValidBigIntId(
            reference.attemptId
        ) ||

        !isValidBigIntId(
            reference.transactionId
        ) ||

        !isValidRazorpayPaymentId(
            reference.providerPaymentId
        )
    ) {

        reject(
            "INVALID_FULFILLMENT_REFERENCE",
            "Invalid internal payment reference."
        );

    }

    return {

        orderId:
            validateOrderId(
                reference.orderId
            ),

        attemptId:
            reference.attemptId,

        transactionId:
            reference.transactionId,

        providerPaymentId:
            reference.providerPaymentId

    };

}


// ==================================================
// 3. LOCK PAYMENT ATTEMPT
// ==================================================
// Lock the payment attempt after locking its order.
// ==================================================

async function lockAttempt(
    client,
    orderId,
    attemptId
) {

    const result = await client.query(
        `
        SELECT *

        FROM public.payment_attempts

        WHERE id = $1
          AND order_id = $2

        FOR UPDATE
        `,
        [
            attemptId,
            orderId
        ]
    );

    return requireOne(
        result,
        "PAYMENT_ATTEMPT_NOT_FOUND"
    );

}


// ==================================================
// 4. LOCK PAYMENT TRANSACTION
// ==================================================

async function lockPayment(
    client,
    attemptId,
    transactionId
) {

    const result = await client.query(
        `
        SELECT *

        FROM public.payment_transactions

        WHERE id = $1
          AND payment_attempt_id = $2

        FOR UPDATE
        `,
        [
            transactionId,
            attemptId
        ]
    );

    return requireOne(
        result,
        "PAYMENT_TRANSACTION_NOT_FOUND"
    );

}


// ==================================================
// 5. FIND EXISTING FULFILLMENT
// ==================================================

async function findFulfillment(
    client,
    orderId
) {

    const result = await client.query(
        `
        SELECT *

        FROM public.order_fulfillments

        WHERE order_id = $1
        `,
        [
            orderId
        ]
    );

    return result.rows[0] || null;

}


// ==================================================
// 6. VALIDATE PAYMENT BINDING
// ==================================================
// Validate monetary amount and provider identity.
// ==================================================

function assertPaymentBinding(
    order,
    attempt,
    payment,
    reference
) {

    const expectedAmount =
        rupeesToPaise(
            order.total_amount
        );

    if (

        normalizeStoredAmountPaise(
            attempt.amount_paise
        ) !== expectedAmount ||

        normalizeStoredAmountPaise(
            payment.amount_paise
        ) !== expectedAmount ||

        attempt.currency !== "INR" ||

        payment.currency !== "INR" ||

        !isValidRazorpayOrderId(
            attempt.razorpay_order_id
        ) ||

        payment.razorpay_payment_id !==
            reference.providerPaymentId ||

        (
            order.razorpay_order_id !== null &&

            order.razorpay_order_id !==
                attempt.razorpay_order_id
        ) ||

        (
            order.razorpay_payment_id !== null &&

            order.razorpay_payment_id !==
                payment.razorpay_payment_id
        )

    ) {

        reject(
            "PAYMENT_BINDING_MISMATCH",
            "Payment requires reconciliation."
        );

    }

    return expectedAmount;

}


// ==================================================
// 7. PREVENT COMPETING FINANCIAL PAYMENTS
// ==================================================

async function assertNoCompetingPayment(
    client,
    orderId,
    transactionId
) {

    const result = await client.query(
        `
        SELECT EXISTS (

            SELECT 1

            FROM public.payment_transactions pt

            JOIN public.payment_attempts pa
              ON pa.id = pt.payment_attempt_id

            WHERE pa.order_id = $1

              AND pt.id <> $2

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
        [
            orderId,
            transactionId
        ]
    );

    if (result.rows[0]?.found !== false) {

        reject(
            "COMPETING_PAYMENT",
            "Multiple payments require reconciliation."
        );

    }

}


// ==================================================
// 8. VALIDATE COMPLETED FULFILLMENT REPLAY
// ==================================================

function assertCompletedReplay(
    marker,
    order,
    attempt,
    payment,
    amount
) {

    // Preserve the existing validated monetary
    // amount supplied by assertPaymentBinding.

    if (
        normalizeStoredAmountPaise(
            marker.amount_paise
        ) !== amount
    ) {

        reject(
            "FULFILLMENT_STATE_CONFLICT",
            "Existing fulfillment requires reconciliation."
        );

    }


    // Centralized financial replay validation.
    //
    // Validates:
    //
    // - Captured and unrefunded payment.
    // - Supported post-payment order status.
    // - Completed payment attempt.
    // - Completed payment transaction.
    // - Consumed inventory reservation.
    // - Immutable fulfillment marker.
    // - Provider payment identity.
    // - Monetary and currency consistency.
    //
    // This assertion does not modify financial
    // records or perform another fulfillment.

    assertCompletedFinancialReplay({

        order,

        attempt,

        payment,

        marker

    });

}


// ==================================================
// 9. VALIDATE CAPTURE ELIGIBILITY
// ==================================================

function assertCaptureEligible(
    order,
    attempt,
    payment
) {

    if (

        order.status !== "pending" ||

        order.payment_status !== "pending" ||

        order.inventory_deducted !== false ||

        order.reservation_status !== "active" ||

        attempt.state !== "captured" ||

        payment.provider_status !== "captured" ||

        payment.processing_status !== "observed" ||

        ![0, "0"].includes(
            payment.amount_refunded_paise
        )

    ) {

        reject(
            "PAYMENT_NOT_FULFILLABLE",
            "Payment requires reconciliation."
        );

    }

}


// ==================================================
// 10. VALIDATE ACTIVE INVENTORY RESERVATION
// ==================================================

async function assertLiveReservation(
    client,
    orderId
) {

    const result = await client.query(
        `
        SELECT EXISTS (

            SELECT 1

            FROM public.orders

            WHERE id = $1

              AND reservation_status = 'active'

              AND reservation_expires_at >
                  clock_timestamp()

        ) AS valid
        `,
        [
            orderId
        ]
    );

    if (result.rows[0]?.valid !== true) {

        reject(
            "RESERVATION_EXPIRED",
            "Payment requires reservation reconciliation."
        );

    }

}


// ==================================================
// 11. LOAD TRUSTED ORDER ITEMS
// ==================================================
// Quantities originate from persisted order items.
// Never use quantities supplied by the customer.
// ==================================================

async function loadFulfillmentItems(
    client,
    orderId
) {

    const result = await client.query(
        `
        SELECT
            id,
            plant_id,
            quantity

        FROM public.order_items

        WHERE order_id = $1

        ORDER BY plant_id ASC, id ASC

        FOR UPDATE
        `,
        [
            orderId
        ]
    );

    return aggregateItems(
        result.rows
    );

}


// ==================================================
// 12. INSERT IMMUTABLE FULFILLMENT MARKER
// ==================================================

async function insertFulfillment(
    client,
    order,
    attempt,
    payment,
    amount
) {

    const result = await client.query(
        `
        INSERT INTO public.order_fulfillments (

            order_id,

            payment_attempt_id,

            payment_transaction_id,

            amount_paise,

            currency

        )

        VALUES (
            $1,
            $2,
            $3,
            $4,
            'INR'
        )

        RETURNING *
        `,
        [
            order.id,

            attempt.id,

            payment.id,

            amount
        ]
    );

    return requireOne(
        result,
        "FULFILLMENT_INSERT_FAILED"
    );

}


// ==================================================
// 13. COMPLETE PAYMENT TRANSACTION
// ==================================================

async function completePayment(
    client,
    paymentId
) {

    const result = await client.query(
        `
        UPDATE public.payment_transactions

        SET
            processing_status = 'completed',

            processed_at = clock_timestamp(),

            updated_at = clock_timestamp()

        WHERE id = $1

          AND provider_status = 'captured'

          AND processing_status = 'observed'

          AND amount_refunded_paise = 0

        RETURNING id
        `,
        [
            paymentId
        ]
    );

    requireOne(
        result,
        "PAYMENT_COMPLETION_FAILED"
    );

}


// ==================================================
// 14. COMPLETE PAYMENT ATTEMPT
// ==================================================

async function completeAttempt(
    client,
    attemptId
) {

    const result = await client.query(
        `
        UPDATE public.payment_attempts

        SET
            state = 'completed',

            last_error_code = NULL,

            updated_at = clock_timestamp()

        WHERE id = $1

          AND state = 'captured'

        RETURNING id
        `,
        [
            attemptId
        ]
    );

    requireOne(
        result,
        "ATTEMPT_COMPLETION_FAILED"
    );

}


// ==================================================
// 15. CONFIRM CUSTOMER ORDER
// ==================================================

async function confirmOrder(
    client,
    orderId,
    attempt,
    payment
) {

    const result = await client.query(
        `
        UPDATE public.orders

        SET
            status = 'confirmed',

            payment_status = 'paid',

            inventory_deducted = TRUE,

            reservation_status = 'consumed',

            razorpay_order_id = $2,

            razorpay_payment_id = $3

        WHERE id = $1

          AND status = 'pending'

          AND payment_status = 'pending'

          AND inventory_deducted = FALSE

          AND reservation_status = 'active'

          AND reservation_expires_at >
              clock_timestamp()

        RETURNING *
        `,
        [
            orderId,

            attempt.razorpay_order_id,

            payment.razorpay_payment_id
        ]
    );

    return requireOne(
        result,
        "ORDER_CONFIRMATION_FAILED"
    );

}


// ==================================================
// 16. ADJUST CUSTOMER SHOPPING CART
// ==================================================
// Subtract purchased quantities from current cart.
// Preserve unrelated plants and excess quantities.
// ==================================================

async function adjustCart(
    client,
    customerId,
    items
) {

    for (const item of items) {

        // Remove fully purchased cart quantities.

        await client.query(
            `
            DELETE FROM public.cart_items

            WHERE user_id = $1

              AND plant_id = $2

              AND quantity <= $3
            `,
            [
                customerId,

                item.plant_id,

                item.quantity
            ]
        );


        // Preserve quantities exceeding the
        // purchased order quantity.

        await client.query(
            `
            UPDATE public.cart_items

            SET quantity = quantity - $3

            WHERE user_id = $1

              AND plant_id = $2

              AND quantity > $3
            `,
            [
                customerId,

                item.plant_id,

                item.quantity
            ]
        );

    }

}


// ==================================================
// 17. MAIN ATOMIC FULFILLMENT SERVICE
// ==================================================
//
// IMPORTANT:
//
// - Reference must originate from trusted internal
//   payment verification or transaction services.
//
// - Never pass req.body directly.
//
// - Customer operations do not require a webhook
//   processing claim.
//
// - Webhook and recovery operations must supply a trusted
//   internal financial fence.
//
// - No external Razorpay network requests inside
//   this database transaction.
//
// ==================================================

async function fulfillOrder(
    pool,
    customerId,
    reference,
    financialFence = undefined
) {

    // ==============================================
    // A. VALIDATE CUSTOMER
    // ==============================================

    customerId =
        validateCustomerId(customerId);


    // ==============================================
    // B. VALIDATE PAYMENT REFERENCE
    // ==============================================

    const paymentReference =
        validateInternalReference(
            reference
        );


    // ==============================================
    // C. VALIDATE OPTIONAL FINANCIAL FENCE
    // ==============================================

    const fence =
        validateFinancialFence(financialFence);


    // ==============================================
    // D. BEGIN ATOMIC FINANCIAL TRANSACTION
    // ==============================================

    return runTransaction(

        pool,

        async client => {


            // --------------------------------------
            // D1. ACQUIRE FINANCIAL CLAIM LOCK
            // --------------------------------------
            //
            // Acquire this lock before all existing
            // financial locks.
            //
            // A superseded claim cannot authorize
            // fulfillment.
            // --------------------------------------

            const lockedFence =
                await lockFinancialFence(
                    client,
                    fence
                );


            // --------------------------------------
            // D2. SERIALIZE CUSTOMER OPERATIONS
            // --------------------------------------

            await acquireCheckoutLock(
                client,
                customerId
            );


            // --------------------------------------
            // D3. LOCK CUSTOMER-OWNED ORDER
            // --------------------------------------

            const order =
                await lockOrder(

                    client,

                    customerId,

                    paymentReference.orderId

                );


            // --------------------------------------
            // D4. LOCK PAYMENT ATTEMPT
            // --------------------------------------

            const attempt =
                await lockAttempt(

                    client,

                    order.id,

                    paymentReference.attemptId

                );


            // --------------------------------------
            // D5. LOCK PAYMENT TRANSACTION
            // --------------------------------------

            const payment =
                await lockPayment(

                    client,

                    attempt.id,

                    paymentReference.transactionId

                );


            // --------------------------------------
            // D6. VALIDATE PAYMENT IDENTITY
            // --------------------------------------

            const amount =
                assertPaymentBinding(

                    order,

                    attempt,

                    payment,

                    paymentReference

                );


            // --------------------------------------
            // D7. VALIDATE FINANCIAL CLAIM BINDING
            // --------------------------------------

            assertFinancialFenceIdentity({

                fence: lockedFence,

                expected: {

                    customerId,

                    orderId:
                        paymentReference.orderId,

                    attemptId:
                        paymentReference.attemptId,

                    providerOrderId:
                        attempt.razorpay_order_id,

                    providerPaymentId:
                        paymentReference.providerPaymentId

                },

                order,

                attempt,

                payment

            });


            // --------------------------------------
            // D8. CHECK COMPETING PAYMENTS
            // --------------------------------------

            await assertNoCompetingPayment(

                client,

                order.id,

                payment.id

            );


            // --------------------------------------
            // D9. FIND EXISTING FULFILLMENT
            // --------------------------------------

            const existing =
                await findFulfillment(

                    client,

                    order.id

                );


            // --------------------------------------
            // D10. HANDLE IDEMPOTENT REPLAY
            // --------------------------------------

            if (existing) {

                assertCompletedReplay(

                    existing,

                    order,

                    attempt,

                    payment,

                    amount

                );


                // Recheck claim ownership before
                // returning a completed replay.

                await assertFinancialFenceActive(client, lockedFence);


                return {

                    fulfilled: true,

                    replayed: true,

                    order:
                        serializeOrder(order)

                };

            }


            // --------------------------------------
            // D11. REVALIDATE CAPTURED EVIDENCE
            // --------------------------------------

            assertCaptureEligible(

                order,

                attempt,

                payment

            );


            // --------------------------------------
            // D12. VERIFY RESERVATION EXPIRY
            // --------------------------------------

            await assertLiveReservation(

                client,

                order.id

            );


            // --------------------------------------
            // D13. LOAD TRUSTED ORDER QUANTITIES
            // --------------------------------------

            const items =
                await loadFulfillmentItems(

                    client,

                    order.id

                );


            // --------------------------------------
            // D14. LOCK INVENTORY
            // --------------------------------------
            //
            // Existing inventory utility maintains
            // consistent inventory lock ordering.
            // --------------------------------------

            await lockInventory(

                client,

                items

            );


            // --------------------------------------
            // D15. VERIFY INVENTORY CONSISTENCY
            // --------------------------------------

            await assertReservationConsistency(

                client

            );


            // --------------------------------------
            // D16. CONSUME RESERVED INVENTORY
            // --------------------------------------

            await consumeReservation(

                client,

                items

            );


            // --------------------------------------
            // D17. INSERT FULFILLMENT MARKER
            // --------------------------------------

            await insertFulfillment(

                client,

                order,

                attempt,

                payment,

                amount

            );


            // --------------------------------------
            // D18. COMPLETE PAYMENT TRANSACTION
            // --------------------------------------

            await completePayment(

                client,

                payment.id

            );


            // --------------------------------------
            // D19. COMPLETE PAYMENT ATTEMPT
            // --------------------------------------

            await completeAttempt(

                client,

                attempt.id

            );


            // --------------------------------------
            // D20. CONFIRM CUSTOMER ORDER
            // --------------------------------------

            const confirmed =
                await confirmOrder(

                    client,

                    order.id,

                    attempt,

                    payment

                );


            // --------------------------------------
            // D21. ADJUST CUSTOMER SHOPPING CART
            // --------------------------------------

            await adjustCart(

                client,

                customerId,

                items

            );


            // --------------------------------------
            // D22. VERIFY FINAL INVENTORY STATE
            // --------------------------------------

            await assertReservationConsistency(

                client

            );


            // --------------------------------------
            // D23. FINAL WEBHOOK CLAIM CHECK
            // --------------------------------------
            //
            // Uses the same database transaction.
            //
            // If the claim is invalid or expired,
            // throw an error and roll back all
            // financial modifications.
            // --------------------------------------

            await assertFinancialFenceActive(client, lockedFence);


            // --------------------------------------
            // D24. RETURN SUCCESSFUL FULFILLMENT
            // --------------------------------------
            //
            // runTransaction commits automatically.
            //
            // Any thrown error before commit
            // triggers transaction rollback.
            // --------------------------------------

            return {

                fulfilled: true,

                replayed: false,

                order:
                    serializeOrder(
                        confirmed
                    )

            };

        }

    );

}


// ==================================================
// 18. PUBLIC EXPORTS
// ==================================================

module.exports = {

    fulfillOrder

};
