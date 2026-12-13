-- ==================================================
-- THE PLANT PARK
-- H.7.2(B): Order Fulfillment Constraint Tests
-- LOCAL INTEGRATION DATABASE ONLY
-- ==================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- ==================================================
-- 1. DATABASE SAFETY
-- ==================================================

DO $guard$
BEGIN
    IF current_database() <> 'plant_park_integration_test'
       OR host(inet_server_addr()) IS DISTINCT FROM '127.0.0.1'
       OR inet_server_port() IS DISTINCT FROM 5432
    THEN
        RAISE EXCEPTION 'Unsafe database identity';
    END IF;

    IF NOT pg_try_advisory_xact_lock(20261206, 104)
    THEN
        RAISE EXCEPTION 'Integration database busy';
    END IF;

    IF to_regclass('public.order_fulfillments') IS NULL
    THEN
        RAISE EXCEPTION 'Migration 013 missing';
    END IF;
END
$guard$;

LOCK TABLE
    public.orders,
    public.order_items,
    public.cart_items,
    public.payment_attempts,
    public.payment_transactions,
    public.payment_webhook_events,
    public.order_fulfillments
IN ACCESS EXCLUSIVE MODE;

LOCK TABLE public.users, public.plants IN SHARE MODE;

DO $guard$
BEGIN
    IF EXISTS (SELECT 1 FROM public.orders)
       OR EXISTS (SELECT 1 FROM public.order_items)
       OR EXISTS (SELECT 1 FROM public.cart_items)
       OR EXISTS (SELECT 1 FROM public.payment_attempts)
       OR EXISTS (SELECT 1 FROM public.payment_transactions)
       OR EXISTS (SELECT 1 FROM public.payment_webhook_events)
       OR EXISTS (SELECT 1 FROM public.order_fulfillments)
    THEN
        RAISE EXCEPTION 'Residual transaction data exists';
    END IF;

    IF (SELECT COUNT(*) FROM public.users) <> 2
       OR (
           SELECT COUNT(*)
           FROM public.users
           WHERE email IN (
               'customer-a@example.test',
               'customer-b@example.test'
           )
       ) <> 2
    THEN
        RAISE EXCEPTION 'Unexpected customer fixtures';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM public.plants
        WHERE reserved_stock IS DISTINCT FROM 0
           OR stock IS NULL
           OR stock < 0
    )
    THEN
        RAISE EXCEPTION 'Inventory inconsistency';
    END IF;

    RAISE NOTICE 'Database safety checks: PASSED';
END
$guard$;

-- ==================================================
-- 2. TEST RESULT STORAGE
-- ==================================================

CREATE TEMP TABLE fulfillment_test_results (
    test_name TEXT PRIMARY KEY,
    result TEXT NOT NULL
) ON COMMIT DROP;

-- ==================================================
-- 3. EXPECTED ERROR TEST HELPER
-- ==================================================

CREATE FUNCTION pg_temp.expect_error(
    p_test_name TEXT,
    p_sql TEXT,
    p_expected_state TEXT,
    p_expected_constraint TEXT DEFAULT NULL
)
RETURNS VOID
LANGUAGE plpgsql
AS $function$
DECLARE
    v_state TEXT;
    v_constraint TEXT;
BEGIN
    BEGIN
        EXECUTE p_sql;

    EXCEPTION WHEN OTHERS THEN

        GET STACKED DIAGNOSTICS
            v_state = RETURNED_SQLSTATE,
            v_constraint = CONSTRAINT_NAME;

        IF v_state IS NULL OR NOT (v_state = ANY(string_to_array(p_expected_state, '|')))
        THEN
            RAISE EXCEPTION
                'FAIL: %, expected SQLSTATE %, received %',
                p_test_name,
                p_expected_state,
                v_state;
        END IF;

        IF p_expected_constraint IS NOT NULL
           AND v_constraint IS DISTINCT FROM p_expected_constraint
        THEN
            RAISE EXCEPTION
                'FAIL: %, expected constraint %, received %',
                p_test_name,
                p_expected_constraint,
                v_constraint;
        END IF;

        INSERT INTO fulfillment_test_results
        VALUES (p_test_name, 'PASS');

        RAISE NOTICE 'PASS: %', p_test_name;

        RETURN;
    END;

    RAISE EXCEPTION
        'FAIL: % unexpectedly succeeded',
        p_test_name;
END
$function$;

-- ==================================================
-- 4. CREATE SYNTHETIC PAYMENT FIXTURES
-- ==================================================

