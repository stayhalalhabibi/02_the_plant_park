-- ================================================
-- THE PLANT PARK
-- Migration 013: Atomic order fulfillment ledger
-- Deployment target: APPROVED RENDER DATABASE
-- ================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
SET LOCAL search_path = pg_catalog, public;

-- ================================================
-- 1. DATABASE SAFETY
-- ================================================

DO $guard$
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
    ) IS DISTINCT FROM 'APPROVED_RENDER_013'
    THEN
        RAISE EXCEPTION 'Explicit deployment approval required';
    END IF;

    IF NOT pg_try_advisory_xact_lock(20261219, 104) THEN
        RAISE EXCEPTION 'Another deployment operation is running';
    END IF;

    RAISE NOTICE 'PASS: Render deployment safety guard';

    IF to_regclass('public.order_fulfillments')
        IS NOT NULL
    THEN
        RAISE EXCEPTION 'Fulfillment table already exists';
    END IF;

END
$guard$;

-- Prevent concurrent writes during migration.

LOCK TABLE
    public.orders,
    public.payment_attempts,
    public.payment_transactions
IN ACCESS EXCLUSIVE MODE;

LOCK TABLE
    public.order_items,
    public.plants,
    public.cart_items,
    public.payment_webhook_events
IN SHARE MODE;

-- ================================================
-- 2. CLEAN DATABASE ASSERTIONS
-- ================================================

DO $guard$
BEGIN

    IF EXISTS (SELECT 1 FROM public.orders)
       OR EXISTS (SELECT 1 FROM public.order_items)
       OR EXISTS (SELECT 1 FROM public.cart_items)
       OR EXISTS (SELECT 1 FROM public.payment_attempts)
       OR EXISTS (SELECT 1 FROM public.payment_transactions)
       OR EXISTS (SELECT 1 FROM public.payment_webhook_events)
    THEN
        RAISE EXCEPTION 'Residual hosted commerce data exists';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM public.plants
        WHERE stock IS NULL
           OR stock < 0
           OR reserved_stock IS DISTINCT FROM 0
    ) THEN
        RAISE EXCEPTION 'Inventory inconsistency';
    END IF;

END
$guard$;

-- ================================================
-- 3. COMPOSITE REFERENCE CONSTRAINTS
-- ================================================

ALTER TABLE public.payment_attempts

    ADD CONSTRAINT payment_attempts_fulfillment_ref_key

    UNIQUE (
        id,
        order_id,
        amount_paise,
        currency
    );

ALTER TABLE public.payment_transactions

    ADD CONSTRAINT payment_transactions_fulfillment_ref_key

    UNIQUE (
        id,
        payment_attempt_id,
        amount_paise,
        currency
    );

-- ================================================
-- 4. PERMANENT FULFILLMENT LEDGER
-- ================================================

CREATE TABLE public.order_fulfillments (

    id BIGINT GENERATED ALWAYS AS IDENTITY,

    order_id INTEGER NOT NULL,

    payment_attempt_id BIGINT NOT NULL,

    payment_transaction_id BIGINT NOT NULL,

    amount_paise BIGINT NOT NULL,

    currency VARCHAR(3) NOT NULL,

    fulfilled_at TIMESTAMPTZ NOT NULL
        DEFAULT clock_timestamp(),

    CONSTRAINT order_fulfillments_pkey
        PRIMARY KEY (id),

    CONSTRAINT order_fulfillments_order_key
        UNIQUE (order_id),

    CONSTRAINT order_fulfillments_attempt_key
        UNIQUE (payment_attempt_id),

    CONSTRAINT order_fulfillments_transaction_key
        UNIQUE (payment_transaction_id),

    CONSTRAINT order_fulfillments_amount_check
        CHECK (
            amount_paise BETWEEN 1 AND 9999999999
        ),

    CONSTRAINT order_fulfillments_currency_check
        CHECK (currency = 'INR'),

    CONSTRAINT order_fulfillments_order_fkey

        FOREIGN KEY (order_id)

        REFERENCES public.orders (id)

        ON UPDATE RESTRICT
        ON DELETE RESTRICT,

    CONSTRAINT order_fulfillments_attempt_fkey

        FOREIGN KEY (
            payment_attempt_id,
            order_id,
            amount_paise,
            currency
        )

        REFERENCES public.payment_attempts (
            id,
            order_id,
            amount_paise,
            currency
        )

        ON UPDATE RESTRICT
        ON DELETE RESTRICT,

    CONSTRAINT order_fulfillments_transaction_fkey

        FOREIGN KEY (
            payment_transaction_id,
            payment_attempt_id,
            amount_paise,
            currency
        )

        REFERENCES public.payment_transactions (
            id,
            payment_attempt_id,
            amount_paise,
            currency
        )

        ON UPDATE RESTRICT
        ON DELETE RESTRICT

);

