
-- ==================================================
-- THE PLANT PARK
-- MIGRATION 018
-- DURABLE ADMINISTRATIVE AUDIT RECOVERY
-- ==================================================
--
-- Deployment stage: approved Render database only.
--
-- Requires administrative and payment lifecycle
-- migrations through migration 017.
--
-- Preserves existing administrative audit records.
--
-- No external payment provider operations.
--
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
    ) IS DISTINCT FROM 'APPROVED_RENDER_018'
    THEN
        RAISE EXCEPTION 'Explicit deployment approval required';
    END IF;

    IF NOT pg_try_advisory_xact_lock(20261219, 104) THEN
        RAISE EXCEPTION
            'Another deployment operation is running';
    END IF;

    RAISE NOTICE 'PASS: Render deployment safety guard';

    IF to_regclass('public.admins') IS NULL
       OR to_regclass('public.admin_audit_logs') IS NULL
       OR to_regclass('public.orders') IS NULL
       OR to_regclass('public.payment_attempts') IS NULL
       OR to_regclass('public.payment_recovery_jobs') IS NULL
    THEN

        RAISE EXCEPTION
            'Required administrative or payment tables are missing';

    END IF;


    IF to_regclass('public.admin_audit_operations')
        IS NOT NULL
    THEN

        RAISE EXCEPTION
            'Administrative audit operations already exist';

    END IF;

END;
$migration$;


-- ==================================================
-- 2. PAYMENT ATTEMPT IDENTITY
-- ==================================================
--
-- Bind each administrative operation to the exact
-- payment attempt and associated order.
--
-- ==================================================

ALTER TABLE public.payment_attempts

    ADD CONSTRAINT
        payment_attempts_audit_identity_unique

    UNIQUE (id, order_id);


-- ==================================================
-- 3. DURABLE ADMINISTRATIVE OPERATION LEDGER
-- ==================================================