DO $tests$
DECLARE
    v_user INTEGER;

    v_order_a INTEGER;
    v_order_b INTEGER;
    v_order_c INTEGER;

    v_attempt_a BIGINT;
    v_attempt_b BIGINT;
    v_attempt_c BIGINT;
    v_attempt_a2 BIGINT;

    v_txn_a BIGINT;
    v_txn_b BIGINT;
    v_txn_c BIGINT;
    v_txn_a2 BIGINT;

    v_marker BIGINT;

BEGIN

    SELECT id INTO STRICT v_user
    FROM public.users
    WHERE email = 'customer-a@example.test';

    INSERT INTO public.orders (
        user_id,
        total_amount,
        shipping_address
    )
    VALUES (
        v_user,
        548.00,
        'Synthetic fulfillment test address A'
    )
    RETURNING id INTO v_order_a;

    INSERT INTO public.orders (
        user_id,
        total_amount,
        shipping_address
    )
    VALUES (
        v_user,
        548.00,
        'Synthetic fulfillment test address B'
    )
    RETURNING id INTO v_order_b;

    INSERT INTO public.orders (
        user_id,
        total_amount,
        shipping_address
    )
    VALUES (
        v_user,
        548.00,
        'Synthetic fulfillment test address C'
    )
    RETURNING id INTO v_order_c;

    -- Closed historical attempt A2.

    INSERT INTO public.payment_attempts (
        order_id,
        receipt,
        amount_paise,
        currency,
        state,
        closed_at
    )
    VALUES (
        v_order_a,
        'fulfillment_test_a2',
        54800,
        'INR',
        'closed',
        statement_timestamp()
    )
    RETURNING id INTO v_attempt_a2;

    -- Current payment attempts.

    INSERT INTO public.payment_attempts (
        order_id,
        receipt,
        amount_paise,
        currency,
        razorpay_order_id,
        state,
        provider_linked_at
    )
    VALUES (
        v_order_a,
        'fulfillment_test_a',
        54800,
        'INR',
        'order_FulfillmentTestA',
        'captured',
        statement_timestamp()
    )
    RETURNING id INTO v_attempt_a;

    INSERT INTO public.payment_attempts (
        order_id,
        receipt,
        amount_paise,
        currency,
        razorpay_order_id,
        state,
        provider_linked_at
    )
    VALUES (
        v_order_b,
        'fulfillment_test_b',
        54800,
        'INR',
        'order_FulfillmentTestB',
        'captured',
        statement_timestamp()
    )
    RETURNING id INTO v_attempt_b;

    INSERT INTO public.payment_attempts (
        order_id,
        receipt,
        amount_paise,
        currency,
        razorpay_order_id,
        state,
        provider_linked_at
    )
    VALUES (
        v_order_c,
        'fulfillment_test_c',
        54800,
        'INR',
        'order_FulfillmentTestC',
        'captured',
        statement_timestamp()
    )
    RETURNING id INTO v_attempt_c;

    -- Synthetic payment transactions.
    -- No actual Razorpay requests are made.

    INSERT INTO public.payment_transactions (
        payment_attempt_id,
        razorpay_payment_id,
        amount_paise,
        currency,
        provider_status
    )
    VALUES (
        v_attempt_a,
        'pay_FulfillmentTestA',
        54800,
        'INR',
        'captured'
    )
    RETURNING id INTO v_txn_a;

    INSERT INTO public.payment_transactions (
        payment_attempt_id,
        razorpay_payment_id,
        amount_paise,
        currency,
        provider_status
    )
    VALUES (
        v_attempt_b,
        'pay_FulfillmentTestB',
        54800,
        'INR',
        'captured'
    )
    RETURNING id INTO v_txn_b;

    INSERT INTO public.payment_transactions (
        payment_attempt_id,
        razorpay_payment_id,
        amount_paise,
        currency,
        provider_status
    )
    VALUES (
        v_attempt_c,
        'pay_FulfillmentTestC',
        54800,
        'INR',
        'captured'
    )
    RETURNING id INTO v_txn_c;

    INSERT INTO public.payment_transactions (
        payment_attempt_id,
        razorpay_payment_id,
        amount_paise,
        currency,
        provider_status
    )
    VALUES (
        v_attempt_a2,
        'pay_FulfillmentTestA2',
        54800,
        'INR',
        'captured'
    )
    RETURNING id INTO v_txn_a2;

    -- ==============================================
    -- T01: VALID FULFILLMENT
    -- ==============================================

    INSERT INTO public.order_fulfillments (
        order_id,
        payment_attempt_id,
        payment_transaction_id,
        amount_paise,
        currency
    )
    VALUES (
        v_order_a,
        v_attempt_a,
        v_txn_a,
        54800,
        'INR'
    )
    RETURNING id INTO v_marker;

    IF v_marker IS NULL THEN
        RAISE EXCEPTION 'Valid insertion failed';
    END IF;

    INSERT INTO fulfillment_test_results
    VALUES ('T01 Valid fulfillment insertion', 'PASS');

    -- ==============================================
    -- T02: DUPLICATE ORDER
    -- ==============================================

    PERFORM pg_temp.expect_error(
        'T02 Duplicate order fulfillment',
        format(
            'INSERT INTO public.order_fulfillments
             (order_id,payment_attempt_id,
              payment_transaction_id,amount_paise,currency)
             VALUES (%s,%s,%s,54800,''INR'')',
            v_order_a,
            v_attempt_a2,
            v_txn_a2
        ),
        '23505',
        'order_fulfillments_order_key'
    );

    -- ==============================================
    -- T03: EXACT DUPLICATE
    -- ==============================================

    PERFORM pg_temp.expect_error(
        'T03 Exact duplicate fulfillment',
        format(
            'INSERT INTO public.order_fulfillments
             (order_id,payment_attempt_id,
              payment_transaction_id,amount_paise,currency)
             VALUES (%s,%s,%s,54800,''INR'')',
            v_order_a,
            v_attempt_a,
            v_txn_a
        ),
        '23505'
    );

    -- ==============================================
    -- T04: INVALID ORDER REFERENCE
    -- ==============================================

    PERFORM pg_temp.expect_error(
        'T04 Invalid order reference',
        format(
            'INSERT INTO public.order_fulfillments
             (order_id,payment_attempt_id,
              payment_transaction_id,amount_paise,currency)
             VALUES (-1,%s,%s,54800,''INR'')',
            v_attempt_b,
            v_txn_b
        ),
        '23503'
    );

    -- ==============================================
    -- T05: INVALID ATTEMPT REFERENCE
    -- ==============================================

    PERFORM pg_temp.expect_error(
        'T05 Invalid attempt reference',
        format(
            'INSERT INTO public.order_fulfillments
             (order_id,payment_attempt_id,
              payment_transaction_id,amount_paise,currency)
             VALUES (%s,-1,%s,54800,''INR'')',
            v_order_b,
            v_txn_b
        ),
        '23503'
    );

    -- ==============================================
    -- T06: INVALID TRANSACTION REFERENCE
    -- ==============================================

    PERFORM pg_temp.expect_error(
        'T06 Invalid transaction reference',
        format(
            'INSERT INTO public.order_fulfillments
             (order_id,payment_attempt_id,
              payment_transaction_id,amount_paise,currency)
             VALUES (%s,%s,-1,54800,''INR'')',
            v_order_b,
            v_attempt_b
        ),
        '23503',
        'order_fulfillments_transaction_fkey'
    );

    -- ==============================================
    -- T07: WRONG ORDER FOR PAYMENT ATTEMPT
    -- ==============================================

    PERFORM pg_temp.expect_error(
        'T07 Mismatched order and attempt',
        format(
            'INSERT INTO public.order_fulfillments
             (order_id,payment_attempt_id,
              payment_transaction_id,amount_paise,currency)
             VALUES (%s,%s,%s,54800,''INR'')',
            v_order_b,
            v_attempt_c,
            v_txn_c
        ),
        '23503',
        'order_fulfillments_attempt_fkey'
    );

    -- ==============================================
    -- T08: WRONG TRANSACTION FOR ATTEMPT
    -- ==============================================

    PERFORM pg_temp.expect_error(
        'T08 Mismatched attempt and transaction',
        format(
            'INSERT INTO public.order_fulfillments
             (order_id,payment_attempt_id,
              payment_transaction_id,amount_paise,currency)
             VALUES (%s,%s,%s,54800,''INR'')',
            v_order_b,
            v_attempt_b,
            v_txn_c
        ),
        '23503',
        'order_fulfillments_transaction_fkey'
    );

    -- ==============================================
    -- T09: MISMATCHED PAYMENT AMOUNT
    -- ==============================================

    PERFORM pg_temp.expect_error(
        'T09 Mismatched amount',
        format(
            'INSERT INTO public.order_fulfillments
             (order_id,payment_attempt_id,
              payment_transaction_id,amount_paise,currency)
             VALUES (%s,%s,%s,54900,''INR'')',
            v_order_b,
            v_attempt_b,
            v_txn_b
        ),
        '23503'
    );

    -- ==============================================
    -- T10: ZERO AMOUNT
    -- ==============================================

    PERFORM pg_temp.expect_error(
        'T10 Zero amount',
        format(
            'INSERT INTO public.order_fulfillments
             (order_id,payment_attempt_id,
              payment_transaction_id,amount_paise,currency)
             VALUES (%s,%s,%s,0,''INR'')',
            v_order_b,
            v_attempt_b,
            v_txn_b
        ),
        '23514',
        'order_fulfillments_amount_check'
    );

    -- ==============================================
    -- T11: NEGATIVE AMOUNT
    -- ==============================================

    PERFORM pg_temp.expect_error(
        'T11 Negative amount',
        format(
            'INSERT INTO public.order_fulfillments
             (order_id,payment_attempt_id,
              payment_transaction_id,amount_paise,currency)
             VALUES (%s,%s,%s,-100,''INR'')',
            v_order_b,
            v_attempt_b,
            v_txn_b
        ),
        '23514',
        'order_fulfillments_amount_check'
    );

    -- ==============================================
    -- T12: AMOUNT OVERFLOW
    -- ==============================================

    PERFORM pg_temp.expect_error(
        'T12 Amount exceeds maximum',
        format(
            'INSERT INTO public.order_fulfillments
             (order_id,payment_attempt_id,
              payment_transaction_id,amount_paise,currency)
             VALUES (%s,%s,%s,10000000000,''INR'')',
            v_order_b,
            v_attempt_b,
            v_txn_b
        ),
        '23514',
        'order_fulfillments_amount_check'
    );

    -- ==============================================
    -- T13: UNSUPPORTED CURRENCY
    -- ==============================================

    PERFORM pg_temp.expect_error(
        'T13 Unsupported currency',
        format(
            'INSERT INTO public.order_fulfillments
             (order_id,payment_attempt_id,
              payment_transaction_id,amount_paise,currency)
             VALUES (%s,%s,%s,54800,''USD'')',
            v_order_b,
            v_attempt_b,
            v_txn_b
        ),
        '23514',
        'order_fulfillments_currency_check'
    );

    -- ==============================================
    -- T14: NULL ORDER
    -- ==============================================

    PERFORM pg_temp.expect_error(
        'T14 NULL order ID',
        format(
            'INSERT INTO public.order_fulfillments
             (order_id,payment_attempt_id,
              payment_transaction_id,amount_paise,currency)
             VALUES (NULL,%s,%s,54800,''INR'')',
            v_attempt_b,
            v_txn_b
        ),
        '23502'
    );

    -- ==============================================
    -- T15: NULL ATTEMPT
    -- ==============================================

    PERFORM pg_temp.expect_error(
        'T15 NULL attempt ID',
        format(
            'INSERT INTO public.order_fulfillments
             (order_id,payment_attempt_id,
              payment_transaction_id,amount_paise,currency)
             VALUES (%s,NULL,%s,54800,''INR'')',
            v_order_b,
            v_txn_b
        ),
        '23502'
    );

    -- ==============================================
    -- T16: NULL TRANSACTION
    -- ==============================================

    PERFORM pg_temp.expect_error(
        'T16 NULL transaction ID',
        format(
            'INSERT INTO public.order_fulfillments
             (order_id,payment_attempt_id,
              payment_transaction_id,amount_paise,currency)
             VALUES (%s,%s,NULL,54800,''INR'')',
            v_order_b,
            v_attempt_b
        ),
        '23502'
    );

    -- ==============================================
    -- T17: NULL AMOUNT
    -- ==============================================

    PERFORM pg_temp.expect_error(
        'T17 NULL amount',
        format(
            'INSERT INTO public.order_fulfillments
             (order_id,payment_attempt_id,
              payment_transaction_id,amount_paise,currency)
             VALUES (%s,%s,%s,NULL,''INR'')',
            v_order_b,
            v_attempt_b,
            v_txn_b
        ),
        '23502'
    );

    -- ==============================================
    -- T18: NULL CURRENCY
    -- ==============================================

    PERFORM pg_temp.expect_error(
        'T18 NULL currency',
        format(
            'INSERT INTO public.order_fulfillments
             (order_id,payment_attempt_id,
              payment_transaction_id,amount_paise,currency)
             VALUES (%s,%s,%s,54800,NULL)',
            v_order_b,
            v_attempt_b,
            v_txn_b
        ),
        '23502'
    );

    -- ==============================================
    -- T19: UPDATE PROTECTION
    -- ==============================================

    PERFORM pg_temp.expect_error(
        'T19 Fulfillment UPDATE blocked',
        format(
            'UPDATE public.order_fulfillments
             SET amount_paise = 54900
             WHERE id = %s',
            v_marker
        ),
        '55000'
    );

    -- ==============================================
    -- T20: DELETE PROTECTION
    -- ==============================================

    PERFORM pg_temp.expect_error(
        'T20 Fulfillment DELETE blocked',
        format(
            'DELETE FROM public.order_fulfillments
             WHERE id = %s',
            v_marker
        ),
        '55000'
    );

    -- ==============================================
    -- T21: TRUNCATE PROTECTION
    -- ==============================================

    PERFORM pg_temp.expect_error(
        'T21 Fulfillment TRUNCATE blocked',
        'TRUNCATE TABLE public.order_fulfillments',
        '55000'
    );

    -- ==============================================
    -- T22: PARENT ORDER DELETION
    -- ==============================================

    PERFORM pg_temp.expect_error(
        'T22 Referenced order deletion blocked',
        format(
            'DELETE FROM public.orders WHERE id = %s',
            v_order_a
        ),
        '23503|23001'
    );

    -- ==============================================
    -- T23: PARENT ATTEMPT DELETION
    -- ==============================================

    PERFORM pg_temp.expect_error(
        'T23 Referenced attempt deletion blocked',
        format(
            'DELETE FROM public.payment_attempts
             WHERE id = %s',
            v_attempt_a
        ),
        '23503|23001'
    );

    -- ==============================================
    -- T24: PARENT TRANSACTION DELETION
    -- ==============================================

    PERFORM pg_temp.expect_error(
        'T24 Referenced transaction deletion blocked',
        format(
            'DELETE FROM public.payment_transactions
             WHERE id = %s',
            v_txn_a
        ),
        '23001',
        'order_fulfillments_transaction_fkey'
    );

    -- ==============================================
    -- T25: PARENT ATTEMPT AMOUNT MUTATION
    -- ==============================================

    PERFORM pg_temp.expect_error(
        'T25 Referenced attempt amount protected',
        format(
            'UPDATE public.payment_attempts
             SET amount_paise = 54900
             WHERE id = %s',
            v_attempt_a
        ),
        '23001',
        'order_fulfillments_attempt_fkey'
    );

    -- ==============================================
    -- T26: PARENT TRANSACTION AMOUNT MUTATION
    -- ==============================================

    PERFORM pg_temp.expect_error(
        'T26 Referenced transaction amount protected',
        format(
            'UPDATE public.payment_transactions
             SET amount_paise = 54900
             WHERE id = %s',
            v_txn_a
        ),
        '23001',
        'order_fulfillments_transaction_fkey'
    );

    -- ==============================================
    -- T27: ORIGINAL MARKER REMAINS INTACT
    -- ==============================================

    IF NOT EXISTS (
        SELECT 1
        FROM public.order_fulfillments
        WHERE id = v_marker
          AND order_id = v_order_a
          AND payment_attempt_id = v_attempt_a
          AND payment_transaction_id = v_txn_a
          AND amount_paise = 54800
          AND currency = 'INR'
    )
    THEN
        RAISE EXCEPTION 'Original fulfillment modified';
    END IF;

    INSERT INTO fulfillment_test_results
    VALUES ('T27 Original marker preserved', 'PASS');

    -- ==============================================
    -- T28: INDEPENDENT VALID FULFILLMENT
    -- ==============================================

    INSERT INTO public.order_fulfillments (
        order_id,
        payment_attempt_id,
        payment_transaction_id,
        amount_paise,
        currency
    )
    VALUES (
        v_order_b,
        v_attempt_b,
        v_txn_b,
        54800,
        'INR'
    );

    IF (SELECT COUNT(*) FROM public.order_fulfillments) <> 2
    THEN
        RAISE EXCEPTION 'Unexpected fulfillment count';
    END IF;

    INSERT INTO fulfillment_test_results
    VALUES ('T28 Independent fulfillment accepted', 'PASS');

END
$tests$;

-- ==================================================
-- 5. TEST SUMMARY
-- ==================================================

SELECT *
FROM fulfillment_test_results
ORDER BY test_name;

SELECT
    COUNT(*) AS total_tests,
    COUNT(*) FILTER (
        WHERE result = 'PASS'
    ) AS passed,
    COUNT(*) FILTER (
        WHERE result <> 'PASS'
    ) AS failed
FROM fulfillment_test_results;

DO $verify$
BEGIN
    IF (
        SELECT COUNT(*)
        FROM fulfillment_test_results
        WHERE result = 'PASS'
    ) <> 28
    THEN
        RAISE EXCEPTION 'Incomplete fulfillment test suite';
    END IF;
END
$verify$;

-- ==================================================
-- 6. ROLLBACK ALL SYNTHETIC TEST RECORDS
-- ==================================================

ROLLBACK;

\echo ===== FULFILLMENT CONSTRAINT TESTS PASSED =====