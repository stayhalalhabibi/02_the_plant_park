
"use strict";

// ======================================================
// THE PLANT PARK
// CENTRAL FRONTEND API SERVICE
// ======================================================


// ======================================================
// 1. API CONFIGURATION
// ======================================================

const API_BASE_URL =
    import.meta.env.VITE_API_URL ||
    "http://localhost:5000/api";

const CHECKOUT_KEY_PATTERN =
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;


// ======================================================
// 2. STRUCTURED API ERROR
// ======================================================

class ApiError extends Error {

    constructor(message, {

        status = null,

        data = null,

        code = "API_REQUEST_FAILED",

        outcomeUnknown = false

    } = {}) {

        super(message);

        this.name = "ApiError";

        this.status = status;

        this.data = data;

        this.code = code;

        this.outcomeUnknown = outcomeUnknown;

        this.recoveryRequired =

            outcomeUnknown ||

            data?.recovery_required === true;

        this.safeToRetryAutomatically = false;

        this.recoveryAction =

            typeof data?.recovery_action === "string"

                ? data.recovery_action

                : null;

    }

}


// ======================================================
// 3. CENTRAL API REQUEST
// ======================================================

const apiRequest = async (

    endpoint,

    options = {}

) => {

    const method = String(

        options.method || "GET"

    ).toUpperCase();

    const isMutation = ![

        "GET",

        "HEAD",

        "OPTIONS"

    ].includes(method);

    let response;

    try {

        response = await fetch(

            `${API_BASE_URL}${endpoint}`,

            {

                ...options,

                headers: {

                    "Content-Type": "application/json",

                    ...options.headers

                }

            }

        );

    } catch {

        // A network failure does not prove that
        // a server-side operation failed.

        throw new ApiError(

            isMutation

                ? "The request outcome could not be confirmed. Check the existing operation before retrying."

                : "Unable to connect to the server.",

            {

                code: "NETWORK_ERROR",

                outcomeUnknown: isMutation

            }

        );

    }


    // ==================================================
    // PARSE RESPONSE
    // ==================================================

    const contentType =

        response.headers.get("content-type") || "";

    let data = null;

    if (contentType.includes("application/json")) {

        try {

            data = await response.json();

        } catch {

            throw new ApiError(

                "The server returned an invalid response.",

                {

                    status: response.status,

                    code: "INVALID_API_RESPONSE",

                    outcomeUnknown: isMutation

                }

            );

        }

    }


    // ==================================================
    // HANDLE HTTP ERRORS
    // ==================================================

    if (!response.ok) {

        throw new ApiError(

            typeof data?.message === "string"

                ? data.message

                : `Request failed with status ${response.status}`,

            {

                status: response.status,

                data,

                code:

                    typeof data?.code === "string"

                        ? data.code

                        : "API_REQUEST_FAILED",

                outcomeUnknown:

                    isMutation &&

                    response.status >= 500

            }

        );

    }


    // Financial operations require a readable response.
    // Do not assume that an empty response means success.

    if (

        isMutation &&

        response.status !== 204 &&

        data === null

    ) {

        throw new ApiError(

            "The operation response could not be confirmed.",

            {

                status: response.status,

                code: "INVALID_API_RESPONSE",

                outcomeUnknown: true

            }

        );

    }

    return data;

};


// ======================================================
// 4. AUTHORIZATION HEADERS
// ======================================================

function authHeaders(token) {

    return {

        Authorization: `Bearer ${token}`

    };

}


// ======================================================
// 5. CHECKOUT VALIDATION
// ======================================================

function validateCheckoutKey(value) {

    if (

        typeof value !== "string" ||

        !CHECKOUT_KEY_PATTERN.test(value)

    ) {

        throw new ApiError(

            "A valid checkout idempotency key is required.",

            {

                code: "INVALID_CHECKOUT_KEY"

            }

        );

    }

    return value;

}


function validateOrderId(value) {

    if (

        !Number.isSafeInteger(value) ||

        value < 1 ||

        value > 2147483647

    ) {

        throw new ApiError(

            "A valid order ID is required.",

            {

                code: "INVALID_ORDER_ID"

            }

        );

    }

    return value;

}


function validateAttemptId(value) {

    if (

        typeof value !== "string" ||

        !/^[1-9][0-9]{0,18}$/.test(value) ||

        BigInt(value) > 9223372036854775807n

    ) {

        throw new ApiError(

            "A valid payment attempt ID is required.",

            {

                code: "INVALID_PAYMENT_ATTEMPT_ID"

            }

        );

    }

    return value;

}


// ======================================================
// 6. PUBLIC PRODUCT APIs
// ======================================================

const getPlants = () =>

    apiRequest("/plants");


const getCategories = () =>

    apiRequest("/categories");


