
import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";

import { getOrder } from "../services/api.js";

import {
    CHECKOUT_STATES,
    readCheckoutSession,
    clearCompletedCheckoutSession
} from "../services/checkoutSession.js";


// ======================================================
// THE PLANT PARK
// AUTHORITATIVE ORDER SUCCESS PAGE
// ======================================================


// ======================================================
// 1. CONFIGURATION
// ======================================================

const MAX_ORDER_ID = 2147483647;

const CHECKOUT_REQUEST_PREFIX =
    "tpp:checkout:request:v2:";


// ======================================================
// 2. ORDER OUTCOMES
// ======================================================

const ORDER_OUTCOMES = Object.freeze({

    CONFIRMED: "confirmed",

    PENDING: "pending",

    REVIEW_REQUIRED: "review_required"

});


// ======================================================
// 3. VALIDATE ORDER ID
// ======================================================

function parseOrderId(value) {

    if (
        typeof value !== "string" ||
        !/^[1-9][0-9]*$/.test(value)
    ) {

        return null;

    }

    const orderId = Number(value);

    if (
        !Number.isSafeInteger(orderId) ||
        orderId < 1 ||
        orderId > MAX_ORDER_ID
    ) {

        return null;

    }

    return orderId;

}


// ======================================================
// 4. CUSTOMER IDENTITY
// ======================================================

// Used only for browser storage isolation.
// Backend authentication remains authoritative.

function getCustomerId(token) {

    try {

        const encoded = token.split(".")[1];

        const base64 = encoded
            .replace(/-/g, "+")
            .replace(/_/g, "/");

        const padded = base64.padEnd(
            Math.ceil(base64.length / 4) * 4,
            "="
        );

        const payload = JSON.parse(atob(padded));

        const customerId = Number(payload.id);

        if (
            payload.type !== "customer" ||
            !Number.isSafeInteger(customerId) ||
            customerId < 1 ||
            customerId > MAX_ORDER_ID
        ) {

            return null;

        }

        return customerId;

    } catch {

        return null;

    }

}


// ======================================================
// 5. VALIDATE BACKEND ORDER RESPONSE
// ======================================================

function validateOrderResponse(
    response,
    expectedOrderId
) {

    const order = response?.order;

    if (
        !order ||
        typeof order !== "object" ||
        Array.isArray(order) ||
        order.id !== expectedOrderId ||
        typeof order.payment_status !== "string" ||
        typeof order.status !== "string"
    ) {

        throw new Error(
            "The server returned an invalid order response."
        );

    }

    return order;

}


// ======================================================
// 6. CLASSIFY AUTHORITATIVE ORDER STATUS
// ======================================================

function classifyOrder(order) {

    const paymentStatus =
        order.payment_status.toLowerCase();

    const orderStatus =
        order.status.toLowerCase();

    const inventoryDeducted =
        order.inventory_deducted === true;


    // Confirm success only when all three
    // financial conditions are satisfied.

    if (
        paymentStatus === "paid" &&
        orderStatus === "confirmed" &&
        inventoryDeducted
    ) {

        return ORDER_OUTCOMES.CONFIRMED;

    }


    // Never treat inconsistent financial
    // evidence as a successful order.

    if (
        orderStatus === "inventory_issue" ||
        orderStatus === "review_required" ||
        paymentStatus === "paid" ||
        inventoryDeducted ||
        orderStatus === "confirmed"
    ) {

        return ORDER_OUTCOMES.REVIEW_REQUIRED;

    }

    return ORDER_OUTCOMES.PENDING;

}


// ======================================================
// 7. FORMAT CURRENCY
// ======================================================

function formatMoney(value) {

    if (
        value === null ||
        value === undefined ||
        value === "" ||
        !Number.isFinite(Number(value)) ||
        Number(value) < 0
    ) {

        return "Unavailable";

    }

    return new Intl.NumberFormat("en-IN", {

        style: "currency",

        currency: "INR",

        minimumFractionDigits: 2,

        maximumFractionDigits: 2

    }).format(Number(value));

}


