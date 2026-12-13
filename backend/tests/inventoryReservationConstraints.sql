
-- =====================================================
-- THE PLANT PARK
-- INVENTORY RESERVATION CONSTRAINT TESTS
-- STAGE A: PHYSICAL AND RESERVED INVENTORY
-- =====================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Database safety guard.

DO $$
BEGIN
    IF current_database() <> 'plant_park_integration_test'
       OR host(inet_server_addr()) IS NULL
       OR host(inet_server_addr()) NOT IN ('127.0.0.1', '::1')
       OR inet_server_port() IS DISTINCT FROM 5432
    THEN
        RAISE EXCEPTION 'Unsafe integration database';
    END IF;

    RAISE NOTICE 'PASS: Database safety guard';
END
$$;

-- Inventory constraint verification.

DO $$
DECLARE
    test_plant_id INTEGER;
    passed INTEGER := 0;
BEGIN

    -- Create a synthetic plant.

    INSERT INTO public.plants (
        name,
        price,
        stock,
        reserved_stock,
        is_active
    )
    VALUES (
        'Migration 010 Constraint Test Plant',
        499.00,
        10,
        0,
        TRUE
    )
    RETURNING id INTO test_plant_id;

    -- T01: Negative physical stock.

    BEGIN
        UPDATE public.plants
        SET stock = -1
        WHERE id = test_plant_id;

        RAISE EXCEPTION 'FAIL T01: Negative stock accepted';

    EXCEPTION
        WHEN check_violation THEN
            passed := passed + 1;
            RAISE NOTICE 'PASS T01: Negative stock rejected';
    END;

    -- T02: Negative reserved stock.

    BEGIN
        UPDATE public.plants
        SET reserved_stock = -1
        WHERE id = test_plant_id;

        RAISE EXCEPTION 'FAIL T02: Negative reservation accepted';

    EXCEPTION
        WHEN check_violation THEN
            passed := passed + 1;
            RAISE NOTICE 'PASS T02: Negative reservation rejected';
    END;

    -- T03: Reservation exceeding physical stock.

    BEGIN
        UPDATE public.plants
        SET reserved_stock = 11
        WHERE id = test_plant_id;

        RAISE EXCEPTION 'FAIL T03: Excess reservation accepted';

    EXCEPTION
        WHEN check_violation THEN
            passed := passed + 1;
            RAISE NOTICE 'PASS T03: Excess reservation rejected';
    END;

    -- T04: NULL physical stock.

    BEGIN
        UPDATE public.plants
        SET stock = NULL
        WHERE id = test_plant_id;

        RAISE EXCEPTION 'FAIL T04: NULL stock accepted';

    EXCEPTION
        WHEN not_null_violation THEN
            passed := passed + 1;
            RAISE NOTICE 'PASS T04: NULL stock rejected';
    END;

    -- T05: Valid reservation.

    UPDATE public.plants
    SET reserved_stock = 4
    WHERE id = test_plant_id;

    IF NOT EXISTS (
        SELECT 1
        FROM public.plants
        WHERE id = test_plant_id
          AND stock = 10
          AND reserved_stock = 4
          AND stock - reserved_stock = 6
    ) THEN
        RAISE EXCEPTION 'FAIL T05: Valid reservation';
    END IF;

    passed := passed + 1;

    RAISE NOTICE 'PASS T05: Valid reservation accepted';

    -- T06: Fully reserved inventory.

    UPDATE public.plants
    SET reserved_stock = 10
    WHERE id = test_plant_id;

    IF NOT EXISTS (
        SELECT 1
        FROM public.plants
        WHERE id = test_plant_id
          AND stock - reserved_stock = 0
    ) THEN
        RAISE EXCEPTION 'FAIL T06: Fully reserved inventory';
    END IF;

    passed := passed + 1;

    RAISE NOTICE 'PASS T06: Zero available stock accepted';

    -- T07: Physical stock below reserved stock.

    BEGIN
        UPDATE public.plants
        SET stock = 9
        WHERE id = test_plant_id;

        RAISE EXCEPTION 'FAIL T07: Unsafe stock reduction accepted';

    EXCEPTION
        WHEN check_violation THEN
            passed := passed + 1;
            RAISE NOTICE 'PASS T07: Unsafe stock reduction rejected';
    END;

    -- T08: Release reservation.

    UPDATE public.plants
    SET reserved_stock = 0
    WHERE id = test_plant_id;

    IF NOT EXISTS (
        SELECT 1
        FROM public.plants
        WHERE id = test_plant_id
          AND stock = 10
          AND reserved_stock = 0
    ) THEN
        RAISE EXCEPTION 'FAIL T08: Reservation release';
    END IF;

    passed := passed + 1;

    RAISE NOTICE 'PASS T08: Reservation released';

    -- Final test summary.

    IF passed <> 8 THEN
        RAISE EXCEPTION 'Expected 8 passed tests, got %', passed;
    END IF;

    RAISE NOTICE '======================================';
    RAISE NOTICE 'INVENTORY CONSTRAINT TESTS: %/8 PASSED', passed;
    RAISE NOTICE '======================================';

END
$$;

-- Remove synthetic test records and changes.

ROLLBACK;

SELECT COUNT(*) AS remaining_test_plants
FROM public.plants
WHERE name = 'Migration 010 Constraint Test Plant';