// ======================================================
// 7. ADMIN AUTHENTICATION APIs
// ======================================================

const adminLogin = (email, password) =>

    apiRequest("/admin/auth/login", {

        method: "POST",

        body: JSON.stringify({

            email,

            password

        })

    });


const verifyAdminOtp = (email, otp) =>

    apiRequest("/admin/auth/verify-otp", {

        method: "POST",

        body: JSON.stringify({

            email,

            otp

        })

    });


const acceptAdminInvitation = (token, password) =>

    apiRequest("/admin/auth/accept-invitation", {

        method: "POST",

        body: JSON.stringify({

            token,

            password

        })

    });


// ======================================================
// 8. CUSTOMER CART APIs
// ======================================================

const getCart = token =>

    apiRequest("/cart", {

        headers: authHeaders(token)

    });


const getCartPricing = token =>

    apiRequest("/cart/pricing", {

        headers: authHeaders(token)

    });


const addToCart = (

    plantId,

    quantity = 1,

    token

) =>

    apiRequest("/cart", {

        method: "POST",

        headers: authHeaders(token),

        body: JSON.stringify({

            plant_id: plantId,

            quantity

        })

    });


const updateCartItem = (

    cartItemId,

    quantity,

    token

) =>

    apiRequest(`/cart/${cartItemId}`, {

        method: "PUT",

        headers: authHeaders(token),

        body: JSON.stringify({

            quantity

        })

    });


const removeCartItem = (

    cartItemId,

    token

) =>

    apiRequest(`/cart/${cartItemId}`, {

        method: "DELETE",

        headers: authHeaders(token)

    });


// ======================================================
// 9. CUSTOMER FAVORITES APIs
// ======================================================

const getFavorites = token =>

    apiRequest("/favorites", {

        headers: authHeaders(token)

    });


const addFavorite = (plantId, token) =>

    apiRequest("/favorites", {

        method: "POST",

        headers: authHeaders(token),

        body: JSON.stringify({

            plant_id: plantId

        })

    });


const removeFavorite = (favoriteId, token) =>

    apiRequest(`/favorites/${favoriteId}`, {

        method: "DELETE",

        headers: authHeaders(token)

    });


// ======================================================
// 10. ORDER CREATION
// ======================================================

// Backward-compatible order API.
//
// Existing callers may omit the idempotency key.
//
// New V2 checkout callers must use
// createCheckoutOrder() instead.

const createOrder = (

    shippingAddress,

    token,

    idempotencyKey = undefined

) => {

    const headers = authHeaders(token);

    if (idempotencyKey !== undefined) {

        headers["Idempotency-Key"] =

            validateCheckoutKey(idempotencyKey);

    }

    return apiRequest("/orders", {

        method: "POST",

        headers,

        body: JSON.stringify({

            shipping_address: shippingAddress

        })

    });

};


// ======================================================
// 11. STRICT V2 CHECKOUT
// ======================================================

// The caller must provide a previously persisted key.
//
// Never generate a replacement key inside this function.
//
// Replaying an uncertain checkout requires the same
// key and the same original request.

const createCheckoutOrder = (

    shippingAddress,

    token,

    idempotencyKey

) => {

    validateCheckoutKey(idempotencyKey);

    if (

        typeof shippingAddress !== "string" ||

        shippingAddress.trim().length === 0

    ) {

        throw new ApiError(

            "A shipping address is required.",

            {

                code: "INVALID_SHIPPING_ADDRESS"

            }

        );

    }

    return createOrder(

        shippingAddress,

        token,

        idempotencyKey

    );

};


// ======================================================
// 12. GET EXISTING ORDER
// ======================================================

const getOrder = (orderId, token) =>

    apiRequest(

        `/orders/${encodeURIComponent(orderId)}`,

        {

            headers: authHeaders(token)

        }

    );


// ======================================================
// 13. CREATE OR REUSE RAZORPAY ORDER
// ======================================================

const createRazorpayOrder = (

    orderId,

    token

) =>

    apiRequest("/payments/create-order", {

        method: "POST",

        headers: authHeaders(token),

        body: JSON.stringify({

            order_id: orderId

        })

    });


// ======================================================
// 14. VERIFY PAYMENT
// ======================================================

// The caller must inspect the returned financial outcome.
//
// HTTP 202 does not mean that the order is fulfilled.

const verifyPayment = (

    paymentDetails,

    token

) =>

    apiRequest("/payments/verify-payment", {

        method: "POST",

        headers: authHeaders(token),

        body: JSON.stringify(paymentDetails)

    });


// ======================================================
// 15. DISCOVER EXISTING PAYMENT STATUS
// ======================================================

