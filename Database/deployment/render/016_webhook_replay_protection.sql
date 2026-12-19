
-- ======================================================
-- THE PLANT PARK
-- RENDER MIGRATION 016: DURABLE WEBHOOK REPLAY PROTECTION
-- ======================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
SET LOCAL search_path = pg_catalog, public;


-- ======================================================
-- 1. DATABASE SAFETY GUARD
-- ======================================================

DO $$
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
    ) IS DISTINCT FROM 'APPROVED_RENDER_016'
    THEN
        RAISE EXCEPTION 'Explicit deployment approval required';
    END IF;

    RAISE NOTICE 'PASS: Render deployment safety guard';
END;
$$;


-- ======================================================
-- 2. MIGRATION ADVISORY LOCK
-- ======================================================

DO $lock$
BEGIN
    IF NOT pg_try_advisory_xact_lock(20261219, 104) THEN
        RAISE EXCEPTION
            'Another deployment operation is running';
    END IF;

    RAISE NOTICE 'PASS: Deployment advisory lock acquired';
END;
$lock$;


-- ======================================================
-- 3. VERIFY REQUIRED DATABASE STRUCTURE
-- ======================================================

DO $$
BEGIN

    IF to_regclass(
        'public.payment_webhook_events'
    ) IS NULL
    THEN
        RAISE EXCEPTION
            'Required webhook events table is missing';
    END IF;

    IF NOT EXISTS (

        SELECT 1

        FROM information_schema.columns

        WHERE table_schema = 'public'

          AND table_name =
              'payment_webhook_events'

          AND column_name =
              'recovery_ready'

    )
    THEN
        RAISE EXCEPTION
            'Migration 015 must be applied first';
    END IF;

    IF to_regclass(
        'public.payment_webhook_payloads'
    ) IS NOT NULL

    OR to_regclass(
        'public.payment_webhook_deliveries'
    ) IS NOT NULL

    THEN
        RAISE EXCEPTION
            'Replay registry already exists';
    END IF;

END;
$$;


-- ======================================================
-- 4. LOCK EXISTING WEBHOOK TABLE
-- ======================================================

LOCK TABLE public.payment_webhook_events

IN ACCESS EXCLUSIVE MODE;


-- ======================================================
-- 5. PROTECT HISTORICAL PROCESSING EVENTS
-- ======================================================
--
-- Do not automatically select a canonical event
-- when historical duplicate payloads exist.
--
-- Do not migrate while events are being processed.
-- ======================================================

DO $$
BEGIN

    IF EXISTS (

        SELECT 1

        FROM public.payment_webhook_events

        WHERE processing_status = 'processing'

    )
    THEN
        RAISE EXCEPTION
            'Active webhook processing must be resolved first';
    END IF;


    IF EXISTS (

        SELECT payload_sha256

        FROM public.payment_webhook_events

        GROUP BY payload_sha256

        HAVING COUNT(*) > 1

    )
    THEN
        RAISE EXCEPTION
            'Historical duplicate payloads require reconciliation';
    END IF;

END;
$$;


-- ======================================================
-- 6. CANONICAL EVENT IDENTITY CONSTRAINT
-- ======================================================

ALTER TABLE public.payment_webhook_events

ADD CONSTRAINT uq_webhook_event_payload_identity

UNIQUE (
    id,
    payload_sha256
);


-- ======================================================
-- 7. CREATE CANONICAL PAYLOAD REGISTRY
-- ======================================================

CREATE TABLE public.payment_webhook_payloads (

    payload_sha256 VARCHAR(64)
        PRIMARY KEY,

    canonical_event_id BIGINT
        NOT NULL,

    created_at TIMESTAMPTZ
        NOT NULL
        DEFAULT statement_timestamp(),


    CONSTRAINT chk_webhook_payload_hash

        CHECK (
            payload_sha256 ~ '^[0-9a-f]{64}$'
        ),


    CONSTRAINT uq_webhook_payload_canonical_event

        UNIQUE (
            canonical_event_id
        ),


    CONSTRAINT uq_webhook_payload_mapping

        UNIQUE (
            payload_sha256,
            canonical_event_id
        ),


    CONSTRAINT fk_webhook_payload_canonical_event

        FOREIGN KEY (
            canonical_event_id,
            payload_sha256
        )

        REFERENCES public.payment_webhook_events (
            id,
            payload_sha256
        )

        ON UPDATE RESTRICT
        ON DELETE RESTRICT

);


-- ======================================================
-- 8. CREATE WEBHOOK DELIVERY REGISTRY
-- ======================================================

CREATE TABLE public.payment_webhook_deliveries (

    provider_event_id VARCHAR(255)
        PRIMARY KEY,

    canonical_event_id BIGINT
        NOT NULL,

    payload_sha256 VARCHAR(64)
        NOT NULL,

    received_at TIMESTAMPTZ
        NOT NULL
        DEFAULT statement_timestamp(),


    CONSTRAINT chk_webhook_delivery_event_id

        CHECK (
            provider_event_id ~
                '^[A-Za-z0-9_-]{1,255}$'
        ),


    CONSTRAINT chk_webhook_delivery_payload_hash

        CHECK (
            payload_sha256 ~ '^[0-9a-f]{64}$'
        ),


    CONSTRAINT fk_webhook_delivery_payload_mapping

        FOREIGN KEY (
            payload_sha256,
            canonical_event_id
        )

        REFERENCES public.payment_webhook_payloads (
            payload_sha256,
            canonical_event_id
        )

        ON UPDATE RESTRICT
        ON DELETE RESTRICT

);


