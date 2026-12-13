-- ==================================================
-- THE PLANT PARK
-- H.7.5(B): Synthetic Fulfillment Fixtures
-- LOCAL INTEGRATION DATABASE ONLY
-- All fixture changes are rolled back
-- ==================================================

\set ON_ERROR_STOP on

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- ==================================================
-- 1. DATABASE SAFETY
-- ==================================================

DO $$
BEGIN

    IF current_database()
        IS DISTINCT FROM 'plant_park_integration_test'
    THEN
        RAISE EXCEPTION 'Unsafe database name';
    END IF;

    IF host(inet_server_addr())
        IS DISTINCT FROM '127.0.0.1'
    THEN
        RAISE EXCEPTION 'Unsafe database host';
    END IF;

    IF inet_server_port() IS DISTINCT FROM 5432
    THEN
        RAISE EXCEPTION 'Unsafe database port';
    END IF;

    IF NOT pg_try_advisory_xact_lock(20261206, 104)
    THEN
        RAISE EXCEPTION 'Integration operation already active';
    END IF;

    RAISE NOTICE 'Database safety: PASSED';

END;
$$;

LOCK TABLE
    public.orders,
    public.order_items,
    public.cart_items,
    public.favorites,
    public.plants,
    public.payment_attempts,
    public.payment_transactions,
    public.payment_webhook_events,
    public.order_fulfillments
IN ACCESS EXCLUSIVE MODE;

LOCK TABLE public.users IN SHARE MODE;

-- ==================================================
-- 2. BASELINE VALIDATION
-- ==================================================

DO $$
DECLARE

    target_table text;
    row_count bigint;

BEGIN

    FOREACH target_table IN ARRAY ARRAY[
        'orders',
        'order_items',
        'cart_items',
        'favorites',
        'payment_attempts',
        'payment_transactions',
        'payment_webhook_events',
        'order_fulfillments'
    ]
    LOOP

        EXECUTE format(
            'SELECT count(*) FROM public.%I',
            target_table
        )
        INTO row_count;

        IF row_count <> 0
        THEN
            RAISE EXCEPTION
                'Unsafe existing data in %',
                target_table;
        END IF;

    END LOOP;

    IF (SELECT count(*) FROM public.users) <> 2
    THEN
        RAISE EXCEPTION 'Unexpected customer count';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM public.users
        WHERE id = 1
          AND email = 'customer-a@example.test'
    )
    THEN
        RAISE EXCEPTION 'Synthetic customer missing';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM public.users
        WHERE id = 2
          AND email = 'customer-b@example.test'
    )
    THEN
        RAISE EXCEPTION 'Second synthetic customer missing';
    END IF;

    IF (SELECT count(*) FROM public.plants) <> 3
    THEN
        RAISE EXCEPTION 'Unexpected plant count';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM public.plants
        WHERE reserved_stock IS DISTINCT FROM 0
           OR stock IS NULL
           OR stock < 0
    )
    THEN
        RAISE EXCEPTION 'Unsafe inventory baseline';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM public.plants
        WHERE id = 1
          AND name = 'Test Monstera'
          AND price = 499.00
          AND stock = 10
          AND reserved_stock = 0
          AND is_active IS TRUE
    )
    THEN
        RAISE EXCEPTION 'Monstera fixture differs';
    END IF;

    RAISE NOTICE 'Synthetic baseline: PASSED';

END;
$$;

-- ==================================================
-- 3. TEMPORARY REFERENCE STORAGE
-- ==================================================

CREATE TEMP TABLE fixture_references (

    order_id integer NOT NULL,

    attempt_id bigint NOT NULL,

    transaction_id bigint NOT NULL,

    provider_order_id varchar(100) NOT NULL,

    provider_payment_id varchar(100) NOT NULL

) ON COMMIT DROP;

-- ==================================================
-- 4. CREATE SYNTHETIC FIXTURES
-- ==================================================

