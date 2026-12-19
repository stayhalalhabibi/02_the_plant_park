-- ==================================================
-- THE PLANT PARK
-- RENDER DATABASE DEPLOYMENT PREFLIGHT
-- READ-ONLY VERIFICATION
-- ==================================================

BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
SET LOCAL search_path = pg_catalog, public;

-- ==================================================
-- 1. DATABASE IDENTITY
-- ==================================================

DO $preflight$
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

    IF NOT pg_try_advisory_xact_lock(20261219, 104) THEN
        RAISE EXCEPTION 'Another deployment operation is running';
    END IF;

    RAISE NOTICE 'PASS: Database identity verified';
END;
$preflight$;

-- ==================================================
-- 2. REQUIRED BASE TABLES
-- ==================================================

DO $preflight$
DECLARE
    required_table TEXT;
BEGIN
    FOREACH required_table IN ARRAY ARRAY[
        'admins',
        'admin_permissions',
        'admin_permission_assignments',
        'admin_invitations',
        'admin_auth_verifications',
        'admin_audit_logs',
        'users',
        'plants',
        'categories',
        'cart_items',
        'favorites',
        'orders',
        'order_items',
        'auth_verifications'
    ]
    LOOP
        IF to_regclass(
            format('public.%I', required_table)
        ) IS NULL THEN
            RAISE EXCEPTION
                'Required table missing: %',
                required_table;
        END IF;
    END LOOP;

    RAISE NOTICE 'PASS: All 14 required base tables exist';
END;
$preflight$;

-- ==================================================
-- 3. VERIFY ADMINISTRATIVE PERMISSIONS
-- ==================================================

DO $preflight$
DECLARE
    missing_permissions INTEGER;
BEGIN
    SELECT COUNT(*)
    INTO missing_permissions
    FROM (
        VALUES
            ('manage_plants',
             'Add, edit and remove plants'),

            ('manage_categories',
             'Create and manage plant categories'),

            ('manage_orders',
             'View and update customer orders'),

            ('manage_customers',
             'View and manage customer accounts'),

            ('manage_inventory',
             'Manage plant stock and inventory'),

            ('view_analytics',
             'View website and sales analytics'),

            ('view_audit_logs',
             'View administrative activity logs')
    ) AS expected(permission_key, description)

    WHERE NOT EXISTS (
        SELECT 1
        FROM public.admin_permissions p
        WHERE p.permission_key = expected.permission_key
          AND p.description = expected.description
    );

    IF missing_permissions <> 0 THEN
        RAISE EXCEPTION
            'Missing or mismatched base permissions: %',
            missing_permissions;
    END IF;

    RAISE NOTICE 'PASS: Seven base permissions verified';
END;
$preflight$;

-- ==================================================
-- 4. OWNER PROTECTION INSPECTION
-- ==================================================

DO $preflight$
DECLARE
    owner_function TEXT;
BEGIN
    IF to_regprocedure(
        'public.protect_admin_owner()'
    ) IS NULL THEN
        RAISE EXCEPTION 'Owner protection function missing';
    END IF;

    SELECT pg_get_functiondef(
        'public.protect_admin_owner()'::regprocedure
    )
    INTO owner_function;

    IF position(
        'The Owner account cannot be deleted.'
        IN owner_function
    ) = 0

    OR position(
        'The Owner role cannot be changed.'
        IN owner_function
    ) = 0

    OR position(
        'The Owner account cannot be suspended.'
        IN owner_function
    ) = 0

    THEN
        RAISE EXCEPTION
            'Expected Owner protection definitions missing';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_trigger t
        WHERE t.tgrelid = 'public.admins'::regclass
          AND t.tgfoid =
              'public.protect_admin_owner()'::regprocedure
          AND NOT t.tgisinternal
          AND t.tgenabled IN ('O', 'A')
          AND (t.tgtype::integer & 1) = 1
          AND (t.tgtype::integer & 2) = 2
          AND (t.tgtype::integer & 16) = 16
    ) THEN
        RAISE EXCEPTION
            'Enabled BEFORE UPDATE Owner trigger missing';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_trigger t
        WHERE t.tgrelid = 'public.admins'::regclass
          AND t.tgfoid =
              'public.protect_admin_owner()'::regprocedure
          AND NOT t.tgisinternal
          AND t.tgenabled IN ('O', 'A')
          AND (t.tgtype::integer & 1) = 1
          AND (t.tgtype::integer & 2) = 2
          AND (t.tgtype::integer & 8) = 8
    ) THEN
        RAISE EXCEPTION
            'Enabled BEFORE DELETE Owner trigger missing';
    END IF;

    RAISE NOTICE 'PASS: Owner protection metadata verified';
