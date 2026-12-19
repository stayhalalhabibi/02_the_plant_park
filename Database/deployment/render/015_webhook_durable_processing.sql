
-- ==================================================
-- THE PLANT PARK
-- Migration 015: Durable webhook processing
-- Target: APPROVED RENDER DATABASE ONLY
-- Requires migrations 012 and 013
-- ==================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
SET LOCAL search_path = pg_catalog, public;

-- ==================================================
-- 1. DATABASE SAFETY
-- ==================================================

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
    ) IS DISTINCT FROM 'APPROVED_RENDER_015'
    THEN
        RAISE EXCEPTION 'Explicit deployment approval required';
    END IF;

    IF NOT pg_try_advisory_xact_lock(20261219, 104) THEN
        RAISE EXCEPTION 'Another deployment operation is running';
    END IF;

    RAISE NOTICE 'PASS: Render deployment safety guard';

    IF to_regclass(
        'public.payment_webhook_events'
    ) IS NULL THEN
        RAISE EXCEPTION 'Webhook table missing';
    END IF;

    IF to_regclass(
        'public.order_fulfillments'
    ) IS NULL THEN
        RAISE EXCEPTION 'Fulfillment table missing';
    END IF;

END;
$guard$;

LOCK TABLE public.payment_webhook_events
IN ACCESS EXCLUSIVE MODE;

-- ==================================================
-- 2. DURABLE RECOVERY COLUMNS
-- ==================================================

ALTER TABLE public.payment_webhook_events

    ADD COLUMN provider_order_id VARCHAR(100),

    ADD COLUMN provider_payment_id VARCHAR(100),

    ADD COLUMN provider_refund_id VARCHAR(100),

    ADD COLUMN recovery_ready BOOLEAN
        NOT NULL DEFAULT FALSE,

    ADD COLUMN next_retry_at TIMESTAMPTZ,

    ADD COLUMN claimed_at TIMESTAMPTZ,

    ADD COLUMN claim_token UUID,

    ADD COLUMN lease_expires_at TIMESTAMPTZ;

-- ==================================================
-- 3. EXTEND PROCESSING STATES
-- ==================================================

ALTER TABLE public.payment_webhook_events

    DROP CONSTRAINT payment_webhooks_status_check,

    ADD CONSTRAINT payment_webhooks_status_check

        CHECK (
            processing_status IN (
                'received',
                'processing',
                'processed',
                'retry_required',
                'ignored',
                'review_required'
            )
        );

-- ==================================================
-- 4. PRESERVE HISTORICAL UNRESOLVED EVENTS
-- ==================================================

-- Historical hashes cannot reconstruct provider IDs.
-- Preserve records and require manual investigation.

UPDATE public.payment_webhook_events

SET
    processing_status = 'review_required',

    last_error_code = 'LEGACY_RECOVERY_DATA_MISSING',

    updated_at = GREATEST(
        updated_at,
        clock_timestamp()
    )

WHERE processing_status IN (
    'received',
    'processing',
    'retry_required'
);

-- ==================================================
-- 5. PROVIDER IDENTIFIER CONSTRAINTS
-- ==================================================

ALTER TABLE public.payment_webhook_events

    ADD CONSTRAINT payment_webhooks_order_id_check

        CHECK (
            provider_order_id IS NULL
            OR provider_order_id
                ~ '^order_[A-Za-z0-9]+$'
        ),

    ADD CONSTRAINT payment_webhooks_payment_id_check

        CHECK (
            provider_payment_id IS NULL
            OR provider_payment_id
                ~ '^pay_[A-Za-z0-9]+$'
        ),

    ADD CONSTRAINT payment_webhooks_refund_id_check

        CHECK (
            provider_refund_id IS NULL
            OR provider_refund_id
                ~ '^rfnd_[A-Za-z0-9]+$'
        );

-- ==================================================
-- 6. RECOVERY READINESS CONSTRAINT
-- ==================================================