CREATE TABLE public.admin_audit_operations (

    operation_id UUID PRIMARY KEY,


    -- Administrative identity.
    --
    -- Preserve the original administrator ID even
    -- if the administrator account is later removed.

    actor_admin_id BIGINT

        REFERENCES public.admins(id)

        ON DELETE SET NULL,

    original_actor_admin_id BIGINT NOT NULL,


    -- Trusted financial identity.

    payment_attempt_id BIGINT NOT NULL,

    order_id INTEGER NOT NULL,


    operation_type VARCHAR(50) NOT NULL

        DEFAULT 'payment_reconciliation',


    -- Request metadata.

    ip_address INET,

    user_agent VARCHAR(512),


    -- Operation execution lifecycle.

    operation_status VARCHAR(30) NOT NULL

        DEFAULT 'requested',


    -- Verified operation-specific evidence.

    outcome VARCHAR(30),

    outcome_details JSONB NOT NULL

        DEFAULT '{}'::jsonb,

    payment_state VARCHAR(30),

    provider_order_id VARCHAR(100),

    financial_mutation BOOLEAN,

    requires_review BOOLEAN NOT NULL

        DEFAULT FALSE,

    execution_error_code VARCHAR(100),


    -- Execution ownership.
    --
    -- An expired execution must not be restarted
    -- automatically by the audit recovery worker.

    execution_token UUID,

    execution_started_at TIMESTAMPTZ,

    execution_lease_expires_at TIMESTAMPTZ,

    outcome_recorded_at TIMESTAMPTZ,


    -- Audit delivery lifecycle.

    audit_status VARCHAR(30) NOT NULL

        DEFAULT 'pending',


    -- Recovery scheduling.

    recovery_attempts BIGINT NOT NULL

        DEFAULT 0,

    claim_token UUID,

    claimed_at TIMESTAMPTZ,

    lease_expires_at TIMESTAMPTZ,

    next_retry_at TIMESTAMPTZ,

    last_error_code VARCHAR(100),


    -- Lifecycle timestamps.

    created_at TIMESTAMPTZ NOT NULL

        DEFAULT clock_timestamp(),

    updated_at TIMESTAMPTZ NOT NULL

        DEFAULT clock_timestamp(),

    completed_at TIMESTAMPTZ,


    -- ==============================================
    -- A. FINANCIAL IDENTITY
    -- ==============================================

    CONSTRAINT admin_audit_operation_attempt_fk

        FOREIGN KEY (
            payment_attempt_id,
            order_id
        )

        REFERENCES public.payment_attempts (
            id,
            order_id
        )

        ON DELETE RESTRICT,


    CONSTRAINT admin_audit_operation_actor_check

        CHECK (

            original_actor_admin_id > 0

            AND (

                actor_admin_id IS NULL

                OR actor_admin_id =
                    original_actor_admin_id

            )

        ),


    CONSTRAINT admin_audit_operation_identity_check

        CHECK (

            payment_attempt_id > 0

            AND order_id > 0

        ),


    -- ==============================================
    -- B. SUPPORTED OPERATION TYPES
    -- ==============================================

    CONSTRAINT admin_audit_operation_type_check

        CHECK (

            operation_type =
                'payment_reconciliation'

        ),


    -- ==============================================
    -- C. EXECUTION STATES
    -- ==============================================

    CONSTRAINT admin_audit_operation_status_check

        CHECK (

            operation_status IN (

                'requested',

                'executing',

                'outcome_recorded',

                'outcome_unknown',

                'failed'

            )

        ),


    -- ==============================================
    -- D. RECONCILIATION OUTCOMES
    -- ==============================================

    CONSTRAINT admin_audit_operation_outcome_check

        CHECK (

            outcome IS NULL

            OR outcome IN (

                'linked',

                'already_processed',

                'not_found',

                'search_incomplete',

                'ambiguous',

                'conflict'

            )

        ),


    CONSTRAINT admin_audit_operation_result_check

        CHECK (

            (

                operation_status = 'outcome_recorded'

                AND outcome IS NOT NULL

                AND financial_mutation IS NOT NULL

                AND outcome_recorded_at IS NOT NULL

                AND execution_error_code IS NULL

            )

            OR

            (

                operation_status IN (

                    'requested',

                    'executing'

                )

                AND outcome IS NULL

                AND financial_mutation IS NULL

                AND outcome_recorded_at IS NULL

                AND execution_error_code IS NULL

            )

            OR

            (

                operation_status = 'outcome_unknown'

                AND outcome IS NULL

                AND financial_mutation IS NULL

                AND outcome_recorded_at IS NOT NULL

                AND execution_error_code IS NOT NULL

                AND requires_review = TRUE

            )

            OR

            (

                operation_status = 'failed'

                AND outcome IS NULL

                AND financial_mutation IS FALSE

                AND outcome_recorded_at IS NOT NULL

                AND execution_error_code IS NOT NULL

            )

        ),


    -- ==============================================
    -- E. PAYMENT STATE EVIDENCE
    -- ==============================================

    CONSTRAINT admin_audit_operation_payment_state_check

        CHECK (

            payment_state IS NULL

            OR payment_state IN (

                'creating',

                'creation_unknown',

                'awaiting_payment',

                'captured',

                'completed',

                'review_required',

                'closed'

            )

        ),


    CONSTRAINT admin_audit_operation_provider_check

        CHECK (

            provider_order_id IS NULL

            OR provider_order_id ~
                '^order_[A-Za-z0-9]+$'

        ),


    CONSTRAINT admin_audit_operation_linked_check

        CHECK (

            outcome IS DISTINCT FROM 'linked'

            OR (

                provider_order_id IS NOT NULL

                AND payment_state IS NOT NULL

                AND payment_state IN (

                    'awaiting_payment',

                    'review_required'

                )

            )

        ),


    CONSTRAINT admin_audit_operation_mutation_check

        CHECK (

            financial_mutation IS DISTINCT FROM TRUE

            OR outcome IS NOT DISTINCT FROM 'linked'

        ),


    CONSTRAINT admin_audit_operation_review_check

        CHECK (

            (

                outcome IS DISTINCT FROM 'ambiguous'

                AND outcome IS DISTINCT FROM 'conflict'

                AND payment_state
                    IS DISTINCT FROM 'review_required'

            )

            OR requires_review = TRUE

        ),


    -- ==============================================
    -- F. SANITIZED OUTCOME DETAILS
    -- ==============================================

    CONSTRAINT admin_audit_operation_details_check

        CHECK (

            jsonb_typeof(outcome_details) = 'object'

            AND octet_length(
                outcome_details::text
            ) <= 4096

        ),


    -- ==============================================
    -- G. EXECUTION CLAIM PROTECTION
    -- ==============================================

    CONSTRAINT admin_audit_operation_execution_check

        CHECK (

            (

                operation_status = 'executing'

                AND execution_token IS NOT NULL

                AND execution_started_at IS NOT NULL

                AND execution_lease_expires_at
                    IS NOT NULL

                AND execution_lease_expires_at >
                    execution_started_at

            )

            OR

            (

                operation_status <> 'executing'

                AND execution_token IS NULL

                AND execution_lease_expires_at IS NULL

            )

        ),


    -- ==============================================
    -- H. AUDIT DELIVERY STATES
    -- ==============================================

    CONSTRAINT admin_audit_operation_audit_status_check

        CHECK (

            audit_status IN (

                'pending',

                'processing',

                'retry_required',

                'recorded',

                'review_required'

            )

        ),


    CONSTRAINT admin_audit_operation_audit_ready_check

        CHECK (

            audit_status = 'pending'

            OR operation_status IN (

                'outcome_recorded',

                'outcome_unknown',

                'failed'

            )

        ),


    -- ==============================================
    -- I. RECOVERY CLAIM PROTECTION
    -- ==============================================

    CONSTRAINT admin_audit_operation_claim_check

        CHECK (

            (

                audit_status = 'processing'

                AND claim_token IS NOT NULL

                AND claimed_at IS NOT NULL

                AND lease_expires_at IS NOT NULL

                AND lease_expires_at > claimed_at

                AND recovery_attempts > 0

            )

            OR

            (

                audit_status <> 'processing'

                AND claim_token IS NULL

                AND claimed_at IS NULL

                AND lease_expires_at IS NULL

            )

        ),


    -- ==============================================
    -- J. RETRY SCHEDULING
    -- ==============================================

    CONSTRAINT admin_audit_operation_attempts_check

        CHECK (

            recovery_attempts >= 0

        ),


    CONSTRAINT admin_audit_operation_retry_check

        CHECK (

            (

                audit_status = 'retry_required'

                AND next_retry_at IS NOT NULL

            )

            OR

            (

                audit_status <> 'retry_required'

                AND next_retry_at IS NULL

            )

        ),


    -- ==============================================
    -- K. SANITIZED ERROR CODES
    -- ==============================================

    CONSTRAINT admin_audit_operation_error_check

        CHECK (

            (

                last_error_code IS NULL

                OR last_error_code ~
                    '^[A-Z][A-Z0-9_]{0,99}$'

            )

            AND

            (

                execution_error_code IS NULL

                OR execution_error_code ~
                    '^[A-Z][A-Z0-9_]{0,99}$'

            )

        ),


    -- ==============================================
    -- L. AUDIT COMPLETION
    -- ==============================================

    CONSTRAINT admin_audit_operation_completed_check

        CHECK (

            (audit_status = 'recorded')

            =

            (completed_at IS NOT NULL)

        ),


    -- ==============================================
    -- M. TIMESTAMP CONSISTENCY
    -- ==============================================

    CONSTRAINT admin_audit_operation_timestamp_check

        CHECK (

            updated_at >= created_at

            AND (

                execution_started_at IS NULL

                OR execution_started_at >= created_at

            )

            AND (

                outcome_recorded_at IS NULL

                OR outcome_recorded_at >= created_at

            )

            AND (

                claimed_at IS NULL

                OR claimed_at >= created_at

            )

            AND (

                completed_at IS NULL

                OR (

                    outcome_recorded_at IS NOT NULL

                    AND completed_at >=
                        outcome_recorded_at

                )

            )

        )

);


