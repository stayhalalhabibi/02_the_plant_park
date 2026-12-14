
-- ==================================================
-- THE PLANT PARK
-- Migration 014: Admin payment permissions
-- ==================================================

BEGIN;

SET LOCAL lock_timeout = '5s';

SET LOCAL statement_timeout = '30s';

INSERT INTO public.admin_permissions (

    permission_key,

    description

)

VALUES

    (
        'view_payments',
        'View payment attempts, transactions and webhook events'
    ),

    (
        'reconcile_payments',
        'Initiate controlled payment reconciliation'
    )

ON CONFLICT (permission_key)

DO NOTHING;

COMMIT;