// ======================================================
// 8. SAFE COMPLETED SESSION CLEANUP
// ======================================================

// Cleanup requires both:
// 1. Authoritative backend confirmation.
// 2. Matching locally fulfilled V2 session.
//
// Never clear an unrelated or unresolved checkout.

function cleanupCompletedSession(
    customerId,
    order,
    token
) {

    if (
        localStorage.getItem("token") !== token ||
        classifyOrder(order) !==
            ORDER_OUTCOMES.CONFIRMED
    ) {

        return false;

    }

    const session = readCheckoutSession(customerId);

    if (
        session === null ||
        session.customerId !== customerId ||
        session.orderId !== order.id ||
        session.state !== CHECKOUT_STATES.FULFILLED
    ) {

        return false;

    }

    const requestStorageKey =

        CHECKOUT_REQUEST_PREFIX +

        customerId +

        ":" +

        session.idempotencyKey;


    // Remove the original shipping request only
    // for the matching completed checkout.

    sessionStorage.removeItem(requestStorageKey);

    return clearCompletedCheckoutSession(

        customerId,

        session.idempotencyKey

    );

}


// ======================================================
// 9. ORDER SUCCESS COMPONENT
// ======================================================

function OrderSuccess() {

    const { id } = useParams();

    const orderId = parseOrderId(id);

    const token = localStorage.getItem("token");

    const customerId = token
        ? getCustomerId(token)
        : null;

    const [result, setResult] = useState(null);

    const [refreshVersion, setRefreshVersion] =
        useState(0);


// ======================================================
// 10. AUTHORITATIVE ORDER RETRIEVAL
// ======================================================

    useEffect(() => {

        if (
            orderId === null ||
            !token ||
            customerId === null
        ) {

            return;

        }

        let cancelled = false;

        async function fetchOrder() {

            try {

                const response = await getOrder(

                    orderId,

                    token

                );

                if (cancelled) return;

                if (
                    localStorage.getItem("token") !== token
                ) {

                    throw new Error(
                        "Your login session has changed."
                    );

                }

                const order = validateOrderResponse(

                    response,

                    orderId

                );

                const outcome = classifyOrder(order);

                let cleanupWarning = "";


                // Cleanup failure must not change
                // the authoritative financial outcome.

                if (
                    outcome === ORDER_OUTCOMES.CONFIRMED
                ) {

                    try {

                        cleanupCompletedSession(

                            customerId,

                            order,

                            token

                        );

                    } catch {

                        cleanupWarning =
                            "Your order is confirmed, but the local checkout session could not be cleared.";

                    }

                }

                if (!cancelled) {

                    setResult({

                        orderId,

                        token,

                        refreshVersion,

                        order,

                        outcome,

                        error: "",

                        cleanupWarning

                    });

                }

            } catch (error) {

                if (!cancelled) {

                    setResult({

                        orderId,

                        token,

                        refreshVersion,

                        order: null,

                        outcome: null,

                        error:

                            error?.status === 401

                                ? "Please log in again to verify your order."

                                : error?.status === 404

                                    ? "The requested order could not be found."

                                    : "Unable to verify your order. Please check its status before making another payment.",

                        cleanupWarning: ""

                    });

                }

            }

        }

        void fetchOrder();

        return () => {

            cancelled = true;

        };

    }, [

        orderId,

        token,

        customerId,

        refreshVersion

    ]);


// ======================================================
// 11. MANUAL STATUS REFRESH
// ======================================================

    function refreshOrder() {

        setRefreshVersion(previous => previous + 1);

    }


// ======================================================
// 12. INVALID ORDER ID
// ======================================================

    if (orderId === null) {

        return (

            <section className="cart-page">

                <h1>Invalid Order ID</h1>

                <p>
                    The order ID in this URL is invalid.
                </p>

                <Link
                    to="/plants"
                    className="cart-button"
                >
                    Continue Shopping
                </Link>

            </section>

        );

    }


// ======================================================
// 13. AUTHENTICATION REQUIRED
// ======================================================

    if (!token || customerId === null) {

        return (

            <section className="cart-page">

                <h1>Login Required</h1>

                <p>
                    Please log in to verify your order.
                </p>

                <Link
                    to="/login"
                    className="cart-button"
                >
                    Log In
                </Link>

            </section>

        );

    }


// ======================================================
// 14. PREVENT STALE ORDER DISPLAY
// ======================================================

    const currentResult =

        result?.orderId === orderId &&

        result?.token === token &&

        result?.refreshVersion === refreshVersion

            ? result

            : null;


// ======================================================
// 15. LOADING STATE
// ======================================================

    if (currentResult === null) {

        return (

            <section
                className="cart-page"
                aria-busy="true"
            >

                <h1>Checking Your Order...</h1>

                <p role="status">
                    Please wait while we verify your order.
                </p>

            </section>

        );

    }


// ======================================================
// 16. VERIFICATION ERROR
// ======================================================

    if (
        currentResult.error ||
        !currentResult.order
    ) {

        return (

            <section className="cart-page">

                <h1>Unable to Verify Order</h1>

                <p role="alert">

                    {currentResult.error ||
                        "Order details are unavailable."}

                </p>

                <button

                    type="button"

                    className="cart-button"

                    onClick={refreshOrder}

                >

                    Check Order Status

                </button>

                <p>
                    Please do not make another payment
                    until your existing order is resolved.
                </p>

                <Link to="/contact">
                    Contact Support
                </Link>

            </section>

        );

    }


// ======================================================
// 17. RESOLVE DISPLAY OUTCOME
// ======================================================

    const order = currentResult.order;

    const isConfirmed =

        currentResult.outcome ===
            ORDER_OUTCOMES.CONFIRMED;

    const requiresReview =

        currentResult.outcome ===
            ORDER_OUTCOMES.REVIEW_REQUIRED;


// ======================================================
// 18. ORDER RESULT INTERFACE
// ======================================================

    return (

        <section className="cart-page">

            <h1>

                {isConfirmed

                    ? "Order Placed Successfully!"

                    : requiresReview

                        ? "Order Requires Attention"

                        : "Order Confirmation Pending"}

            </h1>

            <p>
                Your order number is #{order.id}.
            </p>

            <p>

                Total Amount:{" "}

                <strong>

                    {formatMoney(order.total_amount)}

                </strong>

            </p>

            <p>

                Payment Status:{" "}

                {order.payment_status}

            </p>

            <p>

                Order Status:{" "}

                {order.status}

            </p>


            {/* CONFIRMED ORDER */}

            {isConfirmed && (

                <>

                    <p role="status">

                        Your payment was successful,
                        and your order is confirmed.

                    </p>

                    {currentResult.cleanupWarning && (

                        <p role="alert">

                            {currentResult.cleanupWarning}

                        </p>

                    )}

                    <Link

                        to="/plants"

                        className="cart-button"

                    >

                        Continue Shopping

                    </Link>

                </>

            )}


            {/* MANUAL REVIEW */}

            {requiresReview && (

                <>

                    <p role="alert">

                        Your order requires further
                        verification. Please do not
                        attempt another payment.

                    </p>

                    <p>

                        Contact store support and
                        provide your order number.

                    </p>

                    <Link

                        to="/contact"

                        className="cart-button"

                    >

                        Contact Support

                    </Link>

                </>

            )}


            {/* PENDING ORDER */}

            {!isConfirmed && !requiresReview && (

                <>

                    <p role="status">

                        Your order exists, but payment
                        or confirmation is still pending.

                    </p>

                    <p>

                        Check the existing order before
                        attempting another payment.

                    </p>

                </>

            )}


            {/* READ-ONLY STATUS REFRESH */}

            {!isConfirmed && (

                <p>

                    <button

                        type="button"

                        className="cart-button"

                        onClick={refreshOrder}

                    >

                        Check Order Status

                    </button>

                </p>

            )}

        </section>

    );

}

export default OrderSuccess;


// ======================================================
// END OF ORDER SUCCESS PAGE
// ======================================================