-- ==================================================
-- 4. EXTEND EXISTING ADMINISTRATIVE AUDIT LOGS
-- ==================================================
--
-- Existing audit callers remain compatible.
--
-- Historical records retain NULL operation IDs
-- and NULL operation phases.
--
-- ==================================================

ALTER TABLE public.admin_audit_logs

    ADD COLUMN operation_id UUID,

    ADD COLUMN operation_phase VARCHAR(20);


ALTER TABLE public.admin_audit_logs

    ADD CONSTRAINT admin_audit_logs_operation_fk

        FOREIGN KEY (operation_id)

        REFERENCES public.admin_audit_operations(
            operation_id
        )

        ON DELETE RESTRICT;


ALTER TABLE public.admin_audit_logs

    ADD CONSTRAINT admin_audit_logs_operation_phase_check

        CHECK (

            (

                operation_id IS NULL

                AND operation_phase IS NULL

            )

            OR

            (

                operation_id IS NOT NULL

                AND operation_phase IS NOT NULL

                AND (

                    (

                        operation_phase = 'intent'

                        AND action =
                            'PAYMENT_RECONCILIATION_REQUESTED'

                    )

                    OR

                    (

                        operation_phase = 'terminal'

                        AND action IN (

                            'PAYMENT_RECONCILIATION_RESULT',

                            'PAYMENT_RECONCILIATION_ERROR',

                            'PAYMENT_RECONCILIATION_OUTCOME_UNKNOWN'

                        )

                    )

                )

            )

        );


