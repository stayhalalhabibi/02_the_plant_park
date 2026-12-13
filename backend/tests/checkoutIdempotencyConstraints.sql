
-- =====================================================
-- THE PLANT PARK
-- CHECKOUT IDEMPOTENCY CONSTRAINT TESTS
-- T18 - T27
-- =====================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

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
            'Unsafe database: integration database required';

    END IF;

    RAISE NOTICE
        'PASS: Integration database safety guard';

END
$$;

LOCK TABLE public.orders
IN ACCESS EXCLUSIVE MODE;

-- =====================================================
-- 2. PREFLIGHT AND TEST EXECUTION
-- =====================================================

DO $$
DECLARE

    customer_id INTEGER;

    valid_key TEXT :=
        'checkout_test_key_20261206';

    valid_hash TEXT :=
        repeat('a', 64);

    failed_constraint TEXT;

    test_case RECORD;

    passed INTEGER := 0;

BEGIN

    -- Confirm Migration 011 exists.

    IF NOT EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'orders'
          AND column_name = 'checkout_fingerprint'
    ) THEN

        RAISE EXCEPTION
            'Migration 011 has not been applied';

    END IF;

    -- Refuse to run against existing orders.

    IF EXISTS (
        SELECT 1 FROM public.orders
    ) THEN

        RAISE EXCEPTION
            'Integration orders table must be empty';

    END IF;

    -- Use the existing synthetic customer.

    SELECT id
    INTO STRICT customer_id

    FROM public.users

    WHERE email =
        'customer-a@example.test';

    -- =================================================
    -- T18: VALID CHECKOUT IDENTITY
    -- =================================================

    INSERT INTO public.orders (
        user_id,
        total_amount,
        shipping_address,
        status,
        payment_status,
        inventory_deducted,
        idempotency_key,
        checkout_fingerprint
    )
    VALUES (
        customer_id,
        499.00,
        'Synthetic test address',
        'pending',
        'pending',
        FALSE,
        valid_key,
        valid_hash
    );

    passed := passed + 1;

    RAISE NOTICE
        'PASS T18: Valid checkout identity accepted';

    -- =================================================
    -- T19 - T26: INVALID CHECKOUT IDENTITIES
    -- =================================================

    FOR test_case IN

        SELECT *
        FROM (
            VALUES

            (
                'T19',
                'checkout_test_key_19',
                NULL::TEXT,
                'none',
                'pending',
                'pending',
                'orders_checkout_identity_consistent'
            ),

            (
                'T20',
                NULL::TEXT,
                valid_hash,
                'none',
                'pending',
                'pending',
                'orders_checkout_identity_consistent'
            ),

            (
                'T21',
                'checkout_test_key_21',
                repeat('a', 63),
                'none',
                'pending',
                'pending',
                'orders_checkout_fingerprint_format'
            ),

            (
                'T22',
                'checkout_test_key_22',
                repeat('g', 64),
                'none',
                'pending',
                'pending',
                'orders_checkout_fingerprint_format'
            ),

            (
                'T23',
                'checkout_test_key_23',
                repeat('A', 64),
                'none',
                'pending',
                'pending',
                'orders_checkout_fingerprint_format'
            ),

            (
                'T24',
                NULL::TEXT,
                NULL::TEXT,
                'active',
                'pending',
                'pending',
                'orders_active_checkout_identity'
            ),

            (
                'T25',
                'checkout_test_key_25',
                valid_hash,
                'active',
                'pending',
                'paid',
                'orders_active_checkout_identity'
            ),

            (
                'T26',
                'checkout_test_key_26',
                valid_hash,
                'active',
                'confirmed',
                'pending',
                'orders_active_checkout_identity'
            )

        ) AS cases (
            test_id,
            checkout_key,
            fingerprint,
            reservation_state,
            order_state,
            payment_state,
            expected_constraint
        )

    LOOP

        BEGIN

            INSERT INTO public.orders (
                user_id,
                total_amount,
                shipping_address,
                status,
                payment_status,
                inventory_deducted,
                idempotency_key,
                checkout_fingerprint,
                reservation_status,
                reserved_at,
                reservation_expires_at
            )
            VALUES (
                customer_id,
                499.00,
                'Synthetic test address',
                test_case.order_state,
                test_case.payment_state,
                FALSE,
                test_case.checkout_key,
                test_case.fingerprint,
                test_case.reservation_state,

                CASE
                    WHEN test_case.reservation_state =
                        'active'
                    THEN NOW()
                    ELSE NULL
                END,

                CASE
                    WHEN test_case.reservation_state =
                        'active'
                    THEN NOW() + INTERVAL '15 minutes'
                    ELSE NULL
                END
            );

            RAISE EXCEPTION
                'FAIL %: Invalid order was accepted',
                test_case.test_id;

        EXCEPTION

            WHEN check_violation THEN

                GET STACKED DIAGNOSTICS
                    failed_constraint = CONSTRAINT_NAME;

                IF failed_constraint IS DISTINCT FROM
                    test_case.expected_constraint
                THEN

                    RAISE EXCEPTION
                        'FAIL %: Expected %, received %',
                        test_case.test_id,
                        test_case.expected_constraint,
                        failed_constraint;

                END IF;

                passed := passed + 1;

                RAISE NOTICE
                    'PASS %: Rejected by %',
                    test_case.test_id,
                    failed_constraint;

        END;

    END LOOP;

    -- =================================================
    -- T27: LEGACY ORDER COMPATIBILITY
    -- =================================================

    INSERT INTO public.orders (
        user_id,
        total_amount,
        shipping_address,
        status,
        payment_status,
        inventory_deducted
    )
    VALUES (
        customer_id,
        499.00,
        'Synthetic legacy order address',
        'pending',
        'pending',
        FALSE
    );

    passed := passed + 1;

    RAISE NOTICE
        'PASS T27: Legacy order accepted';

    -- =================================================
    -- FINAL ASSERTIONS
    -- =================================================

    IF passed <> 10 THEN

        RAISE EXCEPTION
            'Expected 10 successful tests, received %',
            passed;

    END IF;

    IF (
        SELECT COUNT(*)
        FROM public.orders
    ) <> 2 THEN

        RAISE EXCEPTION
            'Unexpected number of accepted orders';

    END IF;

    RAISE NOTICE
        'SUCCESS: %/10 checkout constraint tests passed',
        passed;

END
$$;

-- =====================================================
-- 3. ROLLBACK ALL SYNTHETIC ORDERS
-- =====================================================

ROLLBACK;

SELECT COUNT(*) AS remaining_orders
FROM public.orders;

SELECT COUNT(*) AS remaining_order_items
FROM public.order_items;

SELECT COUNT(*) AS plants_with_reservations
FROM public.plants
WHERE reserved_stock <> 0;

-- =====================================================
-- END OF CHECKOUT IDEMPOTENCY CONSTRAINT TESTS
-- =====================================================