DO $$
DECLARE

    v_order_id integer;

    v_attempt_id bigint;

    v_transaction_id bigint;

    v_reserved_at timestamptz :=
        clock_timestamp();

    v_provider_order_id text :=
        'order_TPPFixture001';

    v_provider_payment_id text :=
        'pay_TPPFixture001';

    v_updated integer;

BEGIN

    -- Reserve three plants.

    UPDATE public.plants
    SET reserved_stock = reserved_stock + 3
    WHERE id = 1
      AND is_active IS TRUE
      AND stock - reserved_stock >= 3;

    GET DIAGNOSTICS v_updated = ROW_COUNT;

    IF v_updated <> 1
    THEN
        RAISE EXCEPTION 'Inventory reservation failed';
    END IF;

    RAISE NOTICE 'Inventory reservation: PASSED';

    -- Create pending order.

    INSERT INTO public.orders (

        user_id,
        total_amount,
        shipping_address,
        status,
        payment_status,
        inventory_deducted,
        subtotal_amount,
        bundle_discount,
        percentage_discount,
        shipping_fee,
        idempotency_key,
        checkout_fingerprint,
        reservation_status,
        reserved_at,
        reservation_expires_at

    ) VALUES (

        1,
        1497.00,
        'Synthetic integration address - not a real delivery',
        'pending',
        'pending',
        FALSE,
        1497.00,
        0.00,
        0.00,
        0.00,
        'tpp_fulfillment_fixture_001',
        repeat('a', 64),
        'active',
        v_reserved_at,
        v_reserved_at + interval '15 minutes'

    )
    RETURNING id INTO v_order_id;

    RAISE NOTICE 'Pending order: PASSED';

    -- Create purchased order items.

    INSERT INTO public.order_items (

        order_id,
        plant_id,
        quantity,
        price

    ) VALUES (

        v_order_id,
        1,
        3,
        499.00

    );

    RAISE NOTICE 'Order items: PASSED';

    -- Create cart fixtures.
    -- Customer A has five Monstera plants.
    -- Customer B has two Monstera plants.

    INSERT INTO public.cart_items (

        user_id,
        plant_id,
        quantity

    ) VALUES

        (1, 1, 5),
        (2, 1, 2);

    RAISE NOTICE 'Cart fixtures: PASSED';

    -- Create captured payment attempt.

    INSERT INTO public.payment_attempts (

        order_id,
        receipt,
        amount_paise,
        currency,
        razorpay_order_id,
        state,
        provider_linked_at

    ) VALUES (

        v_order_id,
        'tpp_fixture_receipt_001',
        149700,
        'INR',
        v_provider_order_id,
        'captured',
        statement_timestamp()

    )
    RETURNING id INTO v_attempt_id;

    RAISE NOTICE 'Payment attempt: PASSED';

    -- Create observed captured payment.

    INSERT INTO public.payment_transactions (

        payment_attempt_id,
        razorpay_payment_id,
        amount_paise,
        currency,
        provider_status,
        processing_status,
        amount_refunded_paise

    ) VALUES (

        v_attempt_id,
        v_provider_payment_id,
        149700,
        'INR',
        'captured',
        'observed',
        0

    )
    RETURNING id INTO v_transaction_id;

    RAISE NOTICE 'Payment transaction: PASSED';

    -- Preserve references for validation.

    INSERT INTO fixture_references VALUES (

        v_order_id,
        v_attempt_id,
        v_transaction_id,
        v_provider_order_id,
        v_provider_payment_id

    );

    RAISE NOTICE 'Fixture references: PASSED';

END;
$$;

-- ==================================================
-- 5. VALIDATE ALL FIXTURE RELATIONSHIPS
-- ==================================================

DO $$
DECLARE

    fixture record;