-- ==================================================
-- 5. AUDIT DEDUPLICATION
-- ==================================================
--
-- Maximum one intent record and one terminal
-- record for each durable operation.
--
-- ==================================================

CREATE UNIQUE INDEX admin_audit_logs_operation_phase_idx

ON public.admin_audit_logs (

    operation_id,

    operation_phase

)

WHERE operation_id IS NOT NULL;


-- ==================================================
-- 6. OPERATION EXECUTION INDEXES
-- ==================================================

CREATE INDEX admin_audit_operations_attempt_idx

ON public.admin_audit_operations (

    payment_attempt_id,

    created_at DESC

);


CREATE INDEX admin_audit_operations_actor_idx

ON public.admin_audit_operations (

    original_actor_admin_id,

    created_at DESC

);


CREATE INDEX admin_audit_operations_execution_expiry_idx

ON public.admin_audit_operations (

    execution_lease_expires_at,

    operation_id

)

WHERE operation_status = 'executing';


CREATE INDEX admin_audit_operations_requested_idx

ON public.admin_audit_operations (

    created_at,

    operation_id

)

WHERE operation_status = 'requested';


CREATE UNIQUE INDEX admin_audit_operations_execution_token_idx

ON public.admin_audit_operations (

    execution_token

)

WHERE execution_token IS NOT NULL;


-- ==================================================
-- 7. AUDIT RECOVERY INDEXES
-- ==================================================

CREATE INDEX admin_audit_operations_pending_idx

ON public.admin_audit_operations (

    outcome_recorded_at,

    operation_id

)

WHERE audit_status = 'pending'

AND operation_status IN (

    'outcome_recorded',

    'outcome_unknown',

    'failed'

);


CREATE INDEX admin_audit_operations_retry_idx

ON public.admin_audit_operations (

    next_retry_at,

    operation_id

)

WHERE audit_status = 'retry_required';


CREATE INDEX admin_audit_operations_expired_claim_idx

ON public.admin_audit_operations (

    lease_expires_at,

    operation_id

)

WHERE audit_status = 'processing';


CREATE UNIQUE INDEX admin_audit_operations_claim_token_idx

ON public.admin_audit_operations (

    claim_token

)

WHERE claim_token IS NOT NULL;


CREATE INDEX admin_audit_operations_review_idx

ON public.admin_audit_operations (

    updated_at,

    operation_id

)

WHERE audit_status = 'review_required'

OR requires_review = TRUE;


-- ==================================================
-- 8. PROTECT DURABLE OPERATION EVIDENCE
-- ==================================================

CREATE FUNCTION public.protect_admin_audit_operation()

RETURNS TRIGGER

LANGUAGE plpgsql

