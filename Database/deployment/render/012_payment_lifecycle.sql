-- The Plant Park
-- Migration 012: Secure payment lifecycle
-- Deployment stage: approved Render database only.
-- Requires migrations 010 and 011.
-- No external payment API calls.

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
SET LOCAL search_path = pg_catalog, public;

-- ==================================================
-- 1. DATABASE SAFETY
-- ==================================================

DO $migration$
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
    ) IS DISTINCT FROM 'APPROVED_RENDER_012'
    THEN
        RAISE EXCEPTION 'Explicit deployment approval required';
    END IF;

    IF NOT pg_try_advisory_xact_lock(20261219, 104) THEN
        RAISE EXCEPTION 'Another deployment operation is running';
    END IF;

    RAISE NOTICE 'PASS: Render deployment safety guard';

    IF to_regclass('public.orders') IS NULL THEN
        RAISE EXCEPTION 'Orders table is missing';
    END IF;

    IF (
        SELECT COUNT(*)
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'orders'
          AND column_name IN (
              'reservation_status',
              'reservation_expires_at',
              'idempotency_key',
              'checkout_fingerprint'
          )
    ) <> 4 THEN
        RAISE EXCEPTION
            'Required checkout migration columns are missing';
    END IF;

    IF to_regclass('public.payment_attempts') IS NOT NULL
       OR to_regclass('public.payment_transactions') IS NOT NULL
       OR to_regclass('public.payment_webhook_events') IS NOT NULL
    THEN
        RAISE EXCEPTION
            'Payment lifecycle tables already exist';
    END IF;
END;
$migration$;

LOCK TABLE public.orders IN SHARE ROW EXCLUSIVE MODE;

DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM public.orders) THEN
        RAISE EXCEPTION
            'Hosted orders must be empty before migration';
    END IF;
END;
$migration$;

-- ==================================================
-- 2. PAYMENT ATTEMPTS
-- ==================================================

CREATE TABLE public.payment_attempts (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,

    order_id INTEGER NOT NULL
        REFERENCES public.orders(id)
        ON DELETE RESTRICT,

    receipt VARCHAR(40) NOT NULL UNIQUE,

    amount_paise BIGINT NOT NULL,

    currency VARCHAR(3) NOT NULL DEFAULT 'INR',

    razorpay_order_id VARCHAR(100) UNIQUE,

    state VARCHAR(30) NOT NULL DEFAULT 'creating',

    last_error_code VARCHAR(100),

    created_at TIMESTAMPTZ NOT NULL
        DEFAULT statement_timestamp(),

    updated_at TIMESTAMPTZ NOT NULL
        DEFAULT statement_timestamp(),

    provider_linked_at TIMESTAMPTZ,

    closed_at TIMESTAMPTZ,

    CONSTRAINT payment_attempts_amount_check
        CHECK (
            amount_paise BETWEEN 1 AND 9999999999
        ),

    CONSTRAINT payment_attempts_currency_check
        CHECK (currency = 'INR'),

    CONSTRAINT payment_attempts_receipt_check
        CHECK (
            receipt ~ '^[A-Za-z0-9_-]{1,40}$'
        ),

    CONSTRAINT payment_attempts_provider_id_check
        CHECK (
            razorpay_order_id IS NULL
            OR razorpay_order_id ~ '^order_[A-Za-z0-9]+$'
        ),

    CONSTRAINT payment_attempts_state_check
        CHECK (
            state IN (
                'creating',
                'creation_unknown',
                'awaiting_payment',
                'captured',
                'completed',
                'review_required',
                'closed'
            )
        ),

    CONSTRAINT payment_attempts_link_check
        CHECK (
            (razorpay_order_id IS NULL)
            =
            (provider_linked_at IS NULL)
        ),

    CONSTRAINT payment_attempts_state_link_check
        CHECK (
            (
                state IN ('creating', 'creation_unknown')
                AND razorpay_order_id IS NULL
            )
            OR (
                state IN (
                    'awaiting_payment',
                    'captured',
                    'completed'
                )
                AND razorpay_order_id IS NOT NULL
            )
            OR state IN ('review_required', 'closed')
        ),

    CONSTRAINT payment_attempts_closed_check
        CHECK (
            (state = 'closed')
            =
            (closed_at IS NOT NULL)
        ),

    CONSTRAINT payment_attempts_timestamp_check
        CHECK (
            updated_at >= created_at
            AND (
                provider_linked_at IS NULL
                OR provider_linked_at >= created_at
            )
            AND (
                closed_at IS NULL
                OR closed_at >= created_at
            )
        )
);

-- Permit only one unresolved or completed
-- payment setup per customer order.

CREATE UNIQUE INDEX payment_attempts_one_open_idx
ON public.payment_attempts(order_id)
WHERE state <> 'closed';

CREATE INDEX payment_attempts_order_idx
ON public.payment_attempts(order_id);

CREATE INDEX payment_attempts_recovery_idx
ON public.payment_attempts(state, updated_at)
WHERE state IN (
    'creating',
    'creation_unknown',
    'captured',
    'review_required'
);

-- ==================================================
-- 3. PAYMENT TRANSACTIONS
-- ==================================================