-- ======================================================
-- 9. BACKFILL EXISTING CANONICAL EVENTS
-- ======================================================

INSERT INTO public.payment_webhook_payloads (

    payload_sha256,

    canonical_event_id,

    created_at

)

SELECT

    payload_sha256,

    id,

    received_at

FROM public.payment_webhook_events;


-- ======================================================
-- 10. BACKFILL EXISTING DELIVERY IDENTITIES
-- ======================================================

INSERT INTO public.payment_webhook_deliveries (

    provider_event_id,

    canonical_event_id,

    payload_sha256,

    received_at

)

SELECT

    provider_event_id,

    id,

    payload_sha256,

    received_at

FROM public.payment_webhook_events;


-- ======================================================
-- 11. CREATE REPLAY LOOKUP INDEXES
-- ======================================================

CREATE INDEX idx_webhook_deliveries_canonical_event

ON public.payment_webhook_deliveries (

    canonical_event_id,

    received_at

);


CREATE INDEX idx_webhook_deliveries_payload_hash

ON public.payment_webhook_deliveries (

    payload_sha256

);


CREATE INDEX idx_webhook_deliveries_received_at

ON public.payment_webhook_deliveries (

    received_at

);


-- ======================================================
-- 12. PROTECT IMMUTABLE REPLAY MAPPINGS
-- ======================================================

CREATE FUNCTION public.prevent_webhook_replay_mutation()

RETURNS TRIGGER

LANGUAGE plpgsql

AS $$
BEGIN

    RAISE EXCEPTION
        'Webhook replay mappings are immutable'

        USING ERRCODE = '55000';

END;
$$;


-- ======================================================
-- 13. PROTECT PAYLOAD REGISTRY
-- ======================================================

CREATE TRIGGER trg_webhook_payload_immutable

BEFORE UPDATE OR DELETE

ON public.payment_webhook_payloads

FOR EACH ROW

EXECUTE FUNCTION
    public.prevent_webhook_replay_mutation();


CREATE TRIGGER trg_webhook_payload_no_truncate

BEFORE TRUNCATE

ON public.payment_webhook_payloads

FOR EACH STATEMENT

EXECUTE FUNCTION
    public.prevent_webhook_replay_mutation();


-- ======================================================
-- 14. PROTECT DELIVERY REGISTRY
-- ======================================================

CREATE TRIGGER trg_webhook_delivery_immutable

BEFORE UPDATE OR DELETE

ON public.payment_webhook_deliveries

FOR EACH ROW

EXECUTE FUNCTION
    public.prevent_webhook_replay_mutation();


CREATE TRIGGER trg_webhook_delivery_no_truncate

BEFORE TRUNCATE

ON public.payment_webhook_deliveries

FOR EACH STATEMENT

EXECUTE FUNCTION
    public.prevent_webhook_replay_mutation();


-- ======================================================
-- 15. VERIFY BACKFILL CONSISTENCY
-- ======================================================

DO $$
DECLARE

    event_count BIGINT;

    payload_count BIGINT;

    delivery_count BIGINT;

BEGIN

    SELECT COUNT(*)

    INTO event_count

    FROM public.payment_webhook_events;


    SELECT COUNT(*)

    INTO payload_count

    FROM public.payment_webhook_payloads;


    SELECT COUNT(*)

    INTO delivery_count

    FROM public.payment_webhook_deliveries;


    IF event_count <> payload_count

        OR event_count <> delivery_count

    THEN

        RAISE EXCEPTION
            'Webhook replay registry backfill mismatch';

    END IF;


    IF EXISTS (

        SELECT 1

        FROM public.payment_webhook_events e

        LEFT JOIN public.payment_webhook_payloads p

            ON p.payload_sha256 =
                e.payload_sha256

           AND p.canonical_event_id =
                e.id

        LEFT JOIN public.payment_webhook_deliveries d

            ON d.provider_event_id =
                e.provider_event_id

           AND d.canonical_event_id =
                e.id

           AND d.payload_sha256 =
                e.payload_sha256

        WHERE p.canonical_event_id IS NULL

           OR d.provider_event_id IS NULL

    )
    THEN

        RAISE EXCEPTION
            'Invalid historical webhook replay mapping';

    END IF;


    RAISE NOTICE
        'Replay registry backfill verified: % events',
        event_count;

END;
$$;


-- ======================================================
-- 16. DOCUMENT DATABASE STRUCTURE
-- ======================================================

COMMENT ON TABLE public.payment_webhook_payloads

IS 'Immutable canonical webhook payload registry';


COMMENT ON TABLE public.payment_webhook_deliveries

IS 'Immutable provider event ID to canonical event mapping';


COMMENT ON COLUMN
    public.payment_webhook_deliveries.canonical_event_id

IS 'References the canonical durable webhook processing event';


-- ======================================================
-- 17. COMMIT MIGRATION
-- ======================================================

COMMIT;


-- ======================================================
-- END OF MIGRATION 016
-- ======================================================
