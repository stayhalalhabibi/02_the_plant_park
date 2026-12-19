
import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";

import {
    getCart,
    getCartPricing,
    getOrder,
    createCheckoutOrder,
    createRazorpayOrder,
    verifyPayment
} from "../services/api.js";

import {
    CHECKOUT_STATES,
    readCheckoutSession,
    getOrCreateCheckoutSession,
    updateCheckoutSession,
    attachCheckoutOrder
} from "../services/checkoutSession.js";

import {
    RECOVERY_OUTCOMES,
    recoverCheckoutStatus,
    requestPaymentReconciliation
} from "../services/paymentRecovery.js";


// ======================================================
// 1. CONFIGURATION
// ======================================================

const RAZORPAY_SCRIPT =
    "https://checkout.razorpay.com/v1/checkout.js";

const CHECKOUT_REQUEST_PREFIX =
    "tpp:checkout:request:v2:";

let razorpayScriptPromise = null;


// ======================================================
// 2. CUSTOMER IDENTITY
// ======================================================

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

        const id = Number(payload.id);

        return (
            payload.type === "customer" &&
            Number.isSafeInteger(id) &&
            id > 0 &&
            id <= 2147483647
        ) ? id : null;

    } catch {

        return null;

    }

}


// ======================================================
// 3. RAZORPAY SCRIPT LOADER
// ======================================================

function loadRazorpayScript() {

    if (window.Razorpay) {

        return Promise.resolve(true);

    }

    if (razorpayScriptPromise) {

        return razorpayScriptPromise;

    }

    razorpayScriptPromise = new Promise(resolve => {

        const script = document.createElement("script");

        let completed = false;

        function finish(success) {

            if (completed) return;

            completed = true;

            clearTimeout(timeout);

            if (!success) {

                script.remove();

            }

            resolve(success);

        }

        const timeout = setTimeout(
            () => finish(false),
            15000
        );

        script.src = RAZORPAY_SCRIPT;

        script.async = true;

        script.onload = () => finish(
            typeof window.Razorpay === "function"
        );

        script.onerror = () => finish(false);

        document.body.appendChild(script);

    }).finally(() => {

        razorpayScriptPromise = null;

    });

    return razorpayScriptPromise;

}


// ======================================================
// 4. PRESERVE ORIGINAL CHECKOUT REQUEST
// ======================================================

function getRequestStorageKey(session) {

    return (
        CHECKOUT_REQUEST_PREFIX +
        session.customerId +
        ":" +
        session.idempotencyKey
    );

}


function persistOriginalRequest(session, address) {

    const key = getRequestStorageKey(session);

    const request = {

        customerId: session.customerId,

        idempotencyKey: session.idempotencyKey,

        shipping_address: address

    };

    const serialized = JSON.stringify(request);

    const existing = sessionStorage.getItem(key);

    if (existing !== null && existing !== serialized) {

        throw new Error(
            "The original checkout request cannot be changed."
        );

    }

    sessionStorage.setItem(key, serialized);

    if (sessionStorage.getItem(key) !== serialized) {

        throw new Error(
            "Unable to preserve the original checkout request."
        );

    }

    return request;

}


function readOriginalRequest(session) {

    const raw = sessionStorage.getItem(
        getRequestStorageKey(session)
    );

    if (raw === null) {

        throw new Error(
            "The original checkout request is unavailable. Contact support before placing another order."
        );

    }

    const request = JSON.parse(raw);

    if (
        request.customerId !== session.customerId ||
        request.idempotencyKey !== session.idempotencyKey ||
        typeof request.shipping_address !== "string" ||
        request.shipping_address.trim().length < 10
    ) {

        throw new Error(
            "The original checkout request requires inspection."
        );

    }

    return request;

}


// ======================================================
// 5. RESPONSE VALIDATION
// ======================================================

function validateOrderResponse(response) {

    const order = response?.order;

    if (
        !order ||
        !Number.isSafeInteger(order.id) ||
        order.id < 1 ||
        order.id > 2147483647
    ) {

        throw new Error(
            "The server did not return a valid order."
        );

    }

    return order;

}