CREATE TABLE public.payment_transactions (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,

    payment_attempt_id BIGINT NOT NULL
        REFERENCES public.payment_attempts(id)
        ON DELETE RESTRICT,

    razorpay_payment_id VARCHAR(100) NOT NULL UNIQUE,

    amount_paise BIGINT NOT NULL,

    currency VARCHAR(3) NOT NULL,

    provider_status VARCHAR(30) NOT NULL,

    processing_status VARCHAR(30) NOT NULL
        DEFAULT 'observed',

    amount_refunded_paise BIGINT NOT NULL DEFAULT 0,

    verified_at TIMESTAMPTZ NOT NULL
        DEFAULT statement_timestamp(),

    created_at TIMESTAMPTZ NOT NULL
        DEFAULT statement_timestamp(),

    updated_at TIMESTAMPTZ NOT NULL
        DEFAULT statement_timestamp(),

    processed_at TIMESTAMPTZ,

    CONSTRAINT payment_transactions_provider_id_check
        CHECK (
            razorpay_payment_id ~ '^pay_[A-Za-z0-9]+$'
        ),

    CONSTRAINT payment_transactions_amount_check
        CHECK (
            amount_paise BETWEEN 1 AND 9999999999
        ),

    CONSTRAINT payment_transactions_currency_check
        CHECK (currency ~ '^[A-Z]{3}$'),

    CONSTRAINT payment_transactions_provider_status_check
        CHECK (
            provider_status IN (
                'created',
                'authorized',
                'captured',
                'refunded',
                'failed'
            )
        ),

    CONSTRAINT payment_transactions_processing_check
        CHECK (
            processing_status IN (
                'observed',
                'completed',
                'review_required',
                'refund_pending',
                'refunded'
            )
        ),

    CONSTRAINT payment_transactions_refund_amount_check
        CHECK (
            amount_refunded_paise >= 0
            AND amount_refunded_paise <= amount_paise
        ),

    CONSTRAINT payment_transactions_refunded_check
        CHECK (
            processing_status <> 'refunded'
            OR amount_refunded_paise = amount_paise
        ),

    CONSTRAINT payment_transactions_processed_check
        CHECK (
            (
                processing_status IN ('completed', 'refunded')
                AND processed_at IS NOT NULL
            )
            OR (
                processing_status NOT IN ('completed', 'refunded')
                AND processed_at IS NULL
            )
        ),

    CONSTRAINT payment_transactions_completed_check
        CHECK (
            processing_status <> 'completed'
            OR (
                provider_status IN ('captured', 'refunded')
                AND currency = 'INR'
            )
        ),

    CONSTRAINT payment_transactions_timestamp_check
        CHECK (
            updated_at >= created_at
            AND (
                processed_at IS NULL
                OR processed_at >= created_at
            )
        )
);

CREATE INDEX payment_transactions_attempt_idx
ON public.payment_transactions(payment_attempt_id);

CREATE UNIQUE INDEX payment_transactions_one_completed_idx
ON public.payment_transactions(payment_attempt_id)
WHERE processing_status = 'completed';

CREATE INDEX payment_transactions_review_idx
ON public.payment_transactions(processing_status, updated_at)
WHERE processing_status IN (
    'review_required',
    'refund_pending'
);

-- ==================================================
-- 4. PAYMENT WEBHOOK EVENTS
-- ==================================================

CREATE TABLE public.payment_webhook_events (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,

    provider_event_id VARCHAR(255) NOT NULL UNIQUE,

    event_type VARCHAR(100) NOT NULL,

    payload_sha256 VARCHAR(64) NOT NULL,

    processing_status VARCHAR(30) NOT NULL
        DEFAULT 'received',

    processing_attempts INTEGER NOT NULL DEFAULT 0,

    last_error_code VARCHAR(100),

    received_at TIMESTAMPTZ NOT NULL
        DEFAULT statement_timestamp(),

    updated_at TIMESTAMPTZ NOT NULL
        DEFAULT statement_timestamp(),

    processed_at TIMESTAMPTZ,

    CONSTRAINT payment_webhooks_event_id_check
        CHECK (
            length(btrim(provider_event_id)) > 0
        ),

    CONSTRAINT payment_webhooks_event_type_check
        CHECK (
            event_type ~ '^[A-Za-z0-9_.-]{1,100}$'
        ),

    CONSTRAINT payment_webhooks_payload_hash_check
        CHECK (
            payload_sha256 ~ '^[a-f0-9]{64}$'
        ),

    CONSTRAINT payment_webhooks_status_check
        CHECK (
            processing_status IN (
                'received',
                'processing',
                'processed',
                'retry_required',
                'ignored'
            )
        ),

    CONSTRAINT payment_webhooks_attempts_check
        CHECK (processing_attempts >= 0),

    CONSTRAINT payment_webhooks_processed_check
        CHECK (
            (
                processing_status IN ('processed', 'ignored')
                AND processed_at IS NOT NULL
            )
            OR (
                processing_status NOT IN ('processed', 'ignored')
                AND processed_at IS NULL
            )
        ),

    CONSTRAINT payment_webhooks_timestamp_check
        CHECK (
            updated_at >= received_at
            AND (
                processed_at IS NULL
                OR processed_at >= received_at
            )
        )
);

CREATE INDEX payment_webhooks_processing_idx
ON public.payment_webhook_events(
    processing_status,
    updated_at
)
WHERE processing_status IN (
    'received',
    'processing',
    'retry_required'
);

-- ==================================================
-- 5. TABLE DOCUMENTATION
-- ==================================================

COMMENT ON TABLE public.payment_attempts IS
    'Provider order setup and recovery lifecycle';

COMMENT ON TABLE public.payment_transactions IS
    'Verified provider payment observations and processing state';

COMMENT ON TABLE public.payment_webhook_events IS
    'Webhook deduplication and processing metadata';

COMMIT;