
-- ==================================================
-- THE PLANT PARK
-- Migration 017: Durable Payment Recovery
-- ==================================================
--
-- Deployment target: APPROVED RENDER DATABASE
--
-- Responsibilities:
-- 1. Persist payment recovery jobs.
-- 2. Prevent duplicate recovery jobs.
-- 3. Support distributed worker claims.
-- 4. Support expired lease recovery.
-- 5. Persist retry scheduling.
-- 6. Preserve manual review conditions.
--
-- Does not create charges, fulfill orders,
-- deduct inventory or modify existing payments.
-- ==================================================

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
    ) IS DISTINCT FROM 'APPROVED_RENDER_017'
    THEN
        RAISE EXCEPTION 'Explicit deployment approval required';
    END IF;

    IF NOT pg_try_advisory_xact_lock(20261219, 104) THEN
        RAISE EXCEPTION
            'Another deployment operation is running';
    END IF;

    RAISE NOTICE 'PASS: Render deployment safety guard';

    IF to_regclass(
        'public.payment_attempts'
    ) IS NULL

       OR to_regclass(
           'public.payment_transactions'
       ) IS NULL

       OR to_regclass(
           'public.order_fulfillments'
       ) IS NULL

       OR to_regclass(
           'public.payment_webhook_events'
       ) IS NULL

       OR to_regclass(
           'public.payment_webhook_payloads'
       ) IS NULL

       OR to_regclass(
           'public.payment_webhook_deliveries'
       ) IS NULL

    THEN

        RAISE EXCEPTION
            'Required payment lifecycle migrations are missing';

    END IF;


    IF to_regclass(
        'public.payment_recovery_jobs'
    ) IS NOT NULL THEN

        RAISE EXCEPTION
            'Payment recovery jobs table already exists';

    END IF;

END;
$migration$;


-- ==================================================
-- 2. CREATE DURABLE RECOVERY TABLE
-- ==================================================

CREATE TABLE public.payment_recovery_jobs (

    payment_attempt_id BIGINT PRIMARY KEY

        REFERENCES public.payment_attempts(id)

        ON UPDATE RESTRICT

        ON DELETE RESTRICT,


    recovery_status VARCHAR(30)

        NOT NULL

        DEFAULT 'pending',


    processing_attempts BIGINT

        NOT NULL

        DEFAULT 0,


    consecutive_failures INTEGER

        NOT NULL

        DEFAULT 0,


    next_retry_at TIMESTAMPTZ

        DEFAULT statement_timestamp(),


    claim_token UUID,


    claimed_at TIMESTAMPTZ,


    lease_expires_at TIMESTAMPTZ,


    last_error_code VARCHAR(100),


    last_checked_at TIMESTAMPTZ,


    completed_at TIMESTAMPTZ,


    created_at TIMESTAMPTZ

        NOT NULL

        DEFAULT statement_timestamp(),


    updated_at TIMESTAMPTZ

        NOT NULL

        DEFAULT statement_timestamp(),


    -- ==============================================
    -- 3. VALID RECOVERY STATES
    -- ==============================================

    CONSTRAINT payment_recovery_status_check

        CHECK (

            recovery_status IN (

                'pending',

                'processing',

                'retry_required',

                'completed',

                'review_required',

                'closed'

            )

        ),


    -- ==============================================
    -- 4. ATTEMPT COUNTER VALIDATION
    -- ==============================================

    CONSTRAINT payment_recovery_attempts_check

        CHECK (

            processing_attempts >= 0

            AND consecutive_failures >= 0

            AND consecutive_failures
                <= processing_attempts

        ),


    -- ==============================================
    -- 5. ACTIVE CLAIM CONSISTENCY
    -- ==============================================

    CONSTRAINT payment_recovery_claim_check

        CHECK (

            (

                recovery_status = 'processing'

                AND claim_token IS NOT NULL

                AND claimed_at IS NOT NULL

                AND lease_expires_at IS NOT NULL

                AND lease_expires_at > claimed_at

                AND processing_attempts > 0

            )

            OR

            (

                recovery_status <> 'processing'

                AND claim_token IS NULL

                AND claimed_at IS NULL

                AND lease_expires_at IS NULL

            )

        ),


    -- ==============================================
    -- 6. RETRY SCHEDULING CONSISTENCY
    -- ==============================================

    CONSTRAINT payment_recovery_retry_check

        CHECK (

            (

                recovery_status IN (

                    'pending',

                    'retry_required'

                )

                AND next_retry_at IS NOT NULL

            )

            OR

            (

                recovery_status NOT IN (

                    'pending',

                    'retry_required'

                )

                AND next_retry_at IS NULL

            )

        ),


    -- ==============================================
    -- 7. COMPLETION CONSISTENCY
    -- ==============================================

    CONSTRAINT payment_recovery_completion_check

        CHECK (

            (

                recovery_status IN (

                    'completed',

                    'closed'

                )

                AND completed_at IS NOT NULL

            )

            OR

            (

                recovery_status NOT IN (

                    'completed',

                    'closed'

                )

                AND completed_at IS NULL

            )

        ),


    -- ==============================================
    -- 8. ERROR CODE VALIDATION
    -- ==============================================

    CONSTRAINT payment_recovery_error_code_check

        CHECK (

            last_error_code IS NULL

            OR last_error_code ~
                '^[A-Z][A-Z0-9_]{0,99}$'

        ),


    CONSTRAINT payment_recovery_review_reason_check

        CHECK (

            recovery_status <> 'review_required'

            OR last_error_code IS NOT NULL

        ),


    -- ==============================================
    -- 9. TIMESTAMP CONSISTENCY
    -- ==============================================

    CONSTRAINT payment_recovery_timestamp_check

        CHECK (

            updated_at >= created_at

            AND (

                claimed_at IS NULL

                OR claimed_at >= created_at

            )

            AND (

                last_checked_at IS NULL

                OR last_checked_at >= created_at

            )

            AND (

                completed_at IS NULL

                OR completed_at >= created_at

            )

            AND (

                next_retry_at IS NULL

                OR next_retry_at >= created_at

            )

        )

);


