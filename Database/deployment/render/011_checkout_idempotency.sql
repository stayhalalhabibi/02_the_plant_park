
-- =====================================================
-- RENDER DEPLOYMENT MIGRATION 011
-- PROJECT: THE PLANT PARK
-- PURPOSE: CHECKOUT IDEMPOTENCY
-- TARGET: plant_park_jwxf
-- DEPENDENCY: MIGRATION 010
-- =====================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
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
    ) IS DISTINCT FROM 'APPROVED_RENDER_011'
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
-- 2. LOCK ORDERS DURING MIGRATION
-- =====================================================

LOCK TABLE public.orders
IN ACCESS EXCLUSIVE MODE;

-- =====================================================
-- 3. MIGRATION DEPENDENCY VALIDATION
-- =====================================================

DO $$
DECLARE
    required_column_count INTEGER;
    required_constraint_count INTEGER;
BEGIN
    SELECT COUNT(*)
    INTO required_column_count
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'orders'
      AND column_name IN (
          'idempotency_key',
          'reservation_status',
          'reserved_at',
          'reservation_expires_at',
          'reservation_released_at'
      );

    IF required_column_count <> 5 THEN
        RAISE EXCEPTION
            'Migration 010 dependency is incomplete';
    END IF;

    SELECT COUNT(*)
    INTO required_constraint_count
    FROM pg_constraint
    WHERE conrelid = 'public.orders'::regclass
      AND convalidated = TRUE
      AND conname IN (
          'orders_idempotency_key_format',
          'orders_reservation_status_valid',
          'orders_reservation_state_consistent'
      );

    IF required_constraint_count <> 3 THEN
        RAISE EXCEPTION
            'Required migration 010 constraints are missing';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_index i
        JOIN pg_class c
          ON c.oid = i.indexrelid
        WHERE i.indrelid = 'public.orders'::regclass
          AND c.relname = 'orders_customer_idempotency_unique'
          AND i.indisunique
          AND i.indisvalid
          AND i.indisready
    ) THEN
        RAISE EXCEPTION
            'Required checkout idempotency index is missing';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'orders'
          AND column_name = 'checkout_fingerprint'
    ) THEN
        RAISE EXCEPTION
            'Migration 011 already applied or partially applied';
    END IF;

    RAISE NOTICE 'PASS: Migration 010 dependencies verified';
END
$$;

-- =====================================================
-- 4. EXISTING DATA PREFLIGHT
-- =====================================================

DO $$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM public.orders
        WHERE idempotency_key IS NOT NULL
    ) THEN
        RAISE EXCEPTION
            'Existing idempotent orders require review';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM public.orders
        WHERE reservation_status = 'active'
    ) THEN
        RAISE EXCEPTION
            'Active reservations require migration review';
    END IF;

    IF EXISTS (
        SELECT 1 FROM public.orders
    ) THEN
        RAISE EXCEPTION
            'Existing commerce records require migration review';
    END IF;

    RAISE NOTICE 'PASS: Existing order data validation';
END
$$;

-- =====================================================
-- 5. ADD CHECKOUT FINGERPRINT
-- =====================================================

ALTER TABLE public.orders
    ADD COLUMN checkout_fingerprint VARCHAR(64);

COMMENT ON COLUMN public.orders.checkout_fingerprint
IS 'SHA-256 fingerprint of normalized checkout request';

-- =====================================================
-- 6. VALIDATE FINGERPRINT FORMAT
-- =====================================================

ALTER TABLE public.orders
    ADD CONSTRAINT orders_checkout_fingerprint_format
    CHECK (
        checkout_fingerprint IS NULL
        OR checkout_fingerprint ~ '^[0-9a-f]{64}$'
    );

-- =====================================================
-- 7. REQUIRE KEY AND FINGERPRINT TOGETHER
-- =====================================================

ALTER TABLE public.orders
    ADD CONSTRAINT orders_checkout_identity_consistent
    CHECK (
        (
            idempotency_key IS NULL
            AND checkout_fingerprint IS NULL
        )
        OR
        (
            idempotency_key IS NOT NULL
            AND checkout_fingerprint IS NOT NULL
        )
    );

-- =====================================================
-- 8. ACTIVE RESERVATION REQUIREMENTS
-- =====================================================

ALTER TABLE public.orders
    ADD CONSTRAINT orders_active_checkout_identity
    CHECK (
        reservation_status <> 'active'
        OR
        (
            idempotency_key IS NOT NULL
            AND checkout_fingerprint IS NOT NULL
            AND status IS NOT DISTINCT FROM 'pending'
            AND payment_status IS NOT DISTINCT FROM 'pending'
            AND inventory_deducted = FALSE
        )
    );

-- =====================================================
-- 9. POST-MIGRATION VERIFICATION
-- =====================================================

DO $$
DECLARE
    constraint_count INTEGER;
BEGIN
    SELECT COUNT(*)
    INTO constraint_count
    FROM pg_constraint
    WHERE conrelid = 'public.orders'::regclass
      AND convalidated = TRUE
      AND conname IN (
          'orders_checkout_fingerprint_format',
          'orders_checkout_identity_consistent',
          'orders_active_checkout_identity'
      );

    IF constraint_count <> 3 THEN
        RAISE EXCEPTION
            'Expected 3 validated checkout constraints, found %',
            constraint_count;
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'orders'
          AND column_name = 'checkout_fingerprint'
          AND data_type = 'character varying'
          AND character_maximum_length = 64
          AND is_nullable = 'YES'
    ) THEN
        RAISE EXCEPTION
            'Checkout fingerprint column verification failed';
    END IF;

    RAISE NOTICE
        'PASS: Checkout fingerprint column verified';

    RAISE NOTICE
        'PASS: All three checkout constraints validated';
END
$$;

COMMIT;

-- =====================================================
-- END OF RENDER DEPLOYMENT MIGRATION 011
-- =====================================================