END;
$preflight$;

-- ==================================================
-- 5. PLANT ACTIVE STATUS
-- ==================================================

DO $preflight$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'plants'
          AND column_name = 'is_active'
          AND data_type = 'boolean'
          AND is_nullable = 'NO'
          AND column_default = 'true'
    ) THEN
        RAISE EXCEPTION
            'Unexpected plants.is_active definition';
    END IF;

    RAISE NOTICE 'PASS: Plant active status verified';
END;
$preflight$;

-- ==================================================
-- 6. PREVENT DUPLICATE MIGRATION EXECUTION
-- ==================================================

DO $preflight$
DECLARE
    future_table TEXT;
BEGIN
    FOREACH future_table IN ARRAY ARRAY[
        'payment_attempts',
        'payment_transactions',
        'payment_webhook_events',
        'order_fulfillments',
        'payment_webhook_payloads',
        'payment_webhook_deliveries',
        'payment_recovery_jobs',
        'admin_audit_operations'
    ]
    LOOP
        IF to_regclass(
            format('public.%I', future_table)
        ) IS NOT NULL THEN
            RAISE EXCEPTION
                'Unexpected existing deployment table: %',
                future_table;
        END IF;
    END LOOP;

    IF EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND (
              (
                  table_name = 'plants'
                  AND column_name = 'reserved_stock'
              )
              OR
              (
                  table_name = 'orders'
                  AND column_name IN (
                      'idempotency_key',
                      'checkout_fingerprint'
                  )
              )
              OR
              (
                  table_name = 'admin_audit_logs'
                  AND column_name IN (
                      'operation_id',
                      'operation_phase'
                  )
              )
          )
    ) THEN
        RAISE EXCEPTION
            'Unexpected partial deployment detected';
    END IF;

    RAISE NOTICE 'PASS: No selected deployment objects exist';
END;
$preflight$;

-- ==================================================
-- 7. VERIFY EMPTY COMMERCE BASELINE
-- ==================================================

DO $preflight$
DECLARE
    target_table TEXT;
    row_count BIGINT;
BEGIN
    FOREACH target_table IN ARRAY ARRAY[
        'users',
        'admins',
        'plants',
        'categories',
        'orders',
        'order_items',
        'cart_items',
        'favorites'
    ]
    LOOP
        EXECUTE format(
            'SELECT COUNT(*) FROM public.%I',
            target_table
        )
        INTO row_count;

        IF row_count <> 0 THEN
            RAISE EXCEPTION
                'Unexpected existing data: % has % rows',
                target_table,
                row_count;
        END IF;
    END LOOP;

    RAISE NOTICE 'PASS: Empty commerce baseline verified';
END;
$preflight$;

-- ==================================================
-- 8. CONSTRAINT AND INDEX HEALTH
-- ==================================================

DO $preflight$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM pg_constraint c
        JOIN pg_namespace n
          ON n.oid = c.connamespace
        WHERE n.nspname = 'public'
          AND NOT c.convalidated
    ) THEN
        RAISE EXCEPTION 'Unvalidated constraint detected';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM pg_index i
        JOIN pg_class c
          ON c.oid = i.indexrelid
        JOIN pg_namespace n
          ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND (
              NOT i.indisvalid
              OR NOT i.indisready
          )
    ) THEN
        RAISE EXCEPTION 'Invalid or incomplete index detected';
    END IF;

    RAISE NOTICE 'PASS: Constraint and index health verified';
END;
$preflight$;

-- ==================================================
-- 9. DATABASE CONNECTION SUMMARY
-- ==================================================

SELECT
    current_database() AS database_name,
    session_user AS credential,
    current_user AS database_role,
    inet_server_port() AS server_port,
    current_setting('server_version') AS server_version,
    current_setting('transaction_read_only') AS read_only;

SELECT
    ssl,
    version AS tls_version,
    cipher
FROM pg_stat_ssl
WHERE pid = pg_backend_pid();

SELECT
    pg_get_functiondef(
        'public.protect_admin_owner()'::regprocedure
    ) AS owner_protection_definition;

-- ==================================================
-- 10. COMPLETE PREFLIGHT
-- ==================================================

DO $preflight$
BEGIN
    RAISE NOTICE 'PASS: RENDER DATABASE PREFLIGHT COMPLETED';
END;
$preflight$;

ROLLBACK;