function validatePaymentOrder(response, orderId) {

    const order = response?.order;

    if (
        !order ||
        order.id !== orderId ||
        order.currency !== "INR" ||
        !Number.isSafeInteger(order.amount) ||
        order.amount < 1 ||
        order.amount > 9999999999 ||
        typeof order.razorpay_order_id !== "string" ||
        !/^order_[A-Za-z0-9]+$/.test(
            order.razorpay_order_id
        )
    ) {

        throw new Error(
            "Payment order identity could not be confirmed."
        );

    }

    return order;

}


// ======================================================
// 6. DISPLAY HELPERS
// ======================================================

function formatMoney(value) {

    if (
        value === null ||
        value === undefined ||
        !Number.isFinite(Number(value))
    ) {

        return "Unavailable";

    }

    return new Intl.NumberFormat("en-IN", {

        style: "currency",

        currency: "INR"

    }).format(Number(value));

}


// ======================================================
// 7. CHECKOUT COMPONENT
// ======================================================

function CheckoutV2() {

    const navigate = useNavigate();

    const token = localStorage.getItem("token");

    const customerId = token
        ? getCustomerId(token)
        : null;

    const [cartItems, setCartItems] = useState([]);

    const [pricing, setPricing] = useState(null);

    const [address, setAddress] = useState("");

    const [session, setSession] = useState(null);

    const [recovery, setRecovery] = useState(null);

    const [loading, setLoading] = useState(true);

    const [busy, setBusy] = useState(false);

    const [paymentOpen, setPaymentOpen] = useState(false);

    const [blocked, setBlocked] = useState(false);

    const [error, setError] = useState("");

    const [message, setMessage] = useState("");

    const operationLock = useRef(false);

    const mounted = useRef(false);


// ======================================================
// 8. COMPONENT LIFECYCLE
// ======================================================

    useEffect(() => {

        mounted.current = true;

        return () => {

            mounted.current = false;

        };

    }, []);


// ======================================================
// 9. LOAD EXISTING CHECKOUT
// ======================================================

    useEffect(() => {

        let cancelled = false;

        async function initialize() {

            if (!token || !customerId) {

                setLoading(false);

                return;

            }

            try {

                const existing = readCheckoutSession(
                    customerId
                );

                if (cancelled) return;

                setSession(existing);

                // Do not silently replace legacy pending orders.

                const legacyOrder = sessionStorage.getItem(
                    `plantParkPendingOrderId:${customerId}`
                );

                if (legacyOrder !== null) {

                    setBlocked(true);

                    setError(
                        "An earlier checkout exists. Resolve that order before using the new checkout."
                    );

                    return;

                }

                if (existing) {

                    if (existing.orderId !== null) {

                        const response = await getOrder(
                            existing.orderId,
                            token
                        );

                        const order = validateOrderResponse(
                            response
                        );

                        if (order.id !== existing.orderId) {

                            throw new Error(
                                "Existing order identity mismatch."
                            );

                        }

                        if (cancelled) return;

                        setPricing(order);

                        setAddress(
                            order.shipping_address || ""
                        );

                        setCartItems(
                            Array.isArray(response.items)
                                ? response.items
                                : []
                        );

                        const result =
                            await recoverCheckoutStatus(
                                customerId,
                                token
                            );

                        if (cancelled) return;

                        setRecovery(result);

                        setSession(
                            readCheckoutSession(customerId)
                        );

                        if (result.fulfilled) {

                            navigate(
                                `/order-success/${result.orderId}`,
                                { replace: true }
                            );

                            return;

                        }

                        setMessage(result.message);

                    } else {

                        const request = readOriginalRequest(
                            existing
                        );

                        setAddress(
                            request.shipping_address
                        );

                        setMessage(
                            "An existing checkout must be resolved using its original request."
                        );

                    }

                    return;

                }

                const [cart, preview] = await Promise.all([

                    getCart(token),

                    getCartPricing(token)

                ]);

                if (cancelled) return;

                setCartItems(
                    Array.isArray(cart)
                        ? cart
                        : cart?.items || []
                );

                setPricing(preview?.pricing || null);

            } catch {

                if (!cancelled) {

                    setBlocked(true);

                    setError(
                        "Checkout could not be safely initialized. Check your existing orders before continuing."
                    );

                }

            } finally {

                if (!cancelled) {

                    setLoading(false);

                }

            }

        }

        initialize();

        return () => {

            cancelled = true;

        };

    }, [token, customerId, navigate]);


// ======================================================
// 10. SESSION SYNCHRONIZATION
// ======================================================

    function syncSession() {

        const current = readCheckoutSession(
            customerId
        );

        if (mounted.current) {

            setSession(current);

        }

        return current;

    }


    function assertCurrentSession(expected) {

        const current = readCheckoutSession(
            customerId
        );

        if (
            localStorage.getItem("token") !== token ||
            !current ||
            current.idempotencyKey !==
                expected.idempotencyKey ||
            current.orderId !== expected.orderId
        ) {

            throw new Error(
                "Checkout identity changed."
            );

        }

        return current;

    }


// ======================================================
// 11. PRESERVE UNCERTAIN OUTCOME
// ======================================================

    function preserveUncertainSession(expected) {

        if (!expected) return;

        const current = assertCurrentSession(expected);

        if ([

            CHECKOUT_STATES.PREPARED,

            CHECKOUT_STATES.REVIEW_REQUIRED,

            CHECKOUT_STATES.FULFILLED

        ].includes(current.state)) {

            return;

        }

        updateCheckoutSession(

            customerId,

            current.idempotencyKey,

            CHECKOUT_STATES.RECOVERY_REQUIRED

        );

        syncSession();

    }


// ======================================================
// 12. APPLY RECOVERY RESULT
// ======================================================

    function applyRecoveryResult(result) {

        if (!mounted.current) return;

        setRecovery(result);

        setMessage(result.message);

        syncSession();

        if (
            result.fulfilled &&
            Number.isSafeInteger(result.orderId)
        ) {

            navigate(
                `/order-success/${result.orderId}`,
                { replace: true }
            );

        }

    }


// ======================================================
// 13. CHECK EXISTING PAYMENT
// ======================================================

    async function handleRecovery(reconcile = false) {

        if (
            operationLock.current ||
            paymentOpen ||
            !customerId
        ) {

            return;

        }

        operationLock.current = true;

        setBusy(true);

        setError("");

        try {

            const result = reconcile

                ? await requestPaymentReconciliation(
                    customerId,
                    token
                )

                : await recoverCheckoutStatus(
                    customerId,
                    token
                );

            applyRecoveryResult(result);

        } catch {

            setError(
                "Payment status could not be confirmed. Do not pay again."
            );

        } finally {

            operationLock.current = false;

            if (mounted.current) {

                setBusy(false);

            }

        }

    }


// ======================================================
// 14. OPEN RAZORPAY CHECKOUT
// ======================================================

    async function openPayment(current) {

        assertCurrentSession(current);

        const loaded = await loadRazorpayScript();

        if (!loaded) {

            throw new Error(
                "The payment window could not be loaded."
            );

        }

        assertCurrentSession(current);

        const key =
            import.meta.env.VITE_RAZORPAY_KEY_ID;

        if (!key) {

            throw new Error(
                "Payment configuration is unavailable."
            );

        }

        current = updateCheckoutSession(

            customerId,

            current.idempotencyKey,

            CHECKOUT_STATES.PAYMENT_PENDING

        );

        syncSession();

        const response = await createRazorpayOrder(
            current.orderId,
            token
        );

        const paymentOrder = validatePaymentOrder(
            response,
            current.orderId
        );

        assertCurrentSession(current);

        let callbackStarted = false;

        let modalFinished = false;

        function finishModal() {

            if (modalFinished) return;

            modalFinished = true;

            operationLock.current = false;

            if (mounted.current) {

                setPaymentOpen(false);

                setBusy(false);

            }

        }


        async function inspectAfterPayment() {

            const result = await recoverCheckoutStatus(
                customerId,
                token
            );

            applyRecoveryResult(result);

        }


        const checkout = new window.Razorpay({

            key,

            order_id: paymentOrder.razorpay_order_id,

            amount: paymentOrder.amount,

            currency: paymentOrder.currency,

            name: "The Plant Park",

            description: `Order #${current.orderId}`,

            retry: {

                enabled: false

            },

            handler: async payment => {

                if (callbackStarted || modalFinished) {

                    return;

                }

                callbackStarted = true;

                try {

                    assertCurrentSession(current);

                    if (
                        payment.razorpay_order_id !==
                            paymentOrder.razorpay_order_id
                    ) {

                        throw new Error(
                            "Payment identity mismatch."
                        );

                    }

                    updateCheckoutSession(

                        customerId,

                        current.idempotencyKey,

                        CHECKOUT_STATES.VERIFICATION_PENDING

                    );

                    syncSession();

                    setMessage(
                        "Verifying your existing payment..."
                    );

                    await verifyPayment({

                        order_id: current.orderId,

                        razorpay_order_id:
                            payment.razorpay_order_id,

                        razorpay_payment_id:
                            payment.razorpay_payment_id,

                        razorpay_signature:
                            payment.razorpay_signature

                    }, token);

                } catch {

                    try {

                        preserveUncertainSession(current);

                    } catch {

                        setBlocked(true);

                    }

                } finally {

                    try {

                        await inspectAfterPayment();

                    } catch {

                        setError(
                            "Payment verification is unresolved. Do not pay again."
                        );

                    } finally {

                        finishModal();

                    }

                }

            },

            modal: {

                ondismiss: async () => {

                    if (
                        callbackStarted ||
                        modalFinished
                    ) {

                        return;

                    }

                    callbackStarted = true;

                    try {

                        preserveUncertainSession(current);

                        await inspectAfterPayment();

                    } catch {

                        setError(
                            "Payment status is uncertain. Check your existing order."
                        );

                    } finally {

                        finishModal();

                    }

                }

            },

            theme: {

                color: "#2e7d32"

            }

        });


        checkout.on("payment.failed", () => {

            if (
                !callbackStarted &&
                !modalFinished &&
                mounted.current
            ) {

                setMessage(
                    "Payment was not confirmed. Close the payment window and check the existing order."
                );

            }

        });

        setPaymentOpen(true);

        checkout.open();

    }


// ======================================================
// 15. CREATE NEW CHECKOUT
// ======================================================

    async function handlePlaceOrder(event) {

        event.preventDefault();

        if (
            operationLock.current ||
            blocked ||
            !customerId ||
            !token
        ) {

            return;

        }

        operationLock.current = true;

        setBusy(true);

        setError("");

        setMessage("");

        let current = null;

        let paymentOpened = false;

        try {

            // Existing sessions are recovered separately.

            if (
                readCheckoutSession(customerId) !== null
            ) {

                throw new Error(
                    "An existing checkout must be resolved first."
                );

            }

            if (
                sessionStorage.getItem(
                    `plantParkPendingOrderId:${customerId}`
                ) !== null
            ) {

                throw new Error(
                    "An earlier checkout requires resolution."
                );

            }

            if (
                address.trim().length < 10 ||
                cartItems.length === 0
            ) {

                throw new Error(
                    "A valid shipping address and cart are required."
                );

            }

            current = getOrCreateCheckoutSession(
                customerId
            );

            if (
                current.state !== CHECKOUT_STATES.PREPARED ||
                current.orderId !== null
            ) {

                throw new Error(
                    "Existing checkout requires recovery."
                );

            }

            const request = persistOriginalRequest(

                current,

                address.trim()

            );

            current = updateCheckoutSession(

                customerId,

                current.idempotencyKey,

                CHECKOUT_STATES.CHECKOUT_PENDING

            );

            syncSession();

            const response = await createCheckoutOrder(

                request.shipping_address,

                token,

                current.idempotencyKey

            );

            const order = validateOrderResponse(
                response
            );

            assertCurrentSession(current);

            current = attachCheckoutOrder(

                customerId,

                current.idempotencyKey,

                order.id

            );

            syncSession();

            setPricing(order);

            if (
                order.status !== "pending" ||
                order.payment_status !== "pending" ||
                response.replayed !== false
            ) {

                await handleExistingOrder(current);

                return;

            }

            await openPayment(current);

            paymentOpened = true;

        } catch {

            try {

                if (current) {

                    const latest = readCheckoutSession(
                        customerId
                    );

                    if (
                        latest &&
                        latest.idempotencyKey ===
                            current.idempotencyKey
                    ) {

                        preserveUncertainSession(latest);

                    }

                }

                syncSession();

            } catch {

                setBlocked(true);

            }

            setError(
                "Checkout could not be confirmed. Resolve the existing checkout before trying again."
            );

        } finally {

            if (!paymentOpened) {

                operationLock.current = false;

                setBusy(false);

                setPaymentOpen(false);

            }

        }

    }


// ======================================================
// 16. INSPECT EXISTING ORDER
// ======================================================

    async function handleExistingOrder(current) {

        assertCurrentSession(current);

        const result = await recoverCheckoutStatus(
            customerId,
            token
        );

        applyRecoveryResult(result);

    }


// ======================================================
// 17. RECOVER ORIGINAL CHECKOUT REQUEST
// ======================================================

    async function handleCheckoutRecovery() {

        if (
            operationLock.current ||
            blocked ||
            !customerId
        ) {

            return;

        }

        operationLock.current = true;

        setBusy(true);

        setError("");

        let current = null;

        try {

            current = readCheckoutSession(customerId);

            if (
                !current ||
                current.orderId !== null ||
                ![

                    CHECKOUT_STATES.PREPARED,

                    CHECKOUT_STATES.CHECKOUT_PENDING,

                    CHECKOUT_STATES.RECOVERY_REQUIRED

                ].includes(current.state)
            ) {

                throw new Error(
                    "Checkout is not eligible for request recovery."
                );

            }

            const request = readOriginalRequest(current);

            current = updateCheckoutSession(

                customerId,

                current.idempotencyKey,

                CHECKOUT_STATES.CHECKOUT_PENDING

            );

            const response = await createCheckoutOrder(

                request.shipping_address,

                token,

                current.idempotencyKey

            );

            const order = validateOrderResponse(
                response
            );

            assertCurrentSession(current);

            current = attachCheckoutOrder(

                customerId,

                current.idempotencyKey,

                order.id

            );

            syncSession();

            setPricing(order);

            // Recovery does not open a payment window.

            await handleExistingOrder(current);

        } catch {

            try {

                if (current) {

                    preserveUncertainSession(current);

                }

            } catch {

                setBlocked(true);

            }

            setError(
                "The original checkout remains unresolved. Do not create another order."
            );

        } finally {

            operationLock.current = false;

            setBusy(false);

        }

    }


// ======================================================
// 18. AUTHENTICATION AND LOADING
// ======================================================

    if (!token || !customerId) {

        return (

            <section className="checkout-page">

                <h1>Checkout</h1>

                <p>Please log in to continue.</p>

                <Link
                    to="/login"
                    className="cart-button"
                >
                    Log In
                </Link>

            </section>

        );

    }

    if (loading) {

        return (

            <section className="checkout-page">

                <h1>Checkout</h1>

                <p>Checking your existing checkout...</p>

            </section>

        );

    }


// ======================================================
// 19. CHECKOUT INTERFACE
// ======================================================

    const hasSession = session !== null;

    const orderId = session?.orderId ?? null;

    const disabled = busy || paymentOpen || blocked;

    return (

        <section className="checkout-page">

            <h1>Checkout</h1>

            {error && (

                <p
                    className="error-message"
                    role="alert"
                >
                    {error}
                </p>

            )}

            {message && (

                <p role="status">
                    {message}
                </p>

            )}

            {!hasSession &&
                !blocked &&
                cartItems.length === 0 && (

                <div className="cart-empty">

                    <p>Your cart is empty.</p>

                    <Link
                        to="/plants"
                        className="cart-button"
                    >
                        Explore Plants
                    </Link>

                </div>

            )}

            {cartItems.length > 0 && (

                <div className="cart-items">

                    {cartItems.map(item => (

                        <article
                            className="cart-item"
                            key={item.id ?? item.plant_id}
                        >

                            <div className="cart-item-details">

                                <h2>
                                    {item.name ??
                                     item.plant_name ??
                                     "Order item"}
                                </h2>

                                <p>
                                    Quantity: {item.quantity}
                                </p>

                                <p>
                                    Price: {formatMoney(item.price)}
                                </p>

                            </div>

                        </article>

                    ))}

                </div>

            )}

            {(pricing || hasSession) && (

                <div className="cart-summary">

                    <h2>Order Summary</h2>

                    <p>
                        Original Subtotal:
                        <strong>
                            {formatMoney(
                                pricing?.subtotal_amount
                            )}
                        </strong>
                    </p>

                    <p>
                        Bundle Discount:
                        <strong>
                            {formatMoney(
                                pricing?.bundle_discount
                            )}
                        </strong>
                    </p>

                    <p>
                        Percentage Discount:
                        <strong>
                            {formatMoney(
                                pricing?.percentage_discount
                            )}
                        </strong>
                    </p>

                    <p>
                        Shipping:
                        <strong>
                            {formatMoney(
                                pricing?.shipping_fee
                            )}
                        </strong>
                    </p>

                    <p>
                        Total Payable:
                        <strong>
                            {formatMoney(
                                pricing?.total_amount
                            )}
                        </strong>
                    </p>

                </div>

            )}

            {orderId !== null && (

                <p>
                    Existing order #{orderId}
                </p>

            )}

            {hasSession && (

                <p>
                    Checkout status: {session.state}
                </p>

            )}

            {!hasSession &&
                cartItems.length > 0 && (

                <form onSubmit={handlePlaceOrder}>

                    <div className="form-group">

                        <label htmlFor="shipping-address">
                            Shipping Address
                        </label>

                        <textarea

                            id="shipping-address"

                            value={address}

                            onChange={event =>
                                setAddress(event.target.value)
                            }

                            rows={4}

                            minLength={10}

                            required

                            disabled={disabled}

                        />

                    </div>

                    <button

                        type="submit"

                        className="cart-button"

                        disabled={disabled}

                    >

                        {busy
                            ? "Preparing Checkout..."
                            : "Place Order & Pay"}

                    </button>

                </form>

            )}

            {hasSession && orderId === null && (

                <button

                    type="button"

                    className="cart-button"

                    disabled={disabled}

                    onClick={handleCheckoutRecovery}

                >

                    Recover Original Checkout

                </button>

            )}

            {orderId !== null && (

                <div>

                    <button

                        type="button"

                        className="cart-button"

                        disabled={disabled}

                        onClick={() => handleRecovery(false)}

                    >

                        Check Payment Status

                    </button>

                    {recovery?.outcome ===
                        RECOVERY_OUTCOMES.RECOVERY_PENDING &&
                        recovery.canReconcile && (

                        <button

                            type="button"

                            className="cart-button"

                            disabled={disabled}

                            onClick={() => handleRecovery(true)}

                        >

                            Request Payment Recovery

                        </button>

                    )}

                    {recovery?.requiresReview && (

                        <p role="alert">

                            Your payment requires manual review.
                            Please do not make another payment.

                        </p>

                    )}

                </div>

            )}

            {paymentOpen && (

                <p role="status">

                    Payment window is open.
                    Do not start another checkout.

                </p>

            )}

            <p>

                <Link to="/cart">
                    Back to Cart
                </Link>

            </p>

        </section>

    );

}

export default CheckoutV2;