-- ================================================
-- 5. APPEND-ONLY PROTECTION
-- ================================================

CREATE FUNCTION public.prevent_fulfillment_mutation()

RETURNS TRIGGER

LANGUAGE plpgsql

SET search_path = pg_catalog

AS $function$
BEGIN

    RAISE EXCEPTION
        'Fulfillment records cannot be modified or removed'

        USING ERRCODE = '55000';

END
$function$;

CREATE TRIGGER order_fulfillments_no_update_delete

BEFORE UPDATE OR DELETE

ON public.order_fulfillments

FOR EACH ROW

EXECUTE FUNCTION
    public.prevent_fulfillment_mutation();

CREATE TRIGGER order_fulfillments_no_truncate

BEFORE TRUNCATE

ON public.order_fulfillments

FOR EACH STATEMENT

EXECUTE FUNCTION
    public.prevent_fulfillment_mutation();

-- ================================================
-- 6. REPORTING INDEX
-- ================================================

CREATE INDEX order_fulfillments_fulfilled_at_idx

ON public.order_fulfillments (
    fulfilled_at,
    id
);

-- ================================================
-- 7. DATABASE DOCUMENTATION
-- ================================================

COMMENT ON TABLE public.order_fulfillments IS

    'Append-only evidence of atomic order fulfillment. '
    'Must be inserted in the same transaction as '
    'inventory consumption and order confirmation.';

COMMENT ON COLUMN
    public.order_fulfillments.amount_paise IS

    'Original fulfilled payment amount in integer paise.';

COMMENT ON COLUMN
    public.order_fulfillments.fulfilled_at IS

    'Timestamp at which the fulfillment marker was inserted.';

COMMENT ON FUNCTION
    public.prevent_fulfillment_mutation() IS

    'Prevents ordinary UPDATE, DELETE and TRUNCATE '
    'operations against fulfillment history.';

-- ================================================
-- 8. FINAL MIGRATION ASSERTIONS
-- ================================================

DO $verify$
BEGIN

    IF to_regclass('public.order_fulfillments')
        IS NULL
    THEN
        RAISE EXCEPTION 'Fulfillment table missing';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM public.order_fulfillments
    ) THEN
        RAISE EXCEPTION 'Unexpected fulfillment records';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM pg_catalog.pg_constraint
        WHERE conrelid =
            'public.order_fulfillments'::regclass
        AND NOT convalidated
    ) THEN
        RAISE EXCEPTION 'Unvalidated fulfillment constraint';
    END IF;

    IF (
        SELECT COUNT(*)
        FROM pg_catalog.pg_trigger
        WHERE tgrelid =
            'public.order_fulfillments'::regclass
        AND NOT tgisinternal
        AND tgenabled = 'O'
        AND tgname IN (
            'order_fulfillments_no_update_delete',
            'order_fulfillments_no_truncate'
        )
    ) <> 2 THEN
        RAISE EXCEPTION 'Fulfillment protection missing';
    END IF;

END
$verify$;

COMMIT;
