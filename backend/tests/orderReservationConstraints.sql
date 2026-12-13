
-- =====================================================
-- THE PLANT PARK
-- ORDER IDEMPOTENCY AND RESERVATION CONSTRAINT TESTS
-- TESTS T09 - T17
-- =====================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- =====================================================
-- 1. DATABASE SAFETY GUARD
-- =====================================================

DO $$
BEGIN
    IF current_database() <> 'plant_park_integration_test'
       OR host(inet_server_addr()) IS NULL
       OR host(inet_server_addr()) NOT IN (
           '127.0.0.1',
           '::1'
       )
       OR inet_server_port() IS DISTINCT FROM 5432
    THEN
        RAISE EXCEPTION 'Unsafe integration database';
    END IF;

    RAISE NOTICE 'PASS: Database safety guard';
END
$$;

-- =====================================================
-- 2. AUTOMATED CONSTRAINT TESTS
-- =====================================================

DO $$
DECLARE
    customer_a INTEGER;
    customer_b INTEGER;
    test_plant INTEGER;
    order_a INTEGER;
    order_b INTEGER;

    test_key TEXT :=
        'migration010_test_' ||
        md5(random()::text || clock_timestamp()::text);

    passed INTEGER := 0;
    violated_constraint TEXT;

BEGIN

    -- Create synthetic customers.

    INSERT INTO public.users (name, email)
    VALUES (
        'Reservation Constraint Customer A',
        test_key || '_a@example.test'
    )
    RETURNING id INTO customer_a;

    INSERT INTO public.users (name, email)
    VALUES (
        'Reservation Constraint Customer B',
        test_key || '_b@example.test'
    )
    RETURNING id INTO customer_b;

    -- Create synthetic inventory.

    INSERT INTO public.plants (
        name,
        price,
        stock,
        reserved_stock,
        is_active
    )
    VALUES (
        'Order Reservation Constraint Test Plant',
        499.00,
        10,
        0,
        TRUE
    )
    RETURNING id INTO test_plant;

    -- Create initial pending order.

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
        customer_a,
        548.00,
        'Synthetic test address',
        'pending',
        'pending',
        FALSE,
        test_key,
        repeat('a', 64)
    )
    RETURNING id INTO order_a;

    -- =================================================
    -- T09: ZERO QUANTITY
    -- =================================================

    BEGIN

        INSERT INTO public.order_items (
            order_id,
            plant_id,
            quantity,
            price
        )
        VALUES (
            order_a,
            test_plant,
            0,
            499.00
        );

        RAISE EXCEPTION 'FAIL T09: Zero quantity accepted';

    EXCEPTION
        WHEN check_violation THEN

            GET STACKED DIAGNOSTICS
                violated_constraint = CONSTRAINT_NAME;

            IF violated_constraint <>
                'order_items_quantity_positive'
            THEN
                RAISE;
            END IF;

            passed := passed + 1;

            RAISE NOTICE
                'PASS T09: Zero quantity rejected';

    END;

    -- =================================================
    -- T10: NEGATIVE QUANTITY
    -- =================================================

    BEGIN

        INSERT INTO public.order_items (
            order_id,
            plant_id,
            quantity,
            price
        )
        VALUES (
            order_a,
            test_plant,
            -1,
            499.00
        );

        RAISE EXCEPTION
            'FAIL T10: Negative quantity accepted';

    EXCEPTION
        WHEN check_violation THEN

            GET STACKED DIAGNOSTICS
                violated_constraint = CONSTRAINT_NAME;

            IF violated_constraint <>
                'order_items_quantity_positive'
            THEN
                RAISE;
            END IF;

            passed := passed + 1;

            RAISE NOTICE
                'PASS T10: Negative quantity rejected';

    END;

    -- =================================================
    -- T11: DUPLICATE CUSTOMER IDEMPOTENCY KEY
    -- =================================================

    BEGIN

        INSERT INTO public.orders (
            user_id,
            total_amount,
            shipping_address,
            idempotency_key,
            checkout_fingerprint
        )
        VALUES (
            customer_a,
            548.00,
            'Synthetic test address',
            test_key,
            repeat('a', 64)
        );

        RAISE EXCEPTION
            'FAIL T11: Duplicate checkout key accepted';

    EXCEPTION
        WHEN unique_violation THEN

            GET STACKED DIAGNOSTICS
                violated_constraint = CONSTRAINT_NAME;

            IF violated_constraint <>
                'orders_customer_idempotency_unique'
            THEN
                RAISE;
            END IF;

            passed := passed + 1;

            RAISE NOTICE
                'PASS T11: Duplicate checkout key rejected';

    END;

    -- =================================================
    -- T12: SAME KEY FOR DIFFERENT CUSTOMERS
    -- =================================================

    INSERT INTO public.orders (
        user_id,
        total_amount,
        shipping_address,
        idempotency_key,
        checkout_fingerprint
    )
    VALUES (
        customer_b,
        548.00,
        'Synthetic test address',
        test_key,
        repeat('a', 64)
    )
    RETURNING id INTO order_b;

    IF order_b IS NULL OR order_b = order_a THEN

        RAISE EXCEPTION
            'FAIL T12: Customer-scoped idempotency';

    END IF;

    passed := passed + 1;

    RAISE NOTICE
        'PASS T12: Same key allowed for different customers';

    -- =================================================
    -- T13: INVALID RESERVATION STATUS
    -- =================================================

    BEGIN

        UPDATE public.orders
        SET reservation_status = 'invalid'
        WHERE id = order_a;

        RAISE EXCEPTION
            'FAIL T13: Invalid reservation status accepted';

    EXCEPTION
        WHEN check_violation THEN

            GET STACKED DIAGNOSTICS
                violated_constraint = CONSTRAINT_NAME;

            IF violated_constraint NOT IN (
                'orders_reservation_status_valid',
                'orders_reservation_state_consistent'
            ) THEN
                RAISE;
            END IF;

            passed := passed + 1;

            RAISE NOTICE
                'PASS T13: Invalid reservation status rejected';

    END;

    -- =================================================
    -- T14: ACTIVE RESERVATION WITHOUT TIMESTAMPS
    -- =================================================

    BEGIN

        UPDATE public.orders
        SET reservation_status = 'active'
        WHERE id = order_a;

        RAISE EXCEPTION
            'FAIL T14: Missing timestamps accepted';

    EXCEPTION
        WHEN check_violation THEN

            GET STACKED DIAGNOSTICS
                violated_constraint = CONSTRAINT_NAME;

            IF violated_constraint <>
                'orders_reservation_state_consistent'
            THEN
                RAISE;
            END IF;

            passed := passed + 1;

            RAISE NOTICE
                'PASS T14: Missing timestamps rejected';

    END;

    -- =================================================
    -- T15: INVALID RESERVATION EXPIRY
    -- =================================================

    BEGIN

        UPDATE public.orders
        SET
            reservation_status = 'active',
            reserved_at = NOW(),
            reservation_expires_at =
                NOW() - INTERVAL '1 minute'
        WHERE id = order_a;

        RAISE EXCEPTION
            'FAIL T15: Invalid expiry accepted';

    EXCEPTION
        WHEN check_violation THEN

            GET STACKED DIAGNOSTICS
                violated_constraint = CONSTRAINT_NAME;

            IF violated_constraint <>
                'orders_reservation_state_consistent'
            THEN
                RAISE;
            END IF;

            passed := passed + 1;

            RAISE NOTICE
                'PASS T15: Invalid expiry rejected';

    END;

    -- =================================================
    -- T16: CONSUMED RESERVATION WITHOUT PAYMENT
    -- =================================================

    BEGIN

        UPDATE public.orders
        SET
            reservation_status = 'consumed',
            reserved_at = NOW(),
            reservation_expires_at =
                NOW() + INTERVAL '15 minutes',
            inventory_deducted = TRUE,
            payment_status = 'pending'
        WHERE id = order_a;

        RAISE EXCEPTION
            'FAIL T16: Unpaid consumption accepted';

    EXCEPTION
        WHEN check_violation THEN

            GET STACKED DIAGNOSTICS
                violated_constraint = CONSTRAINT_NAME;

            IF violated_constraint <>
                'orders_reservation_state_consistent'
            THEN
                RAISE;
            END IF;

            passed := passed + 1;

            RAISE NOTICE
                'PASS T16: Unpaid consumption rejected';

    END;

    -- =================================================
    -- T17: RELEASE WITHOUT RELEASE TIMESTAMP
    -- =================================================

    BEGIN

        UPDATE public.orders
        SET
            reservation_status = 'released',
            reserved_at = NOW(),
            reservation_expires_at =
                NOW() + INTERVAL '15 minutes',
            reservation_released_at = NULL,
            inventory_deducted = FALSE
        WHERE id = order_a;

        RAISE EXCEPTION
            'FAIL T17: Missing release timestamp accepted';

    EXCEPTION
        WHEN check_violation THEN

            GET STACKED DIAGNOSTICS
                violated_constraint = CONSTRAINT_NAME;

            IF violated_constraint <>
                'orders_reservation_state_consistent'
            THEN
                RAISE;
            END IF;

            passed := passed + 1;

            RAISE NOTICE
                'PASS T17: Missing release timestamp rejected';

    END;

    -- =================================================
    -- FINAL TEST SUMMARY
    -- =================================================

    IF passed <> 9 THEN

        RAISE EXCEPTION
            'Expected 9 passed tests, got %',
            passed;

    END IF;

    RAISE NOTICE '====================================';

    RAISE NOTICE
        'ORDER RESERVATION TESTS: %/9 PASSED',
        passed;

    RAISE NOTICE '====================================';

END
$$;

-- =====================================================
-- 3. REMOVE ALL SYNTHETIC DATA
-- =====================================================

ROLLBACK;

SELECT COUNT(*) AS remaining_test_customers
FROM public.users
WHERE name IN (
    'Reservation Constraint Customer A',
    'Reservation Constraint Customer B'
);

SELECT COUNT(*) AS remaining_test_plants
FROM public.plants
WHERE name = 'Order Reservation Constraint Test Plant';
