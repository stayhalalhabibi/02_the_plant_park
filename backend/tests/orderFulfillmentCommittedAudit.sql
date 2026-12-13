\set ON_ERROR_STOP on

-- ==================================================
-- THE PLANT PARK
-- H.7.5(C.5): Independent Committed-State Audit
-- DISPOSABLE LOCAL DATABASE ONLY
-- ==================================================

BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;

SET LOCAL statement_timeout = '30s';
SET LOCAL lock_timeout = '5s';

DO $$
DECLARE
    v_order public.orders%ROWTYPE;
    v_attempt public.payment_attempts%ROWTYPE;
    v_payment public.payment_transactions%ROWTYPE;
    v_marker public.order_fulfillments%ROWTYPE;

    v_table text;
    v_count bigint;
BEGIN

    -- T01: Database identity

    IF current_database()
        IS DISTINCT FROM 'plant_park_fulfillment_test'
       OR host(inet_server_addr())
        IS DISTINCT FROM '127.0.0.1'
       OR inet_server_port()
        IS DISTINCT FROM 5432
    THEN
        RAISE EXCEPTION 'T01: Unsafe database';
    END IF;

    RAISE NOTICE 'T01 Database identity: PASS';

    -- T02: Read-only protection

    IF current_setting('transaction_read_only')
        IS DISTINCT FROM 'on'
    THEN
        RAISE EXCEPTION 'T02: Read-only protection missing';
    END IF;

    RAISE NOTICE 'T02 Read-only protection: PASS';

    -- T03: Integration coordination

    IF NOT pg_try_advisory_xact_lock(20261206, 104)
    THEN
        RAISE EXCEPTION 'T03: Integration operation active';
    END IF;

    RAISE NOTICE 'T03 Integration coordination: PASS';

    -- T04: Schema baseline

    IF (
        SELECT count(*)
        FROM information_schema.tables
        WHERE table_schema = 'public'
          AND table_type = 'BASE TABLE'
    ) <> 18
    THEN
        RAISE EXCEPTION 'T04: Unexpected schema';
    END IF;

    RAISE NOTICE 'T04 Schema baseline: PASS';

    -- T05: Synthetic customer identities

    IF (SELECT count(*) FROM public.users) <> 2
       OR (
           SELECT count(*)
           FROM public.users
           WHERE
               (id = 1 AND email = 'customer-a@example.test')
               OR
               (id = 2 AND email = 'customer-b@example.test')
       ) <> 2
    THEN
        RAISE EXCEPTION 'T05: Customer identity mismatch';
    END IF;

    RAISE NOTICE 'T05 Synthetic customers: PASS';

    -- T06: Exactly one committed order

    IF (SELECT count(*) FROM public.orders) <> 1
    THEN
        RAISE EXCEPTION 'T06: Unexpected order count';
    END IF;

    SELECT *
    INTO STRICT v_order
    FROM public.orders
    WHERE user_id = 1
      AND idempotency_key = 'tpp_fulfillment_fixture_001';

    RAISE NOTICE 'T06 Committed order identity: PASS';

    -- T07: Order confirmation

    IF v_order.status IS DISTINCT FROM 'confirmed'
       OR v_order.payment_status IS DISTINCT FROM 'paid'
       OR v_order.inventory_deducted IS DISTINCT FROM TRUE
    THEN
        RAISE EXCEPTION 'T07: Order confirmation mismatch';
    END IF;

    RAISE NOTICE 'T07 Order confirmation: PASS';

    -- T08: Reservation consumption

    IF v_order.reservation_status IS DISTINCT FROM 'consumed'
       OR v_order.reserved_at IS NULL
       OR v_order.reservation_expires_at IS NULL
       OR v_order.reservation_released_at IS NOT NULL
    THEN
        RAISE EXCEPTION 'T08: Reservation mismatch';
    END IF;

    RAISE NOTICE 'T08 Reservation consumption: PASS';

    -- T09: Order financial consistency

    IF v_order.total_amount IS DISTINCT FROM 1497.00
       OR v_order.subtotal_amount IS DISTINCT FROM 1497.00
       OR v_order.bundle_discount IS DISTINCT FROM 0
       OR v_order.percentage_discount IS DISTINCT FROM 0
       OR v_order.shipping_fee IS DISTINCT FROM 0
    THEN
        RAISE EXCEPTION 'T09: Order financial mismatch';
    END IF;

    RAISE NOTICE 'T09 Order financial consistency: PASS';

    -- T10: Purchased items

    IF (SELECT count(*) FROM public.order_items) <> 1
       OR (
           SELECT count(*)
           FROM public.order_items
           WHERE order_id = v_order.id
             AND plant_id = 1
             AND quantity = 3
             AND price = 499.00
       ) <> 1
    THEN
        RAISE EXCEPTION 'T10: Order item mismatch';
    END IF;

    RAISE NOTICE 'T10 Purchased items: PASS';

    -- T11: Physical inventory

    IF (
        SELECT stock
        FROM public.plants
        WHERE id = 1
    ) IS DISTINCT FROM 7
    THEN
        RAISE EXCEPTION 'T11: Physical stock mismatch';
    END IF;

    RAISE NOTICE 'T11 Physical inventory: PASS';

    -- T12: Reserved inventory

    IF EXISTS (
        SELECT 1
        FROM public.plants
        WHERE reserved_stock IS DISTINCT FROM 0
    )
    THEN
        RAISE EXCEPTION 'T12: Retained inventory reservation';
    END IF;

    RAISE NOTICE 'T12 Reserved inventory: PASS';

    -- T13: Available inventory

    IF (
        SELECT stock - reserved_stock
        FROM public.plants
        WHERE id = 1
    ) IS DISTINCT FROM 7
    THEN
        RAISE EXCEPTION 'T13: Available stock mismatch';
    END IF;

    RAISE NOTICE 'T13 Available inventory: PASS';

    -- T14: Unrelated plants

    IF (SELECT count(*) FROM public.plants) <> 3
       OR (
           SELECT count(*)
           FROM public.plants
           WHERE
               (id = 1 AND name = 'Test Monstera'
                AND stock = 7 AND is_active IS TRUE)
               OR
               (id = 2 AND name = 'Test Snake Plant'
                AND stock = 0 AND is_active IS TRUE)
               OR
               (id = 3 AND name = 'Test Archived Plant'
                AND stock = 5 AND is_active IS FALSE)
       ) <> 3
    THEN
        RAISE EXCEPTION 'T14: Inventory baseline mismatch';
    END IF;

    RAISE NOTICE 'T14 Unrelated inventory preserved: PASS';

    -- T15: Customer A cart

    IF (
        SELECT count(*)
        FROM public.cart_items
        WHERE user_id = 1
    ) <> 1
       OR (
           SELECT quantity
           FROM public.cart_items
           WHERE user_id = 1 AND plant_id = 1
       ) IS DISTINCT FROM 2
    THEN
        RAISE EXCEPTION 'T15: Customer A cart mismatch';
    END IF;

    RAISE NOTICE 'T15 Customer A cart: PASS';

    -- T16: Customer B isolation

    IF (SELECT count(*) FROM public.cart_items) <> 2
       OR (
           SELECT quantity
           FROM public.cart_items
           WHERE user_id = 2 AND plant_id = 1
       ) IS DISTINCT FROM 2
    THEN
        RAISE EXCEPTION 'T16: Customer B cart mismatch';
    END IF;

    RAISE NOTICE 'T16 Customer B isolation: PASS';

    -- T17: Payment attempt

    IF (SELECT count(*) FROM public.payment_attempts) <> 1
    THEN
        RAISE EXCEPTION 'T17: Unexpected attempt count';
    END IF;

    SELECT *
    INTO STRICT v_attempt
    FROM public.payment_attempts
    WHERE order_id = v_order.id;

    IF v_attempt.state IS DISTINCT FROM 'completed'
       OR v_attempt.amount_paise IS DISTINCT FROM 149700
       OR v_attempt.currency IS DISTINCT FROM 'INR'
       OR v_attempt.razorpay_order_id
          IS DISTINCT FROM 'order_TPPFixture001'
    THEN
        RAISE EXCEPTION 'T17: Payment attempt mismatch';
    END IF;

    RAISE NOTICE 'T17 Payment attempt: PASS';

    -- T18: Payment transaction

    IF (
        SELECT count(*)
        FROM public.payment_transactions
    ) <> 1
    THEN
        RAISE EXCEPTION 'T18: Unexpected transaction count';
    END IF;

    SELECT *
    INTO STRICT v_payment
    FROM public.payment_transactions
    WHERE payment_attempt_id = v_attempt.id;

    IF v_payment.provider_status IS DISTINCT FROM 'captured'
       OR v_payment.processing_status IS DISTINCT FROM 'completed'
       OR v_payment.amount_paise IS DISTINCT FROM 149700
       OR v_payment.currency IS DISTINCT FROM 'INR'
       OR v_payment.razorpay_payment_id
          IS DISTINCT FROM 'pay_TPPFixture001'
       OR v_payment.processed_at IS NULL
    THEN
        RAISE EXCEPTION 'T18: Payment transaction mismatch';
    END IF;

    RAISE NOTICE 'T18 Payment transaction: PASS';

    -- T19: Refund baseline

    IF v_payment.amount_refunded_paise IS DISTINCT FROM 0
    THEN
        RAISE EXCEPTION 'T19: Unexpected refund';
    END IF;

    RAISE NOTICE 'T19 Refund baseline: PASS';

    -- T20: Provider references

    IF v_order.razorpay_order_id
        IS DISTINCT FROM v_attempt.razorpay_order_id
       OR v_order.razorpay_payment_id
        IS DISTINCT FROM v_payment.razorpay_payment_id
    THEN
        RAISE EXCEPTION 'T20: Provider reference mismatch';
    END IF;

    RAISE NOTICE 'T20 Provider references: PASS';

    -- T21: Exactly one fulfillment marker

    IF (
        SELECT count(*)
        FROM public.order_fulfillments
    ) <> 1
    THEN
        RAISE EXCEPTION 'T21: Unexpected ledger count';
    END IF;

    SELECT *
    INTO STRICT v_marker
    FROM public.order_fulfillments
    WHERE order_id = v_order.id;

    RAISE NOTICE 'T21 Single fulfillment marker: PASS';

    -- T22: Ledger relationships

    IF v_marker.payment_attempt_id
        IS DISTINCT FROM v_attempt.id
       OR v_marker.payment_transaction_id
        IS DISTINCT FROM v_payment.id
       OR v_marker.fulfilled_at IS NULL
    THEN
        RAISE EXCEPTION 'T22: Ledger relationship mismatch';
    END IF;

    RAISE NOTICE 'T22 Ledger relationships: PASS';

    -- T23: End-to-end financial consistency

    IF v_marker.amount_paise
        IS DISTINCT FROM v_attempt.amount_paise
       OR v_marker.amount_paise
        IS DISTINCT FROM v_payment.amount_paise
       OR v_marker.amount_paise
        IS DISTINCT FROM (v_order.total_amount * 100)::bigint
       OR v_marker.currency IS DISTINCT FROM 'INR'
    THEN
        RAISE EXCEPTION 'T23: Financial consistency failure';
    END IF;

    RAISE NOTICE 'T23 End-to-end financial consistency: PASS';

    -- T24: Global reservation consistency

    IF EXISTS (
        SELECT 1
        FROM public.plants p
        LEFT JOIN (
            SELECT
                oi.plant_id,
                SUM(oi.quantity) AS expected
            FROM public.order_items oi
            JOIN public.orders o
              ON o.id = oi.order_id
            WHERE o.reservation_status = 'active'
            GROUP BY oi.plant_id
        ) r ON r.plant_id = p.id
        WHERE p.reserved_stock <>
            COALESCE(r.expected, 0)
    )
    THEN
        RAISE EXCEPTION 'T24: Reservation inconsistency';
    END IF;

    RAISE NOTICE 'T24 Global reservation consistency: PASS';

    -- T25: Append-only ledger triggers

    IF (
        SELECT count(*)
        FROM pg_trigger
        WHERE tgrelid =
            'public.order_fulfillments'::regclass
          AND NOT tgisinternal
          AND tgenabled = 'O'
          AND tgname IN (
              'order_fulfillments_no_update_delete',
              'order_fulfillments_no_truncate'
          )
    ) <> 2
    THEN
        RAISE EXCEPTION 'T25: Ledger protection missing';
    END IF;

    RAISE NOTICE 'T25 Append-only trigger configuration: PASS';

    -- T26: Validated ledger constraints

    IF (
        SELECT count(*)
        FROM pg_constraint
        WHERE conrelid =
            'public.order_fulfillments'::regclass
    ) <> 16
       OR EXISTS (
           SELECT 1
           FROM pg_constraint
           WHERE conrelid =
               'public.order_fulfillments'::regclass
             AND NOT convalidated
       )
    THEN
        RAISE EXCEPTION 'T26: Ledger constraint mismatch';
    END IF;

    RAISE NOTICE 'T26 Ledger constraints: PASS';

    -- T27: No unrelated transaction records

    FOREACH v_table IN ARRAY ARRAY[
        'favorites',
        'payment_webhook_events',
        'admins',
        'admin_audit_logs',
        'admin_auth_verifications',
        'admin_invitations',
        'admin_permission_assignments',
        'auth_verifications'
    ]
    LOOP

        EXECUTE format(
            'SELECT count(*) FROM public.%I',
            v_table
        )
        INTO v_count;

        IF v_count <> 0
        THEN
            RAISE EXCEPTION
                'T27: Unexpected records in %',
                v_table;
        END IF;

    END LOOP;

    RAISE NOTICE 'T27 Unrelated records absent: PASS';

    -- T28: Final inventory constraints

    IF EXISTS (
        SELECT 1
        FROM public.plants
        WHERE stock IS NULL
           OR reserved_stock IS NULL
           OR stock < 0
           OR reserved_stock < 0
           OR reserved_stock > stock
    )
    THEN
        RAISE EXCEPTION 'T28: Invalid inventory';
    END IF;

    RAISE NOTICE 'T28 Final inventory consistency: PASS';

END;
$$;

-- ==================================================
-- INDEPENDENT AUDIT REPORT
-- ==================================================

SELECT
    current_database() AS database_name,
    host(inet_server_addr()) AS host,
    inet_server_port() AS port,
    current_setting('transaction_read_only') AS read_only;

SELECT
    id,
    status,
    payment_status,
    total_amount,
    inventory_deducted,
    reservation_status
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
    user_id,
    plant_id,
    quantity
FROM public.cart_items
ORDER BY user_id, plant_id;

SELECT
    o.id AS order_id,
    a.id AS attempt_id,
    t.id AS transaction_id,
    f.id AS fulfillment_id,
    a.amount_paise AS attempt_amount,
    t.amount_paise AS payment_amount,
    f.amount_paise AS fulfillment_amount,
    f.currency
FROM public.order_fulfillments f
JOIN public.orders o
  ON o.id = f.order_id
JOIN public.payment_attempts a
  ON a.id = f.payment_attempt_id
JOIN public.payment_transactions t
  ON t.id = f.payment_transaction_id;

SELECT
    28 AS assertions_passed,
    0 AS assertions_failed;

ROLLBACK;

\echo ===== INDEPENDENT COMMITTED-STATE AUDIT PASSED =====