
-- =====================================================
-- THE PLANT PARK
-- MIGRATION 011: CHECKOUT IDEMPOTENCY
-- =====================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- =====================================================
-- 1. DATABASE SAFETY GUARD
-- =====================================================

DO $$
BEGIN

    IF current_database() <>
        'plant_park_integration_test'

       OR host(inet_server_addr()) IS NULL

       OR host(inet_server_addr()) NOT IN (
           '127.0.0.1',
           '::1'
       )

       OR inet_server_port() IS DISTINCT FROM 5432

    THEN

        RAISE EXCEPTION
            'Migration 011 requires the local integration database';

    END IF;

    RAISE NOTICE
        'PASS: Integration database safety guard';

END
$$;

-- =====================================================
-- 2. LOCK ORDERS DURING MIGRATION
-- =====================================================

LOCK TABLE public.orders
IN ACCESS EXCLUSIVE MODE;

-- =====================================================
-- 3. EXISTING DATA PREFLIGHT
-- =====================================================

DO $$
BEGIN

    IF EXISTS (
        SELECT 1
        FROM public.orders
        WHERE idempotency_key IS NOT NULL
    ) THEN

        RAISE EXCEPTION
            'Existing idempotent orders require review before migration';

    END IF;

    IF EXISTS (
        SELECT 1
        FROM public.orders
        WHERE reservation_status = 'active'
    ) THEN

        RAISE EXCEPTION
            'Active reservations must be reviewed before migration';

    END IF;

    RAISE NOTICE
        'PASS: Existing order data validation';

END
$$;

-- =====================================================
-- 4. ADD CHECKOUT FINGERPRINT
-- =====================================================

ALTER TABLE public.orders

ADD COLUMN checkout_fingerprint VARCHAR(64);

COMMENT ON COLUMN public.orders.checkout_fingerprint
IS 'SHA-256 fingerprint of normalized checkout request';

-- =====================================================
-- 5. VALIDATE FINGERPRINT FORMAT
-- =====================================================

ALTER TABLE public.orders

ADD CONSTRAINT orders_checkout_fingerprint_format

CHECK (
    checkout_fingerprint IS NULL

    OR checkout_fingerprint ~ '^[0-9a-f]{64}$'
);

-- =====================================================
-- 6. REQUIRE KEY AND FINGERPRINT TOGETHER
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
-- 7. ACTIVE RESERVATION REQUIREMENTS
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
-- 8. MIGRATION VERIFICATION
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

    RAISE NOTICE
        'PASS: All three checkout constraints validated';

END
$$;

COMMIT;

-- =====================================================
-- END OF MIGRATION 011
-- =====================================================
