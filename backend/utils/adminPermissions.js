
"use strict";

// ==================================================
// THE PLANT PARK
// ADMIN PERMISSION REGISTRY
// ==================================================

const ADMIN_PERMISSIONS = Object.freeze({

    MANAGE_PLANTS: "manage_plants",

    MANAGE_CATEGORIES: "manage_categories",

    MANAGE_ORDERS: "manage_orders",

    MANAGE_CUSTOMERS: "manage_customers",

    MANAGE_INVENTORY: "manage_inventory",

    VIEW_ANALYTICS: "view_analytics",

    VIEW_AUDIT_LOGS: "view_audit_logs",

    // Payment management permissions

    VIEW_PAYMENTS: "view_payments",

    RECONCILE_PAYMENTS: "reconcile_payments"

});


// ==================================================
// VALIDATE PERMISSION
// ==================================================

function isValidAdminPermission(permissionKey) {

    return (

        typeof permissionKey === "string" &&

        Object.values(ADMIN_PERMISSIONS)
            .includes(permissionKey)

    );

}


// ==================================================
// PUBLIC EXPORTS
// ==================================================

module.exports = {

    ADMIN_PERMISSIONS,

    isValidAdminPermission

};