ALTER TABLE public.payment_webhook_events

    ADD CONSTRAINT payment_webhooks_recovery_check

        CHECK (
            NOT recovery_ready

            OR (

                provider_payment_id IS NOT NULL

                AND provider_order_id IS NOT NULL

                AND (
                    (
                        event_type IN (
                            'payment.captured',
                            'payment.authorized',
                            'payment.failed',
                            'order.paid'
                        )

                        AND provider_refund_id IS NULL
                    )

                    OR (
                        event_type IN (
                            'refund.created',
                            'refund.processed',
                            'refund.failed'
                        )

                        AND provider_refund_id
                            IS NOT NULL
                    )
                )
            )
        );

-- ==================================================
-- 7. PROCESSING CLAIM CONSTRAINT
-- ==================================================

ALTER TABLE public.payment_webhook_events

    ADD CONSTRAINT payment_webhooks_claim_check

        CHECK (

            (
                processing_status = 'processing'

                AND recovery_ready = TRUE

                AND claimed_at IS NOT NULL

                AND claim_token IS NOT NULL

                AND lease_expires_at IS NOT NULL

                AND lease_expires_at > claimed_at

                AND processing_attempts > 0
            )

            OR (

                processing_status <> 'processing'

                AND claimed_at IS NULL

                AND claim_token IS NULL

                AND lease_expires_at IS NULL
            )
        );

-- ==================================================
-- 8. RETRY SCHEDULING CONSTRAINT
-- ==================================================

ALTER TABLE public.payment_webhook_events

    ADD CONSTRAINT payment_webhooks_retry_check

        CHECK (

            (
                processing_status = 'retry_required'

                AND recovery_ready = TRUE

                AND next_retry_at IS NOT NULL
            )

            OR (

                processing_status <> 'retry_required'

                AND next_retry_at IS NULL
            )
        );

-- ==================================================
-- 9. WORKER QUEUE INDEXES
-- ==================================================

CREATE INDEX payment_webhooks_ready_queue_idx

ON public.payment_webhook_events (
    received_at,
    id
)

WHERE recovery_ready = TRUE
  AND processing_status = 'received';


CREATE INDEX payment_webhooks_retry_queue_idx

ON public.payment_webhook_events (
    next_retry_at,
    id
)

WHERE recovery_ready = TRUE
  AND processing_status = 'retry_required';


CREATE INDEX payment_webhooks_expired_lease_idx

ON public.payment_webhook_events (
    lease_expires_at,
    id
)

WHERE processing_status = 'processing';


CREATE INDEX payment_webhooks_manual_review_idx

ON public.payment_webhook_events (
    updated_at,
    id
)

WHERE processing_status = 'review_required';


CREATE INDEX payment_webhooks_payload_lookup_idx

ON public.payment_webhook_events (
    payload_sha256
);

-- ==================================================
-- 10. DATABASE DOCUMENTATION
-- ==================================================

COMMENT ON COLUMN
    public.payment_webhook_events.recovery_ready

IS 'Event contains validated identifiers required '
   'for independent recovery.';


COMMENT ON COLUMN
    public.payment_webhook_events.claim_token

IS 'Unique ownership token for the current '
   'processing claim.';


COMMENT ON COLUMN
    public.payment_webhook_events.lease_expires_at

IS 'Time after which an abandoned processing '
   'claim may be recovered.';


COMMENT ON COLUMN
    public.payment_webhook_events.next_retry_at

IS 'Earliest permitted retry time.';


COMMENT ON TABLE
    public.payment_webhook_events

IS 'Authenticated webhook event registry with '
   'durable recovery, processing claims and retries.';

-- ==================================================
-- 11. FINAL MIGRATION ASSERTIONS
-- ==================================================

DO $verify$
BEGIN

    IF EXISTS (

        SELECT 1

        FROM pg_catalog.pg_constraint

        WHERE conrelid =
            'public.payment_webhook_events'::regclass

          AND NOT convalidated

    ) THEN

        RAISE EXCEPTION
            'Unvalidated webhook constraint';

    END IF;

    IF EXISTS (

        SELECT 1

        FROM public.payment_webhook_events

        WHERE processing_status IN (
            'processing',
            'retry_required'
        )

    ) THEN

        RAISE EXCEPTION
            'Unexpected active webhook processing state';

    END IF;

END;
$verify$;

COMMIT;
