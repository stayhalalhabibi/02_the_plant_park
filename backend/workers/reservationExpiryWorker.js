
"use strict";

// ==================================================
// THE PLANT PARK
// RESERVATION EXPIRY WORKER ENTRY POINT
// ==================================================

const {
    DEFAULT_INTERVAL_MS,
    DEFAULT_BATCH_SIZE,
    MAX_BATCH_SIZE,
    findExpiredOrders,
    expireReservations,
    startReservationExpiryWorker
} = require("../utils/reservationExpiry");


// ==================================================
// PUBLIC WORKER INTERFACE
// ==================================================

module.exports = Object.freeze({

    DEFAULT_INTERVAL_MS,

    DEFAULT_BATCH_SIZE,

    MAX_BATCH_SIZE,

    findExpiredOrders,

    expireReservations,

    startReservationExpiryWorker

});