-- ==================================================
-- 10. READY RECOVERY JOB INDEX
-- ==================================================

CREATE INDEX payment_recovery_ready_idx

ON public.payment_recovery_jobs (

    next_retry_at,

    payment_attempt_id

)

WHERE recovery_status IN (

    'pending',

    'retry_required'

);


-- ==================================================
-- 11. EXPIRED CLAIM RECOVERY INDEX
-- ==================================================

CREATE INDEX payment_recovery_expired_lease_idx

ON public.payment_recovery_jobs (

    lease_expires_at,

    payment_attempt_id

)

WHERE recovery_status = 'processing';


-- ==================================================
-- 12. UNIQUE ACTIVE CLAIM TOKEN
-- ==================================================

CREATE UNIQUE INDEX payment_recovery_claim_token_idx

ON public.payment_recovery_jobs (

    claim_token

)

WHERE claim_token IS NOT NULL;


-- ==================================================
-- 13. ADMINISTRATIVE REVIEW INDEX
-- ==================================================

CREATE INDEX payment_recovery_review_idx

ON public.payment_recovery_jobs (

    updated_at,

    payment_attempt_id

)

WHERE recovery_status = 'review_required';


-- ==================================================
-- 14. PAYMENT ATTEMPT DISCOVERY INDEX
-- ==================================================

CREATE INDEX payment_attempts_capture_recovery_idx

ON public.payment_attempts (

    updated_at,

    id

)

WHERE state IN (

    'awaiting_payment',

    'captured'

)

AND razorpay_order_id IS NOT NULL;


-- ==================================================
-- 15. REGISTER EXISTING RECOVERABLE ATTEMPTS
-- ==================================================
--
-- Queue registration does not authorize payment
-- fulfillment or establish that a payment exists.
--
-- The recovery service must independently verify
-- all provider and financial evidence.
-- ==================================================

INSERT INTO public.payment_recovery_jobs (

    payment_attempt_id,

    recovery_status,

    next_retry_at

)

SELECT

    attempt.id,

    'pending',

    statement_timestamp()

FROM public.payment_attempts AS attempt

WHERE attempt.state IN (

    'awaiting_payment',

    'captured'

)

AND attempt.razorpay_order_id IS NOT NULL

ON CONFLICT (payment_attempt_id)

DO NOTHING;


-- ==================================================
-- 16. DOCUMENT DATABASE RESPONSIBILITIES
-- ==================================================

COMMENT ON TABLE public.payment_recovery_jobs IS

    'Durable scheduling and claim metadata for payment recovery; not a financial ledger';


COMMENT ON COLUMN
    public.payment_recovery_jobs.payment_attempt_id IS

    'Unique reference to an existing durable payment attempt';


COMMENT ON COLUMN
    public.payment_recovery_jobs.processing_attempts IS

    'Total number of acquired recovery claims';


COMMENT ON COLUMN
    public.payment_recovery_jobs.consecutive_failures IS

    'Consecutive operational failures; successful pending-payment checks do not increment this counter';


COMMENT ON COLUMN
    public.payment_recovery_jobs.claim_token IS

    'Unique ownership token for the active recovery claim';


COMMENT ON COLUMN
    public.payment_recovery_jobs.lease_expires_at IS

    'Database-clock expiration of the active recovery claim';


COMMENT ON COLUMN
    public.payment_recovery_jobs.last_checked_at IS

    'Time of the most recent completed recovery inspection';


-- ==================================================
-- 17. MIGRATION SUMMARY
-- ==================================================

DO $migration$

DECLARE

    recovery_job_count BIGINT;

BEGIN

    SELECT COUNT(*)

    INTO recovery_job_count

    FROM public.payment_recovery_jobs;


    RAISE NOTICE

        'Payment recovery infrastructure created';

    RAISE NOTICE

        'Existing recovery jobs registered: %',

        recovery_job_count;

END;

$migration$;


COMMIT;


-- ==================================================
-- END OF MIGRATION 017
-- ==================================================