AS $function$
BEGIN

    IF TG_OP = 'DELETE' THEN

        RAISE EXCEPTION
            'Durable administrative operations cannot be deleted';

    END IF;


    -- Immutable operation identity.

    IF NEW.operation_id
            IS DISTINCT FROM OLD.operation_id

       OR NEW.original_actor_admin_id
            IS DISTINCT FROM OLD.original_actor_admin_id

       OR NEW.payment_attempt_id
            IS DISTINCT FROM OLD.payment_attempt_id

       OR NEW.order_id
            IS DISTINCT FROM OLD.order_id

       OR NEW.operation_type
            IS DISTINCT FROM OLD.operation_type

       OR NEW.ip_address
            IS DISTINCT FROM OLD.ip_address

       OR NEW.user_agent
            IS DISTINCT FROM OLD.user_agent

       OR NEW.created_at
            IS DISTINCT FROM OLD.created_at

    THEN

        RAISE EXCEPTION
            'Administrative operation identity is immutable';

    END IF;


    -- Permit administrator removal through
    -- the existing ON DELETE SET NULL policy.
    -- Never permit reassignment to another actor.

    IF NEW.actor_admin_id
            IS DISTINCT FROM OLD.actor_admin_id

       AND NEW.actor_admin_id IS NOT NULL

    THEN

        RAISE EXCEPTION
            'Administrative operation actor cannot be reassigned';

    END IF;


    -- Protect terminal execution evidence.

    IF OLD.operation_status IN (

        'outcome_recorded',

        'outcome_unknown',

        'failed'

    ) THEN

        IF NEW.operation_status
                IS DISTINCT FROM OLD.operation_status

           OR NEW.outcome
                IS DISTINCT FROM OLD.outcome

           OR NEW.outcome_details
                IS DISTINCT FROM OLD.outcome_details

           OR NEW.payment_state
                IS DISTINCT FROM OLD.payment_state

           OR NEW.provider_order_id
                IS DISTINCT FROM OLD.provider_order_id

           OR NEW.financial_mutation
                IS DISTINCT FROM OLD.financial_mutation

           OR NEW.requires_review
                IS DISTINCT FROM OLD.requires_review

           OR NEW.execution_error_code
                IS DISTINCT FROM OLD.execution_error_code

           OR NEW.outcome_recorded_at
                IS DISTINCT FROM OLD.outcome_recorded_at

           OR NEW.execution_started_at
                IS DISTINCT FROM OLD.execution_started_at

        THEN

            RAISE EXCEPTION
                'Recorded administrative outcomes are immutable';

        END IF;

    END IF;


    -- Prevent execution state regression.

    IF OLD.operation_status = 'executing'

       AND NEW.operation_status = 'requested'

    THEN

        RAISE EXCEPTION
            'Administrative execution cannot be restarted';

    END IF;


    IF OLD.operation_status = 'requested'

       AND NEW.operation_status NOT IN (

           'requested',

           'executing',

           'failed',

           'outcome_unknown'

       )

    THEN

        RAISE EXCEPTION
            'Invalid administrative execution transition';

    END IF;


    -- Recovery counters must never decrease.

    IF NEW.recovery_attempts < OLD.recovery_attempts THEN

        RAISE EXCEPTION
            'Audit recovery counter cannot decrease';

    END IF;


    -- A completed audit cannot be reopened.

    IF OLD.audit_status = 'recorded'

       AND (

           NEW.audit_status
                IS DISTINCT FROM OLD.audit_status

           OR NEW.completed_at
                IS DISTINCT FROM OLD.completed_at

       )

    THEN

        RAISE EXCEPTION
            'Completed administrative audit cannot be reopened';

    END IF;


    RETURN NEW;

END;
$function$;


CREATE TRIGGER protect_admin_audit_operation_trigger

BEFORE UPDATE OR DELETE

ON public.admin_audit_operations

FOR EACH ROW

EXECUTE FUNCTION public.protect_admin_audit_operation();


-- ==================================================
-- 9. PROTECT DURABLE AUDIT LOG RECORDS
-- ==================================================
--
-- Preserve existing non-operation audit callers.
--
-- Durable operation audit entries cannot be
-- modified or deleted, except administrator
-- references may become NULL when an account
-- is removed.
--
-- ==================================================