BEGIN

    SELECT *
    INTO STRICT fixture
    FROM fixture_references;

    -- T01: Order state.

    IF NOT EXISTS (
        SELECT 1
        FROM public.orders
        WHERE id = fixture.order_id
          AND user_id = 1
          AND total_amount = 1497.00
          AND status = 'pending'
          AND payment_status = 'pending'
          AND inventory_deducted IS FALSE
          AND reservation_status = 'active'
    )
    THEN
        RAISE EXCEPTION 'T01: Invalid order state';
    END IF;

    RAISE NOTICE 'T01 Order state: PASS';

    -- T02: Order item quantity and pricing.

    IF NOT EXISTS (
        SELECT 1
        FROM public.order_items
        WHERE order_id = fixture.order_id
          AND plant_id = 1
          AND quantity = 3
          AND price = 499.00
    )
    THEN
        RAISE EXCEPTION 'T02: Invalid order items';
    END IF;

    RAISE NOTICE 'T02 Order items: PASS';

    -- T03: Physical inventory unchanged.

    IF NOT EXISTS (
        SELECT 1
        FROM public.plants
        WHERE id = 1
          AND stock = 10
    )
    THEN
        RAISE EXCEPTION 'T03: Physical stock changed';
    END IF;

    RAISE NOTICE 'T03 Physical stock: PASS';

    -- T04: Reservation quantity.

    IF NOT EXISTS (
        SELECT 1
        FROM public.plants
        WHERE id = 1
          AND reserved_stock = 3
    )
    THEN
        RAISE EXCEPTION 'T04: Invalid reservation';
    END IF;

    RAISE NOTICE 'T04 Reserved stock: PASS';

    -- T05: Available stock.

    IF NOT EXISTS (
        SELECT 1
        FROM public.plants
        WHERE id = 1
          AND stock - reserved_stock = 7
    )
    THEN
        RAISE EXCEPTION 'T05: Invalid available stock';
    END IF;

    RAISE NOTICE 'T05 Available stock: PASS';

    -- T06: Live reservation.

    IF NOT EXISTS (
        SELECT 1
        FROM public.orders
        WHERE id = fixture.order_id
          AND reservation_expires_at >
              clock_timestamp()
          AND reservation_expires_at - reserved_at =
              interval '15 minutes'
    )
    THEN
        RAISE EXCEPTION 'T06: Invalid reservation expiry';
    END IF;

    RAISE NOTICE 'T06 Reservation expiry: PASS';

    -- T07: Payment attempt binding.

    IF NOT EXISTS (
        SELECT 1
        FROM public.payment_attempts
        WHERE id = fixture.attempt_id
          AND order_id = fixture.order_id
          AND amount_paise = 149700
          AND currency = 'INR'
          AND state = 'captured'
          AND razorpay_order_id =
              fixture.provider_order_id
    )
    THEN
        RAISE EXCEPTION 'T07: Invalid payment attempt';
    END IF;

    RAISE NOTICE 'T07 Payment attempt: PASS';

    -- T08: Payment transaction binding.

    IF NOT EXISTS (
        SELECT 1
        FROM public.payment_transactions
        WHERE id = fixture.transaction_id
          AND payment_attempt_id = fixture.attempt_id
          AND razorpay_payment_id =
              fixture.provider_payment_id
          AND amount_paise = 149700
          AND currency = 'INR'
          AND provider_status = 'captured'
          AND processing_status = 'observed'
          AND amount_refunded_paise = 0
    )
    THEN
        RAISE EXCEPTION 'T08: Invalid payment transaction';
    END IF;

    RAISE NOTICE 'T08 Payment transaction: PASS';

    -- T09: End-to-end financial consistency.

    IF NOT EXISTS (
        SELECT 1
        FROM public.orders o
        JOIN public.payment_attempts a
          ON a.order_id = o.id
        JOIN public.payment_transactions t
          ON t.payment_attempt_id = a.id
        WHERE o.id = fixture.order_id
          AND o.total_amount * 100 = a.amount_paise
          AND a.amount_paise = t.amount_paise
          AND a.currency = t.currency
    )
    THEN
        RAISE EXCEPTION 'T09: Payment amount mismatch';
    END IF;

    RAISE NOTICE 'T09 Financial consistency: PASS';

    -- T10: Customer A cart.

    IF NOT EXISTS (
        SELECT 1
        FROM public.cart_items
        WHERE user_id = 1
          AND plant_id = 1
          AND quantity = 5
    )
    THEN
        RAISE EXCEPTION 'T10: Customer A cart missing';
    END IF;

    RAISE NOTICE 'T10 Customer A cart: PASS';

    -- T11: Customer B cart.

    IF NOT EXISTS (
        SELECT 1
        FROM public.cart_items
        WHERE user_id = 2
          AND plant_id = 1
          AND quantity = 2
    )
    THEN
        RAISE EXCEPTION 'T11: Customer B cart missing';
    END IF;

    RAISE NOTICE 'T11 Customer B cart: PASS';

    -- T12: Reservation consistency.

    IF EXISTS (

        SELECT 1

        FROM public.plants p

        LEFT JOIN (

            SELECT
                oi.plant_id,
                SUM(oi.quantity) AS expected_reserved

            FROM public.order_items oi

            JOIN public.orders o
              ON o.id = oi.order_id

            WHERE o.reservation_status = 'active'

            GROUP BY oi.plant_id

        ) r ON r.plant_id = p.id

        WHERE p.reserved_stock <>
            COALESCE(r.expected_reserved, 0)

    )
    THEN
        RAISE EXCEPTION 'T12: Reservation inconsistency';
    END IF;

    RAISE NOTICE 'T12 Reservation consistency: PASS';

    -- T13: No fulfillment marker before fulfillment.

    IF EXISTS (
        SELECT 1 FROM public.order_fulfillments
    )
    THEN
        RAISE EXCEPTION 'T13: Unexpected fulfillment';
    END IF;

    RAISE NOTICE 'T13 Empty fulfillment ledger: PASS';

    -- T14: No webhook events.

    IF EXISTS (
        SELECT 1 FROM public.payment_webhook_events
    )
    THEN
        RAISE EXCEPTION 'T14: Unexpected webhook event';
    END IF;

    RAISE NOTICE 'T14 Empty webhook ledger: PASS';

    -- T15: Exact fixture counts.

    IF (SELECT count(*) FROM public.orders) <> 1
       OR (SELECT count(*) FROM public.order_items) <> 1
       OR (SELECT count(*) FROM public.cart_items) <> 2
       OR (SELECT count(*) FROM public.payment_attempts) <> 1
       OR (SELECT count(*) FROM public.payment_transactions) <> 1
    THEN
        RAISE EXCEPTION 'T15: Unexpected fixture counts';
    END IF;

    RAISE NOTICE 'T15 Fixture counts: PASS';

END;
$$;

-- ==================================================
-- 6. DISPLAY SYNTHETIC FIXTURES
-- ==================================================

SELECT * FROM fixture_references;

SELECT
    id,
    user_id,
    total_amount,
    status,
    payment_status,
    reservation_status,
    inventory_deducted
FROM public.orders;

SELECT
    id,
    name,
    stock,
    reserved_stock,
    stock - reserved_stock AS available_stock
FROM public.plants
ORDER BY id;

SELECT
    id,
    order_id,
    amount_paise,
    currency,
    state
FROM public.payment_attempts;

SELECT
    id,
    payment_attempt_id,
    amount_paise,
    provider_status,
    processing_status,
    amount_refunded_paise
FROM public.payment_transactions;

SELECT
    user_id,
    plant_id,
    quantity
FROM public.cart_items
ORDER BY user_id, plant_id;

SELECT
    15 AS tests_passed,
    0 AS tests_failed;

-- ==================================================
-- 7. ROLLBACK ALL FIXTURE DATA
-- ==================================================

ROLLBACK;

\echo ===== SYNTHETIC FULFILLMENT FIXTURES PASSED =====