const getPaymentRecoveryStatus = (

    orderId,

    token

) => {

    const validatedOrderId =

        validateOrderId(orderId);

    return apiRequest(

        `/payments/reconciliation/${validatedOrderId}`,

        {

            method: "GET",

            cache: "no-store",

            headers: authHeaders(token)

        }

    );

};


// ======================================================
// 16. RECONCILE EXISTING PAYMENT
// ======================================================

// This endpoint does not authorize a new payment.
//
// The attempt ID must come from the authenticated
// payment recovery status endpoint.

const reconcilePayment = (

    orderId,

    attemptId,

    token

) => {

    const validatedOrderId =

        validateOrderId(orderId);

    const validatedAttemptId =

        validateAttemptId(attemptId);

    return apiRequest("/payments/reconciliation", {

        method: "POST",

        headers: authHeaders(token),

        body: JSON.stringify({

            order_id: validatedOrderId,

            attempt_id: validatedAttemptId

        })

    });

};


// ======================================================
// 17. ADMIN PRODUCT MANAGEMENT APIs
// ======================================================

const getAdminPlants = (

    token,

    {

        page = 1,

        limit = 20,

        search = "",

        status = "all"

    } = {}

) => {

    const params = new URLSearchParams({

        page: String(page),

        limit: String(limit),

        search,

        status

    });

    return apiRequest(

        `/admin/plants?${params}`,

        {

            headers: authHeaders(token)

        }

    );

};


const getAdminPlant = (

    token,

    plantId

) =>

    apiRequest(

        `/admin/plants/${encodeURIComponent(plantId)}`,

        {

            headers: authHeaders(token)

        }

    );


const createAdminPlant = (

    token,

    plantData

) =>

    apiRequest("/admin/plants", {

        method: "POST",

        headers: authHeaders(token),

        body: JSON.stringify(plantData)

    });


const updateAdminPlant = (

    token,

    plantId,

    plantData

) =>

    apiRequest(

        `/admin/plants/${encodeURIComponent(plantId)}`,

        {

            method: "PUT",

            headers: authHeaders(token),

            body: JSON.stringify(plantData)

        }

    );


const archiveAdminPlant = (

    token,

    plantId

) =>

    apiRequest(

        `/admin/plants/${encodeURIComponent(plantId)}/archive`,

        {

            method: "PATCH",

            headers: authHeaders(token)

        }

    );


const restoreAdminPlant = (

    token,

    plantId

) =>

    apiRequest(

        `/admin/plants/${encodeURIComponent(plantId)}/restore`,

        {

            method: "PATCH",

            headers: authHeaders(token)

        }

    );


// ======================================================
// 18. ADMIN CUSTOMER MANAGEMENT APIs
// ======================================================

const getAdminCustomers = (

    token,

    {

        page = 1,

        limit = 20,

        search = ""

    } = {}

) => {

    const params = new URLSearchParams({

        page: String(page),

        limit: String(limit),

        search

    });

    return apiRequest(

        `/admin/customers?${params}`,

        {

            headers: authHeaders(token)

        }

    );

};


const getAdminCustomer = (

    token,

    customerId

) =>

    apiRequest(

        `/admin/customers/${encodeURIComponent(customerId)}`,

        {

            headers: authHeaders(token)

        }

    );


const getAdminCustomerOrders = (

    token,

    customerId,

    {

        page = 1,

        limit = 20

    } = {}

) => {

    const params = new URLSearchParams({

        page: String(page),

        limit: String(limit)

    });

    return apiRequest(

        `/admin/customers/${encodeURIComponent(customerId)}/orders?${params}`,

        {

            headers: authHeaders(token)

        }

    );

};


// ======================================================
// 19. PUBLIC EXPORTS
// ======================================================

export {

    // Core API

    API_BASE_URL,

    ApiError,

    apiRequest,


    // Admin authentication

    adminLogin,

    acceptAdminInvitation,

    verifyAdminOtp,


    // Admin products

    getAdminPlants,

    getAdminPlant,

    createAdminPlant,

    updateAdminPlant,

    archiveAdminPlant,

    restoreAdminPlant,


    // Admin customers

    getAdminCustomers,

    getAdminCustomer,

    getAdminCustomerOrders,


    // Public products

    getPlants,

    getCategories,


    // Cart

    getCart,

    getCartPricing,

    addToCart,

    updateCartItem,

    removeCartItem,


    // Orders

    createOrder,

    createCheckoutOrder,

    getOrder,


    // Payments

    createRazorpayOrder,

    verifyPayment,


    // Payment recovery

    getPaymentRecoveryStatus,

    reconcilePayment,


    // Favorites

    getFavorites,

    addFavorite,

    removeFavorite

};


// ======================================================
// END OF CENTRAL FRONTEND API SERVICE
// ======================================================
