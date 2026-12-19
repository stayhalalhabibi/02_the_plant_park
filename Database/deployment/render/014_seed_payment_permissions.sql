
-- =====================================================
-- RENDER DEPLOYMENT MIGRATION 014
-- PROJECT: THE PLANT PARK
-- PURPOSE: ADMIN PAYMENT PERMISSIONS
-- TARGET: plant_park_jwxf
-- =====================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
SET LOCAL search_path = pg_catalog, public;

-- =====================================================
-- 1. DEPLOYMENT SAFETY GUARD
-- =====================================================

DO $$
BEGIN
    IF current_database()
        IS DISTINCT FROM 'plant_park_jwxf'
    THEN
        RAISE EXCEPTION 'Unexpected deployment database';
    END IF;

    IF session_user
        IS DISTINCT FROM 'plant_park_prod_user_v3'
    THEN
        RAISE EXCEPTION 'Unexpected deployment credential';
    END IF;

    IF current_user
        IS DISTINCT FROM 'plant_park_prod_user'
    THEN
        RAISE EXCEPTION 'Unexpected database role';
    END IF;

    IF inet_server_port() IS DISTINCT FROM 5432 THEN
        RAISE EXCEPTION 'Unexpected PostgreSQL port';
    END IF;

    IF current_setting(
        'tpp.deployment_approval', true
    ) IS DISTINCT FROM 'APPROVED_RENDER_014'
    THEN
        RAISE EXCEPTION 'Explicit deployment approval required';
    END IF;

    IF NOT pg_try_advisory_xact_lock(20261219, 104) THEN
        RAISE EXCEPTION
            'Another deployment operation is running';
    END IF;

    RAISE NOTICE 'PASS: Render deployment safety guard';
END
$$;

-- =====================================================
-- 2. MIGRATION DEPENDENCIES
-- =====================================================

DO $$
BEGIN
    IF to_regclass('public.admin_permissions') IS NULL
       OR to_regclass('public.payment_attempts') IS NULL
       OR to_regclass('public.payment_transactions') IS NULL
       OR to_regclass('public.payment_webhook_events') IS NULL
       OR to_regclass('public.order_fulfillments') IS NULL
    THEN
        RAISE EXCEPTION
            'Required migration dependencies are missing';
    END IF;

    RAISE NOTICE 'PASS: Required tables exist';
END
$$;

-- =====================================================
-- 3. LOCK PERMISSION TABLE
-- =====================================================

LOCK TABLE public.admin_permissions
IN SHARE ROW EXCLUSIVE MODE;

-- =====================================================
-- 4. SEED PAYMENT PERMISSIONS
-- =====================================================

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

-- =====================================================
-- 5. POST-MIGRATION VERIFICATION
-- =====================================================

DO $$
DECLARE
    permission_count INTEGER;
BEGIN
    SELECT COUNT(*)
    INTO permission_count
    FROM public.admin_permissions
    WHERE permission_key IN (
        'view_payments',
        'reconcile_payments'
    );

    IF permission_count <> 2 THEN
        RAISE EXCEPTION
            'Expected 2 payment permissions, found %',
            permission_count;
    END IF;

    IF EXISTS (
        SELECT 1
        FROM public.admin_permissions
        WHERE (
            permission_key = 'view_payments'
            AND description IS DISTINCT FROM
                'View payment attempts, transactions and webhook events'
        )
        OR (
            permission_key = 'reconcile_payments'
            AND description IS DISTINCT FROM
                'Initiate controlled payment reconciliation'
        )
    ) THEN
        RAISE EXCEPTION
            'Existing payment permission description mismatch';
    END IF;

    RAISE NOTICE
        'PASS: Both payment permissions verified';
END
$$;

COMMIT;

-- =====================================================
-- END OF RENDER DEPLOYMENT MIGRATION 014
-- =====================================================