CREATE FUNCTION public.protect_durable_admin_audit_log()

RETURNS TRIGGER

LANGUAGE plpgsql

AS $function$
BEGIN

    IF TG_OP = 'DELETE' THEN

        IF OLD.operation_id IS NOT NULL THEN

            RAISE EXCEPTION
                'Durable audit records cannot be deleted';

        END IF;

        RETURN OLD;

    END IF;


    IF NEW.operation_id
            IS DISTINCT FROM OLD.operation_id

       OR NEW.operation_phase
            IS DISTINCT FROM OLD.operation_phase

    THEN

        RAISE EXCEPTION
            'Audit operation identity cannot be changed';

    END IF;


    IF OLD.operation_id IS NULL THEN

        RETURN NEW;

    END IF;


    IF NEW.id IS DISTINCT FROM OLD.id

       OR NEW.action IS DISTINCT FROM OLD.action

       OR NEW.details IS DISTINCT FROM OLD.details

       OR NEW.ip_address IS DISTINCT FROM OLD.ip_address

       OR NEW.user_agent IS DISTINCT FROM OLD.user_agent

       OR NEW.created_at IS DISTINCT FROM OLD.created_at

       OR (

           NEW.actor_admin_id
                IS DISTINCT FROM OLD.actor_admin_id

           AND NEW.actor_admin_id IS NOT NULL

       )

       OR (

           NEW.target_admin_id
                IS DISTINCT FROM OLD.target_admin_id

           AND NEW.target_admin_id IS NOT NULL

       )

    THEN

        RAISE EXCEPTION
            'Durable audit evidence is immutable';

    END IF;


    RETURN NEW;

END;
$function$;


CREATE TRIGGER protect_durable_admin_audit_log_trigger

BEFORE UPDATE OR DELETE

ON public.admin_audit_logs

FOR EACH ROW

EXECUTE FUNCTION public.protect_durable_admin_audit_log();


-- ==================================================
-- 10. PREVENT ACCIDENTAL TRUNCATION
-- ==================================================

CREATE FUNCTION public.prevent_admin_audit_truncate()

RETURNS TRIGGER

LANGUAGE plpgsql

AS $function$
BEGIN

    RAISE EXCEPTION
        'Administrative audit tables cannot be truncated';

END;
$function$;


CREATE TRIGGER prevent_admin_audit_operations_truncate

BEFORE TRUNCATE

ON public.admin_audit_operations

FOR EACH STATEMENT

EXECUTE FUNCTION public.prevent_admin_audit_truncate();


CREATE TRIGGER prevent_admin_audit_logs_truncate

BEFORE TRUNCATE

ON public.admin_audit_logs

FOR EACH STATEMENT

EXECUTE FUNCTION public.prevent_admin_audit_truncate();


-- ==================================================
-- 11. DATABASE DOCUMENTATION
-- ==================================================

COMMENT ON TABLE public.admin_audit_operations IS

    'Durable administrative payment reconciliation operations and audit recovery state';


COMMENT ON COLUMN
    public.admin_audit_operations.original_actor_admin_id IS

    'Immutable administrator identity preserved independently of account deletion';


COMMENT ON COLUMN
    public.admin_audit_operations.financial_mutation IS

    'Whether this specific operation committed a financial state mutation; NULL means unknown or not recorded';


COMMENT ON COLUMN
    public.admin_audit_operations.execution_token IS

    'Execution ownership token used to fence interrupted administrative operations';


COMMENT ON COLUMN
    public.admin_audit_operations.claim_token IS

    'Audit recovery ownership token; not authorization to execute financial operations';


COMMENT ON COLUMN
    public.admin_audit_operations.requires_review IS

    'Indicates that the administrative operation or financial evidence requires review';


COMMENT ON COLUMN
    public.admin_audit_logs.operation_id IS

    'Optional durable administrative operation reference';


COMMENT ON COLUMN
    public.admin_audit_logs.operation_phase IS

    'Intent or terminal audit phase used for operation-level deduplication';


-- ==================================================
-- 12. COMMIT MIGRATION
-- ==================================================

COMMIT;
