-- ==================================================
-- THE PLANT PARK
-- RENDER POST-DEPLOYMENT SCHEMA VERIFICATION
-- READ-ONLY VERIFICATION
-- ==================================================

BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
SET LOCAL search_path = pg_catalog, public;
SET LOCAL standard_conforming_strings = on;

-- ==================================================
-- 1. DATABASE SAFETY
-- ==================================================

DO $verify$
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

    IF NOT pg_try_advisory_xact_lock(20261219, 104) THEN
        RAISE EXCEPTION 'Another deployment operation is running';
    END IF;

    RAISE NOTICE 'PASS: Database identity verified';
END;
$verify$;

-- ==================================================
-- 2. VERIFY ALL 22 APPLICATION TABLES
-- ==================================================

DO $verify$
DECLARE
    required_table TEXT;
    actual_count INTEGER;
BEGIN
    FOREACH required_table IN ARRAY ARRAY[
        'admins',
        'admin_permissions',
        'admin_permission_assignments',
        'admin_invitations',
        'admin_auth_verifications',
        'admin_audit_logs',
        'users',
        'plants',
        'categories',
        'cart_items',
        'favorites',
        'orders',
        'order_items',
        'auth_verifications',
        'payment_attempts',
        'payment_transactions',
        'payment_webhook_events',
        'order_fulfillments',
        'payment_webhook_payloads',
        'payment_webhook_deliveries',
        'payment_recovery_jobs',
        'admin_audit_operations'
    ]
    LOOP
        IF NOT EXISTS (
            SELECT 1
            FROM pg_class c
            JOIN pg_namespace n
              ON n.oid = c.relnamespace
            WHERE n.nspname = 'public'
              AND c.relname = required_table
              AND c.relkind IN ('r', 'p')
        ) THEN
            RAISE EXCEPTION
                'Required application table missing: %',
                required_table;
        END IF;
    END LOOP;

    SELECT COUNT(*)
    INTO actual_count
    FROM pg_class c
    JOIN pg_namespace n
      ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p');

    IF actual_count <> 22 THEN
        RAISE EXCEPTION
            'Expected 22 application tables, found %',
            actual_count;
    END IF;

    RAISE NOTICE 'PASS: All 22 application tables verified';
END;
$verify$;

-- ==================================================
-- 3. VERIFY REQUIRED DEPLOYMENT COLUMNS
-- ==================================================

DO $verify$
DECLARE
    expected RECORD;
BEGIN
    FOR expected IN
        SELECT *
        FROM (
            VALUES
                ('plants', 'reserved_stock'),
                ('plants', 'is_active'),
                ('orders', 'idempotency_key'),
                ('orders', 'checkout_fingerprint'),
                ('payment_webhook_events', 'provider_order_id'),
                ('payment_webhook_events', 'provider_payment_id'),
                ('payment_webhook_events', 'provider_refund_id'),
                ('payment_webhook_events', 'recovery_ready'),
                ('payment_webhook_events', 'next_retry_at'),
                ('payment_webhook_events', 'claimed_at'),
                ('payment_webhook_events', 'claim_token'),
                ('payment_webhook_events', 'lease_expires_at'),
                ('admin_audit_logs', 'operation_id'),
                ('admin_audit_logs', 'operation_phase')
        ) AS required(table_name, column_name)
    LOOP
        IF NOT EXISTS (
            SELECT 1
            FROM information_schema.columns c
            WHERE c.table_schema = 'public'
              AND c.table_name = expected.table_name
              AND c.column_name = expected.column_name
        ) THEN
            RAISE EXCEPTION
                'Required column missing: %.%',
                expected.table_name,
                expected.column_name;
        END IF;
    END LOOP;

    RAISE NOTICE 'PASS: Required deployment columns verified';
END;
$verify$;

-- ==================================================
-- 4. VERIFY ADMINISTRATIVE PERMISSIONS
-- ==================================================

DO $verify$
DECLARE
    required_permission TEXT;
BEGIN
    FOREACH required_permission IN ARRAY ARRAY[
        'manage_plants',
        'manage_categories',
        'manage_orders',
        'manage_customers',
        'manage_inventory',
        'view_analytics',
        'view_audit_logs',
        'view_payments',
        'reconcile_payments'
    ]
    LOOP
        IF (
            SELECT COUNT(*)
            FROM public.admin_permissions
            WHERE permission_key = required_permission
        ) <> 1 THEN
            RAISE EXCEPTION
                'Missing or duplicate permission: %',
                required_permission;
        END IF;
    END LOOP;

    IF (SELECT COUNT(*) FROM public.admin_permissions) <> 9 THEN
        RAISE EXCEPTION 'Expected exactly nine administrative permissions';
    END IF;

    RAISE NOTICE 'PASS: Exactly nine required permissions verified';
END;
$verify$;

-- ==================================================
-- 5. VERIFY ALL 153 TABLE CONSTRAINTS (EXCLUDING NOT NULL)
-- ==================================================
-- Baseline: isolated rehearsal of the Render backup and migrations 010-018.
-- Inventory SHA256: ac358ff76ec9bddd083b0c7c0037ab4be385c24235439481cfaecfc27e1b2832
-- Definitions are compared exactly with the PostgreSQL catalog deparser.
-- NOT NULL constraints are not included in the supplied inventory.

DO $inventory$
DECLARE
    mismatch RECORD;
    actual_count INTEGER;
BEGIN
    SELECT COUNT(*) INTO actual_count
    FROM (
        SELECT
            r.relname::text AS table_name,
            c.conname::text AS object_name,
            pg_get_constraintdef(c.oid) AS definition,
            c.convalidated AS validated
        FROM pg_constraint c
        JOIN pg_class r ON r.oid = c.conrelid
        JOIN pg_namespace n ON n.oid = r.relnamespace
        WHERE n.nspname = 'public'
          AND c.contype <> 'n'
    ) AS catalog_inventory;

    IF actual_count <> 153 THEN
        RAISE EXCEPTION 'Expected 153 constraint entries, found %', actual_count;
    END IF;

    WITH expected(table_name, object_name, definition) AS (
        VALUES
                ('admin_audit_logs', 'admin_audit_logs_actor_admin_id_fkey', 'FOREIGN KEY (actor_admin_id) REFERENCES admins(id) ON DELETE SET NULL'),
                ('admin_audit_logs', 'admin_audit_logs_operation_fk', 'FOREIGN KEY (operation_id) REFERENCES admin_audit_operations(operation_id) ON DELETE RESTRICT'),
                ('admin_audit_logs', 'admin_audit_logs_operation_phase_check', 'CHECK ((((operation_id IS NULL) AND (operation_phase IS NULL)) OR ((operation_id IS NOT NULL) AND (operation_phase IS NOT NULL) AND ((((operation_phase)::text = ''intent''::text) AND ((action)::text = ''PAYMENT_RECONCILIATION_REQUESTED''::text)) OR (((operation_phase)::text = ''terminal''::text) AND ((action)::text = ANY ((ARRAY[''PAYMENT_RECONCILIATION_RESULT''::character varying, ''PAYMENT_RECONCILIATION_ERROR''::character varying, ''PAYMENT_RECONCILIATION_OUTCOME_UNKNOWN''::character varying])::text[])))))))'),
                ('admin_audit_logs', 'admin_audit_logs_pkey', 'PRIMARY KEY (id)'),
                ('admin_audit_logs', 'admin_audit_logs_target_admin_id_fkey', 'FOREIGN KEY (target_admin_id) REFERENCES admins(id) ON DELETE SET NULL'),
                ('admin_audit_operations', 'admin_audit_operation_actor_check', 'CHECK (((original_actor_admin_id > 0) AND ((actor_admin_id IS NULL) OR (actor_admin_id = original_actor_admin_id))))'),
                ('admin_audit_operations', 'admin_audit_operation_attempt_fk', 'FOREIGN KEY (payment_attempt_id, order_id) REFERENCES payment_attempts(id, order_id) ON DELETE RESTRICT'),
                ('admin_audit_operations', 'admin_audit_operation_attempts_check', 'CHECK ((recovery_attempts >= 0))'),
                ('admin_audit_operations', 'admin_audit_operation_audit_ready_check', 'CHECK ((((audit_status)::text = ''pending''::text) OR ((operation_status)::text = ANY ((ARRAY[''outcome_recorded''::character varying, ''outcome_unknown''::character varying, ''failed''::character varying])::text[]))))'),
                ('admin_audit_operations', 'admin_audit_operation_audit_status_check', 'CHECK (((audit_status)::text = ANY ((ARRAY[''pending''::character varying, ''processing''::character varying, ''retry_required''::character varying, ''recorded''::character varying, ''review_required''::character varying])::text[])))'),
                ('admin_audit_operations', 'admin_audit_operation_claim_check', 'CHECK (((((audit_status)::text = ''processing''::text) AND (claim_token IS NOT NULL) AND (claimed_at IS NOT NULL) AND (lease_expires_at IS NOT NULL) AND (lease_expires_at > claimed_at) AND (recovery_attempts > 0)) OR (((audit_status)::text <> ''processing''::text) AND (claim_token IS NULL) AND (claimed_at IS NULL) AND (lease_expires_at IS NULL))))'),
                ('admin_audit_operations', 'admin_audit_operation_completed_check', 'CHECK ((((audit_status)::text = ''recorded''::text) = (completed_at IS NOT NULL)))'),
                ('admin_audit_operations', 'admin_audit_operation_details_check', 'CHECK (((jsonb_typeof(outcome_details) = ''object''::text) AND (octet_length((outcome_details)::text) <= 4096)))'),
                ('admin_audit_operations', 'admin_audit_operation_error_check', 'CHECK ((((last_error_code IS NULL) OR ((last_error_code)::text ~ ''^[A-Z][A-Z0-9_]{0,99}$''::text)) AND ((execution_error_code IS NULL) OR ((execution_error_code)::text ~ ''^[A-Z][A-Z0-9_]{0,99}$''::text))))'),
                ('admin_audit_operations', 'admin_audit_operation_execution_check', 'CHECK (((((operation_status)::text = ''executing''::text) AND (execution_token IS NOT NULL) AND (execution_started_at IS NOT NULL) AND (execution_lease_expires_at IS NOT NULL) AND (execution_lease_expires_at > execution_started_at)) OR (((operation_status)::text <> ''executing''::text) AND (execution_token IS NULL) AND (execution_lease_expires_at IS NULL))))'),
                ('admin_audit_operations', 'admin_audit_operation_identity_check', 'CHECK (((payment_attempt_id > 0) AND (order_id > 0)))'),
                ('admin_audit_operations', 'admin_audit_operation_linked_check', 'CHECK ((((outcome)::text IS DISTINCT FROM ''linked''::text) OR ((provider_order_id IS NOT NULL) AND (payment_state IS NOT NULL) AND ((payment_state)::text = ANY ((ARRAY[''awaiting_payment''::character varying, ''review_required''::character varying])::text[])))))'),
                ('admin_audit_operations', 'admin_audit_operation_mutation_check', 'CHECK (((financial_mutation IS DISTINCT FROM true) OR (NOT ((outcome)::text IS DISTINCT FROM ''linked''::text))))'),
                ('admin_audit_operations', 'admin_audit_operation_outcome_check', 'CHECK (((outcome IS NULL) OR ((outcome)::text = ANY ((ARRAY[''linked''::character varying, ''already_processed''::character varying, ''not_found''::character varying, ''search_incomplete''::character varying, ''ambiguous''::character varying, ''conflict''::character varying])::text[]))))'),
                ('admin_audit_operations', 'admin_audit_operation_payment_state_check', 'CHECK (((payment_state IS NULL) OR ((payment_state)::text = ANY ((ARRAY[''creating''::character varying, ''creation_unknown''::character varying, ''awaiting_payment''::character varying, ''captured''::character varying, ''completed''::character varying, ''review_required''::character varying, ''closed''::character varying])::text[]))))'),
                ('admin_audit_operations', 'admin_audit_operation_provider_check', 'CHECK (((provider_order_id IS NULL) OR ((provider_order_id)::text ~ ''^order_[A-Za-z0-9]+$''::text)))'),
                ('admin_audit_operations', 'admin_audit_operation_result_check', 'CHECK (((((operation_status)::text = ''outcome_recorded''::text) AND (outcome IS NOT NULL) AND (financial_mutation IS NOT NULL) AND (outcome_recorded_at IS NOT NULL) AND (execution_error_code IS NULL)) OR (((operation_status)::text = ANY ((ARRAY[''requested''::character varying, ''executing''::character varying])::text[])) AND (outcome IS NULL) AND (financial_mutation IS NULL) AND (outcome_recorded_at IS NULL) AND (execution_error_code IS NULL)) OR (((operation_status)::text = ''outcome_unknown''::text) AND (outcome IS NULL) AND (financial_mutation IS NULL) AND (outcome_recorded_at IS NOT NULL) AND (execution_error_code IS NOT NULL) AND (requires_review = true)) OR (((operation_status)::text = ''failed''::text) AND (outcome IS NULL) AND (financial_mutation IS FALSE) AND (outcome_recorded_at IS NOT NULL) AND (execution_error_code IS NOT NULL))))'),
                ('admin_audit_operations', 'admin_audit_operation_retry_check', 'CHECK (((((audit_status)::text = ''retry_required''::text) AND (next_retry_at IS NOT NULL)) OR (((audit_status)::text <> ''retry_required''::text) AND (next_retry_at IS NULL))))'),
                ('admin_audit_operations', 'admin_audit_operation_review_check', 'CHECK (((((outcome)::text IS DISTINCT FROM ''ambiguous''::text) AND ((outcome)::text IS DISTINCT FROM ''conflict''::text) AND ((payment_state)::text IS DISTINCT FROM ''review_required''::text)) OR (requires_review = true)))'),
                ('admin_audit_operations', 'admin_audit_operation_status_check', 'CHECK (((operation_status)::text = ANY ((ARRAY[''requested''::character varying, ''executing''::character varying, ''outcome_recorded''::character varying, ''outcome_unknown''::character varying, ''failed''::character varying])::text[])))'),
                ('admin_audit_operations', 'admin_audit_operation_timestamp_check', 'CHECK (((updated_at >= created_at) AND ((execution_started_at IS NULL) OR (execution_started_at >= created_at)) AND ((outcome_recorded_at IS NULL) OR (outcome_recorded_at >= created_at)) AND ((claimed_at IS NULL) OR (claimed_at >= created_at)) AND ((completed_at IS NULL) OR ((outcome_recorded_at IS NOT NULL) AND (completed_at >= outcome_recorded_at)))))'),
                ('admin_audit_operations', 'admin_audit_operation_type_check', 'CHECK (((operation_type)::text = ''payment_reconciliation''::text))'),
                ('admin_audit_operations', 'admin_audit_operations_actor_admin_id_fkey', 'FOREIGN KEY (actor_admin_id) REFERENCES admins(id) ON DELETE SET NULL'),
                ('admin_audit_operations', 'admin_audit_operations_pkey', 'PRIMARY KEY (operation_id)'),
                ('admin_auth_verifications', 'admin_auth_verifications_admin_id_fkey', 'FOREIGN KEY (admin_id) REFERENCES admins(id) ON DELETE CASCADE'),
                ('admin_auth_verifications', 'admin_auth_verifications_admin_id_key', 'UNIQUE (admin_id)'),
                ('admin_auth_verifications', 'admin_auth_verifications_attempts_check', 'CHECK (((attempts >= 0) AND (attempts <= 5)))'),
                ('admin_auth_verifications', 'admin_auth_verifications_pkey', 'PRIMARY KEY (id)'),
                ('admin_invitations', 'admin_invitations_invited_by_admin_id_fkey', 'FOREIGN KEY (invited_by_admin_id) REFERENCES admins(id) ON DELETE RESTRICT'),
                ('admin_invitations', 'admin_invitations_pkey', 'PRIMARY KEY (id)'),
                ('admin_invitations', 'admin_invitations_token_hash_key', 'UNIQUE (token_hash)'),
                ('admin_permission_assignments', 'admin_permission_assignments_admin_id_fkey', 'FOREIGN KEY (admin_id) REFERENCES admins(id) ON DELETE CASCADE'),
                ('admin_permission_assignments', 'admin_permission_assignments_admin_id_permission_id_key', 'UNIQUE (admin_id, permission_id)'),
                ('admin_permission_assignments', 'admin_permission_assignments_granted_by_admin_id_fkey', 'FOREIGN KEY (granted_by_admin_id) REFERENCES admins(id) ON DELETE SET NULL'),
                ('admin_permission_assignments', 'admin_permission_assignments_permission_id_fkey', 'FOREIGN KEY (permission_id) REFERENCES admin_permissions(id) ON DELETE CASCADE'),
                ('admin_permission_assignments', 'admin_permission_assignments_pkey', 'PRIMARY KEY (id)'),
                ('admin_permissions', 'admin_permissions_permission_key_key', 'UNIQUE (permission_key)'),
                ('admin_permissions', 'admin_permissions_pkey', 'PRIMARY KEY (id)'),
                ('admins', 'admins_created_by_admin_id_fkey', 'FOREIGN KEY (created_by_admin_id) REFERENCES admins(id) ON DELETE SET NULL'),
                ('admins', 'admins_pkey', 'PRIMARY KEY (id)'),
                ('admins', 'admins_role_check', 'CHECK (((role)::text = ANY (ARRAY[(''owner''::character varying)::text, (''admin''::character varying)::text])))'),
                ('admins', 'admins_status_check', 'CHECK (((status)::text = ANY (ARRAY[(''active''::character varying)::text, (''suspended''::character varying)::text])))'),
                ('auth_verifications', 'auth_verifications_attempts_check', 'CHECK (((attempts >= 0) AND (attempts <= 5)))'),
                ('auth_verifications', 'auth_verifications_method_check', 'CHECK (((method)::text = ANY (ARRAY[(''email''::character varying)::text, (''phone''::character varying)::text])))'),
                ('auth_verifications', 'auth_verifications_method_contact_key', 'UNIQUE (method, contact)'),
                ('auth_verifications', 'auth_verifications_pkey', 'PRIMARY KEY (id)'),
                ('cart_items', 'cart_items_pkey', 'PRIMARY KEY (id)'),
                ('cart_items', 'cart_items_plant_id_fkey', 'FOREIGN KEY (plant_id) REFERENCES plants(id) ON DELETE CASCADE'),
                ('cart_items', 'cart_items_user_id_fkey', 'FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE'),
                ('cart_items', 'cart_items_user_id_plant_id_key', 'UNIQUE (user_id, plant_id)'),
                ('categories', 'categories_name_key', 'UNIQUE (name)'),
                ('categories', 'categories_pkey', 'PRIMARY KEY (id)'),
                ('favorites', 'favorites_pkey', 'PRIMARY KEY (id)'),
                ('favorites', 'favorites_plant_id_fkey', 'FOREIGN KEY (plant_id) REFERENCES plants(id) ON DELETE CASCADE'),
                ('favorites', 'favorites_user_id_fkey', 'FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE'),
                ('favorites', 'favorites_user_id_plant_id_key', 'UNIQUE (user_id, plant_id)'),
                ('order_fulfillments', 'order_fulfillments_amount_check', 'CHECK (((amount_paise >= 1) AND (amount_paise <= ''9999999999''::bigint)))'),
                ('order_fulfillments', 'order_fulfillments_attempt_fkey', 'FOREIGN KEY (payment_attempt_id, order_id, amount_paise, currency) REFERENCES payment_attempts(id, order_id, amount_paise, currency) ON UPDATE RESTRICT ON DELETE RESTRICT'),
                ('order_fulfillments', 'order_fulfillments_attempt_key', 'UNIQUE (payment_attempt_id)'),
                ('order_fulfillments', 'order_fulfillments_currency_check', 'CHECK (((currency)::text = ''INR''::text))'),
                ('order_fulfillments', 'order_fulfillments_order_fkey', 'FOREIGN KEY (order_id) REFERENCES orders(id) ON UPDATE RESTRICT ON DELETE RESTRICT'),
                ('order_fulfillments', 'order_fulfillments_order_key', 'UNIQUE (order_id)'),
                ('order_fulfillments', 'order_fulfillments_pkey', 'PRIMARY KEY (id)'),
                ('order_fulfillments', 'order_fulfillments_transaction_fkey', 'FOREIGN KEY (payment_transaction_id, payment_attempt_id, amount_paise, currency) REFERENCES payment_transactions(id, payment_attempt_id, amount_paise, currency) ON UPDATE RESTRICT ON DELETE RESTRICT'),
                ('order_fulfillments', 'order_fulfillments_transaction_key', 'UNIQUE (payment_transaction_id)'),
                ('order_items', 'order_items_order_id_fkey', 'FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE'),
                ('order_items', 'order_items_pkey', 'PRIMARY KEY (id)'),
                ('order_items', 'order_items_plant_id_fkey', 'FOREIGN KEY (plant_id) REFERENCES plants(id) ON DELETE RESTRICT'),
                ('order_items', 'order_items_quantity_positive', 'CHECK ((quantity > 0))'),
                ('orders', 'orders_active_checkout_identity', 'CHECK ((((reservation_status)::text <> ''active''::text) OR ((idempotency_key IS NOT NULL) AND (checkout_fingerprint IS NOT NULL) AND (NOT ((status)::text IS DISTINCT FROM ''pending''::text)) AND (NOT ((payment_status)::text IS DISTINCT FROM ''pending''::text)) AND (inventory_deducted = false))))'),
                ('orders', 'orders_checkout_fingerprint_format', 'CHECK (((checkout_fingerprint IS NULL) OR ((checkout_fingerprint)::text ~ ''^[0-9a-f]{64}$''::text)))'),
                ('orders', 'orders_checkout_identity_consistent', 'CHECK ((((idempotency_key IS NULL) AND (checkout_fingerprint IS NULL)) OR ((idempotency_key IS NOT NULL) AND (checkout_fingerprint IS NOT NULL))))'),
                ('orders', 'orders_idempotency_key_format', 'CHECK (((idempotency_key IS NULL) OR ((idempotency_key)::text ~ ''^[A-Za-z0-9_-]{16,100}$''::text)))'),
                ('orders', 'orders_pkey', 'PRIMARY KEY (id)'),
                ('orders', 'orders_reservation_state_consistent', 'CHECK (((((reservation_status)::text = ''none''::text) AND (reserved_at IS NULL) AND (reservation_expires_at IS NULL) AND (reservation_released_at IS NULL)) OR (((reservation_status)::text = ''active''::text) AND (reserved_at IS NOT NULL) AND (reservation_expires_at IS NOT NULL) AND (reservation_expires_at > reserved_at) AND (reservation_released_at IS NULL) AND (inventory_deducted = false)) OR (((reservation_status)::text = ''consumed''::text) AND (reserved_at IS NOT NULL) AND (reservation_expires_at IS NOT NULL) AND (reservation_expires_at > reserved_at) AND (reservation_released_at IS NULL) AND (inventory_deducted = true) AND (NOT ((payment_status)::text IS DISTINCT FROM ''paid''::text))) OR (((reservation_status)::text = ''released''::text) AND (reserved_at IS NOT NULL) AND (reservation_expires_at IS NOT NULL) AND (reservation_expires_at > reserved_at) AND (reservation_released_at IS NOT NULL) AND (reservation_released_at >= reserved_at) AND (inventory_deducted = false))))'),
                ('orders', 'orders_reservation_status_valid', 'CHECK (((reservation_status)::text = ANY ((ARRAY[''none''::character varying, ''active''::character varying, ''consumed''::character varying, ''released''::character varying])::text[])))'),
                ('orders', 'orders_user_id_fkey', 'FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE RESTRICT'),
                ('payment_attempts', 'payment_attempts_amount_check', 'CHECK (((amount_paise >= 1) AND (amount_paise <= ''9999999999''::bigint)))'),
                ('payment_attempts', 'payment_attempts_audit_identity_unique', 'UNIQUE (id, order_id)'),
                ('payment_attempts', 'payment_attempts_closed_check', 'CHECK ((((state)::text = ''closed''::text) = (closed_at IS NOT NULL)))'),
                ('payment_attempts', 'payment_attempts_currency_check', 'CHECK (((currency)::text = ''INR''::text))'),
                ('payment_attempts', 'payment_attempts_fulfillment_ref_key', 'UNIQUE (id, order_id, amount_paise, currency)'),
                ('payment_attempts', 'payment_attempts_link_check', 'CHECK (((razorpay_order_id IS NULL) = (provider_linked_at IS NULL)))'),
                ('payment_attempts', 'payment_attempts_order_id_fkey', 'FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE RESTRICT'),
                ('payment_attempts', 'payment_attempts_pkey', 'PRIMARY KEY (id)'),
                ('payment_attempts', 'payment_attempts_provider_id_check', 'CHECK (((razorpay_order_id IS NULL) OR ((razorpay_order_id)::text ~ ''^order_[A-Za-z0-9]+$''::text)))'),
                ('payment_attempts', 'payment_attempts_razorpay_order_id_key', 'UNIQUE (razorpay_order_id)'),
                ('payment_attempts', 'payment_attempts_receipt_check', 'CHECK (((receipt)::text ~ ''^[A-Za-z0-9_-]{1,40}$''::text))'),
                ('payment_attempts', 'payment_attempts_receipt_key', 'UNIQUE (receipt)'),
                ('payment_attempts', 'payment_attempts_state_check', 'CHECK (((state)::text = ANY ((ARRAY[''creating''::character varying, ''creation_unknown''::character varying, ''awaiting_payment''::character varying, ''captured''::character varying, ''completed''::character varying, ''review_required''::character varying, ''closed''::character varying])::text[])))'),
                ('payment_attempts', 'payment_attempts_state_link_check', 'CHECK (((((state)::text = ANY ((ARRAY[''creating''::character varying, ''creation_unknown''::character varying])::text[])) AND (razorpay_order_id IS NULL)) OR (((state)::text = ANY ((ARRAY[''awaiting_payment''::character varying, ''captured''::character varying, ''completed''::character varying])::text[])) AND (razorpay_order_id IS NOT NULL)) OR ((state)::text = ANY ((ARRAY[''review_required''::character varying, ''closed''::character varying])::text[]))))'),
                ('payment_attempts', 'payment_attempts_timestamp_check', 'CHECK (((updated_at >= created_at) AND ((provider_linked_at IS NULL) OR (provider_linked_at >= created_at)) AND ((closed_at IS NULL) OR (closed_at >= created_at))))'),
                ('payment_recovery_jobs', 'payment_recovery_attempts_check', 'CHECK (((processing_attempts >= 0) AND (consecutive_failures >= 0) AND (consecutive_failures <= processing_attempts)))'),
                ('payment_recovery_jobs', 'payment_recovery_claim_check', 'CHECK (((((recovery_status)::text = ''processing''::text) AND (claim_token IS NOT NULL) AND (claimed_at IS NOT NULL) AND (lease_expires_at IS NOT NULL) AND (lease_expires_at > claimed_at) AND (processing_attempts > 0)) OR (((recovery_status)::text <> ''processing''::text) AND (claim_token IS NULL) AND (claimed_at IS NULL) AND (lease_expires_at IS NULL))))'),
                ('payment_recovery_jobs', 'payment_recovery_completion_check', 'CHECK (((((recovery_status)::text = ANY ((ARRAY[''completed''::character varying, ''closed''::character varying])::text[])) AND (completed_at IS NOT NULL)) OR (((recovery_status)::text <> ALL ((ARRAY[''completed''::character varying, ''closed''::character varying])::text[])) AND (completed_at IS NULL))))'),
                ('payment_recovery_jobs', 'payment_recovery_error_code_check', 'CHECK (((last_error_code IS NULL) OR ((last_error_code)::text ~ ''^[A-Z][A-Z0-9_]{0,99}$''::text)))'),
                ('payment_recovery_jobs', 'payment_recovery_jobs_payment_attempt_id_fkey', 'FOREIGN KEY (payment_attempt_id) REFERENCES payment_attempts(id) ON UPDATE RESTRICT ON DELETE RESTRICT'),
                ('payment_recovery_jobs', 'payment_recovery_jobs_pkey', 'PRIMARY KEY (payment_attempt_id)'),
                ('payment_recovery_jobs', 'payment_recovery_retry_check', 'CHECK (((((recovery_status)::text = ANY ((ARRAY[''pending''::character varying, ''retry_required''::character varying])::text[])) AND (next_retry_at IS NOT NULL)) OR (((recovery_status)::text <> ALL ((ARRAY[''pending''::character varying, ''retry_required''::character varying])::text[])) AND (next_retry_at IS NULL))))'),
                ('payment_recovery_jobs', 'payment_recovery_review_reason_check', 'CHECK ((((recovery_status)::text <> ''review_required''::text) OR (last_error_code IS NOT NULL)))'),
                ('payment_recovery_jobs', 'payment_recovery_status_check', 'CHECK (((recovery_status)::text = ANY ((ARRAY[''pending''::character varying, ''processing''::character varying, ''retry_required''::character varying, ''completed''::character varying, ''review_required''::character varying, ''closed''::character varying])::text[])))'),
                ('payment_recovery_jobs', 'payment_recovery_timestamp_check', 'CHECK (((updated_at >= created_at) AND ((claimed_at IS NULL) OR (claimed_at >= created_at)) AND ((last_checked_at IS NULL) OR (last_checked_at >= created_at)) AND ((completed_at IS NULL) OR (completed_at >= created_at)) AND ((next_retry_at IS NULL) OR (next_retry_at >= created_at))))'),
                ('payment_transactions', 'payment_transactions_amount_check', 'CHECK (((amount_paise >= 1) AND (amount_paise <= ''9999999999''::bigint)))'),
                ('payment_transactions', 'payment_transactions_completed_check', 'CHECK ((((processing_status)::text <> ''completed''::text) OR (((provider_status)::text = ANY ((ARRAY[''captured''::character varying, ''refunded''::character varying])::text[])) AND ((currency)::text = ''INR''::text))))'),
                ('payment_transactions', 'payment_transactions_currency_check', 'CHECK (((currency)::text ~ ''^[A-Z]{3}$''::text))'),
                ('payment_transactions', 'payment_transactions_fulfillment_ref_key', 'UNIQUE (id, payment_attempt_id, amount_paise, currency)'),
                ('payment_transactions', 'payment_transactions_payment_attempt_id_fkey', 'FOREIGN KEY (payment_attempt_id) REFERENCES payment_attempts(id) ON DELETE RESTRICT'),
                ('payment_transactions', 'payment_transactions_pkey', 'PRIMARY KEY (id)'),
                ('payment_transactions', 'payment_transactions_processed_check', 'CHECK (((((processing_status)::text = ANY ((ARRAY[''completed''::character varying, ''refunded''::character varying])::text[])) AND (processed_at IS NOT NULL)) OR (((processing_status)::text <> ALL ((ARRAY[''completed''::character varying, ''refunded''::character varying])::text[])) AND (processed_at IS NULL))))'),
                ('payment_transactions', 'payment_transactions_processing_check', 'CHECK (((processing_status)::text = ANY ((ARRAY[''observed''::character varying, ''completed''::character varying, ''review_required''::character varying, ''refund_pending''::character varying, ''refunded''::character varying])::text[])))'),
                ('payment_transactions', 'payment_transactions_provider_id_check', 'CHECK (((razorpay_payment_id)::text ~ ''^pay_[A-Za-z0-9]+$''::text))'),
                ('payment_transactions', 'payment_transactions_provider_status_check', 'CHECK (((provider_status)::text = ANY ((ARRAY[''created''::character varying, ''authorized''::character varying, ''captured''::character varying, ''refunded''::character varying, ''failed''::character varying])::text[])))'),
                ('payment_transactions', 'payment_transactions_razorpay_payment_id_key', 'UNIQUE (razorpay_payment_id)'),
                ('payment_transactions', 'payment_transactions_refund_amount_check', 'CHECK (((amount_refunded_paise >= 0) AND (amount_refunded_paise <= amount_paise)))'),
                ('payment_transactions', 'payment_transactions_refunded_check', 'CHECK ((((processing_status)::text <> ''refunded''::text) OR (amount_refunded_paise = amount_paise)))'),
                ('payment_transactions', 'payment_transactions_timestamp_check', 'CHECK (((updated_at >= created_at) AND ((processed_at IS NULL) OR (processed_at >= created_at))))'),
                ('payment_webhook_deliveries', 'chk_webhook_delivery_event_id', 'CHECK (((provider_event_id)::text ~ ''^[A-Za-z0-9_-]{1,255}$''::text))'),
                ('payment_webhook_deliveries', 'chk_webhook_delivery_payload_hash', 'CHECK (((payload_sha256)::text ~ ''^[0-9a-f]{64}$''::text))'),
                ('payment_webhook_deliveries', 'fk_webhook_delivery_payload_mapping', 'FOREIGN KEY (payload_sha256, canonical_event_id) REFERENCES payment_webhook_payloads(payload_sha256, canonical_event_id) ON UPDATE RESTRICT ON DELETE RESTRICT'),
                ('payment_webhook_deliveries', 'payment_webhook_deliveries_pkey', 'PRIMARY KEY (provider_event_id)'),
                ('payment_webhook_events', 'payment_webhook_events_pkey', 'PRIMARY KEY (id)'),
                ('payment_webhook_events', 'payment_webhook_events_provider_event_id_key', 'UNIQUE (provider_event_id)'),
                ('payment_webhook_events', 'payment_webhooks_attempts_check', 'CHECK ((processing_attempts >= 0))'),
                ('payment_webhook_events', 'payment_webhooks_claim_check', 'CHECK (((((processing_status)::text = ''processing''::text) AND (recovery_ready = true) AND (claimed_at IS NOT NULL) AND (claim_token IS NOT NULL) AND (lease_expires_at IS NOT NULL) AND (lease_expires_at > claimed_at) AND (processing_attempts > 0)) OR (((processing_status)::text <> ''processing''::text) AND (claimed_at IS NULL) AND (claim_token IS NULL) AND (lease_expires_at IS NULL))))'),
                ('payment_webhook_events', 'payment_webhooks_event_id_check', 'CHECK ((length(btrim((provider_event_id)::text)) > 0))'),
                ('payment_webhook_events', 'payment_webhooks_event_type_check', 'CHECK (((event_type)::text ~ ''^[A-Za-z0-9_.-]{1,100}$''::text))'),
                ('payment_webhook_events', 'payment_webhooks_order_id_check', 'CHECK (((provider_order_id IS NULL) OR ((provider_order_id)::text ~ ''^order_[A-Za-z0-9]+$''::text)))'),
                ('payment_webhook_events', 'payment_webhooks_payload_hash_check', 'CHECK (((payload_sha256)::text ~ ''^[a-f0-9]{64}$''::text))'),
                ('payment_webhook_events', 'payment_webhooks_payment_id_check', 'CHECK (((provider_payment_id IS NULL) OR ((provider_payment_id)::text ~ ''^pay_[A-Za-z0-9]+$''::text)))'),
                ('payment_webhook_events', 'payment_webhooks_processed_check', 'CHECK (((((processing_status)::text = ANY ((ARRAY[''processed''::character varying, ''ignored''::character varying])::text[])) AND (processed_at IS NOT NULL)) OR (((processing_status)::text <> ALL ((ARRAY[''processed''::character varying, ''ignored''::character varying])::text[])) AND (processed_at IS NULL))))'),
                ('payment_webhook_events', 'payment_webhooks_recovery_check', 'CHECK (((NOT recovery_ready) OR ((provider_payment_id IS NOT NULL) AND (provider_order_id IS NOT NULL) AND ((((event_type)::text = ANY ((ARRAY[''payment.captured''::character varying, ''payment.authorized''::character varying, ''payment.failed''::character varying, ''order.paid''::character varying])::text[])) AND (provider_refund_id IS NULL)) OR (((event_type)::text = ANY ((ARRAY[''refund.created''::character varying, ''refund.processed''::character varying, ''refund.failed''::character varying])::text[])) AND (provider_refund_id IS NOT NULL))))))'),
                ('payment_webhook_events', 'payment_webhooks_refund_id_check', 'CHECK (((provider_refund_id IS NULL) OR ((provider_refund_id)::text ~ ''^rfnd_[A-Za-z0-9]+$''::text)))'),
                ('payment_webhook_events', 'payment_webhooks_retry_check', 'CHECK (((((processing_status)::text = ''retry_required''::text) AND (recovery_ready = true) AND (next_retry_at IS NOT NULL)) OR (((processing_status)::text <> ''retry_required''::text) AND (next_retry_at IS NULL))))'),
                ('payment_webhook_events', 'payment_webhooks_status_check', 'CHECK (((processing_status)::text = ANY ((ARRAY[''received''::character varying, ''processing''::character varying, ''processed''::character varying, ''retry_required''::character varying, ''ignored''::character varying, ''review_required''::character varying])::text[])))'),
                ('payment_webhook_events', 'payment_webhooks_timestamp_check', 'CHECK (((updated_at >= received_at) AND ((processed_at IS NULL) OR (processed_at >= received_at))))'),
                ('payment_webhook_events', 'uq_webhook_event_payload_identity', 'UNIQUE (id, payload_sha256)'),
                ('payment_webhook_payloads', 'chk_webhook_payload_hash', 'CHECK (((payload_sha256)::text ~ ''^[0-9a-f]{64}$''::text))'),
                ('payment_webhook_payloads', 'fk_webhook_payload_canonical_event', 'FOREIGN KEY (canonical_event_id, payload_sha256) REFERENCES payment_webhook_events(id, payload_sha256) ON UPDATE RESTRICT ON DELETE RESTRICT'),
                ('payment_webhook_payloads', 'payment_webhook_payloads_pkey', 'PRIMARY KEY (payload_sha256)'),
                ('payment_webhook_payloads', 'uq_webhook_payload_canonical_event', 'UNIQUE (canonical_event_id)'),
                ('payment_webhook_payloads', 'uq_webhook_payload_mapping', 'UNIQUE (payload_sha256, canonical_event_id)'),
                ('plants', 'plants_category_id_fkey', 'FOREIGN KEY (category_id) REFERENCES categories(id)'),
                ('plants', 'plants_pkey', 'PRIMARY KEY (id)'),
                ('plants', 'plants_reserved_stock_nonnegative', 'CHECK ((reserved_stock >= 0))'),
                ('plants', 'plants_reserved_stock_within_stock', 'CHECK ((reserved_stock <= stock))'),
                ('plants', 'plants_stock_nonnegative', 'CHECK ((stock >= 0))'),
                ('users', 'users_email_key', 'UNIQUE (email)'),
                ('users', 'users_pkey', 'PRIMARY KEY (id)')
    ),
    actual AS (
        SELECT
            r.relname::text AS table_name,
            c.conname::text AS object_name,
            pg_get_constraintdef(c.oid) AS definition,
            c.convalidated AS validated
        FROM pg_constraint c
        JOIN pg_class r ON r.oid = c.conrelid
        JOIN pg_namespace n ON n.oid = r.relnamespace
        WHERE n.nspname = 'public'
          AND c.contype <> 'n'
    )
    SELECT
        COALESCE(e.table_name, a.table_name) AS table_name,
        COALESCE(e.object_name, a.object_name) AS object_name,
        CASE
            WHEN e.object_name IS NULL THEN 'unexpected'
            WHEN a.object_name IS NULL THEN 'missing'
            ELSE 'definition or state differs'
        END AS problem
    INTO mismatch
    FROM expected e
    FULL OUTER JOIN actual a
      ON a.table_name = e.table_name
     AND a.object_name = e.object_name
    WHERE e.object_name IS NULL
       OR a.object_name IS NULL
       OR a.definition IS DISTINCT FROM e.definition
       OR NOT a.validated
    ORDER BY 1, 2
    LIMIT 1;

    IF FOUND THEN
        RAISE EXCEPTION 'Constraint mismatch: %.% (%)',
            mismatch.table_name, mismatch.object_name, mismatch.problem;
    END IF;

    RAISE NOTICE 'PASS: All 153 constraint entries match rehearsal (names and definitions)';
END;
$inventory$;

-- ==================================================
-- 6. VERIFY ALL 91 PUBLIC INDEXES
-- ==================================================

DO $inventory$
DECLARE
    mismatch RECORD;
    actual_count INTEGER;
BEGIN
    SELECT COUNT(*) INTO actual_count
    FROM (
        SELECT
            tablename::text AS table_name,
            indexname::text AS object_name,
            indexdef AS definition
        FROM pg_indexes
        WHERE schemaname = 'public'
    ) AS catalog_inventory;

    IF actual_count <> 91 THEN
        RAISE EXCEPTION 'Expected 91 index entries, found %', actual_count;
    END IF;

    WITH expected(table_name, object_name, definition) AS (
        VALUES
                ('admin_audit_logs', 'admin_audit_logs_actor_idx', 'CREATE INDEX admin_audit_logs_actor_idx ON public.admin_audit_logs USING btree (actor_admin_id)'),
                ('admin_audit_logs', 'admin_audit_logs_created_at_idx', 'CREATE INDEX admin_audit_logs_created_at_idx ON public.admin_audit_logs USING btree (created_at DESC)'),
                ('admin_audit_logs', 'admin_audit_logs_operation_phase_idx', 'CREATE UNIQUE INDEX admin_audit_logs_operation_phase_idx ON public.admin_audit_logs USING btree (operation_id, operation_phase) WHERE (operation_id IS NOT NULL)'),
                ('admin_audit_logs', 'admin_audit_logs_pkey', 'CREATE UNIQUE INDEX admin_audit_logs_pkey ON public.admin_audit_logs USING btree (id)'),
                ('admin_audit_operations', 'admin_audit_operations_actor_idx', 'CREATE INDEX admin_audit_operations_actor_idx ON public.admin_audit_operations USING btree (original_actor_admin_id, created_at DESC)'),
                ('admin_audit_operations', 'admin_audit_operations_attempt_idx', 'CREATE INDEX admin_audit_operations_attempt_idx ON public.admin_audit_operations USING btree (payment_attempt_id, created_at DESC)'),
                ('admin_audit_operations', 'admin_audit_operations_claim_token_idx', 'CREATE UNIQUE INDEX admin_audit_operations_claim_token_idx ON public.admin_audit_operations USING btree (claim_token) WHERE (claim_token IS NOT NULL)'),
                ('admin_audit_operations', 'admin_audit_operations_execution_expiry_idx', 'CREATE INDEX admin_audit_operations_execution_expiry_idx ON public.admin_audit_operations USING btree (execution_lease_expires_at, operation_id) WHERE ((operation_status)::text = ''executing''::text)'),
                ('admin_audit_operations', 'admin_audit_operations_execution_token_idx', 'CREATE UNIQUE INDEX admin_audit_operations_execution_token_idx ON public.admin_audit_operations USING btree (execution_token) WHERE (execution_token IS NOT NULL)'),
                ('admin_audit_operations', 'admin_audit_operations_expired_claim_idx', 'CREATE INDEX admin_audit_operations_expired_claim_idx ON public.admin_audit_operations USING btree (lease_expires_at, operation_id) WHERE ((audit_status)::text = ''processing''::text)'),
                ('admin_audit_operations', 'admin_audit_operations_pending_idx', 'CREATE INDEX admin_audit_operations_pending_idx ON public.admin_audit_operations USING btree (outcome_recorded_at, operation_id) WHERE (((audit_status)::text = ''pending''::text) AND ((operation_status)::text = ANY ((ARRAY[''outcome_recorded''::character varying, ''outcome_unknown''::character varying, ''failed''::character varying])::text[])))'),
                ('admin_audit_operations', 'admin_audit_operations_pkey', 'CREATE UNIQUE INDEX admin_audit_operations_pkey ON public.admin_audit_operations USING btree (operation_id)'),
                ('admin_audit_operations', 'admin_audit_operations_requested_idx', 'CREATE INDEX admin_audit_operations_requested_idx ON public.admin_audit_operations USING btree (created_at, operation_id) WHERE ((operation_status)::text = ''requested''::text)'),
                ('admin_audit_operations', 'admin_audit_operations_retry_idx', 'CREATE INDEX admin_audit_operations_retry_idx ON public.admin_audit_operations USING btree (next_retry_at, operation_id) WHERE ((audit_status)::text = ''retry_required''::text)'),
                ('admin_audit_operations', 'admin_audit_operations_review_idx', 'CREATE INDEX admin_audit_operations_review_idx ON public.admin_audit_operations USING btree (updated_at, operation_id) WHERE (((audit_status)::text = ''review_required''::text) OR (requires_review = true))'),
                ('admin_auth_verifications', 'admin_auth_verifications_admin_id_key', 'CREATE UNIQUE INDEX admin_auth_verifications_admin_id_key ON public.admin_auth_verifications USING btree (admin_id)'),
                ('admin_auth_verifications', 'admin_auth_verifications_pkey', 'CREATE UNIQUE INDEX admin_auth_verifications_pkey ON public.admin_auth_verifications USING btree (id)'),
                ('admin_invitations', 'admin_invitations_email_idx', 'CREATE INDEX admin_invitations_email_idx ON public.admin_invitations USING btree (lower((email)::text))'),
                ('admin_invitations', 'admin_invitations_pkey', 'CREATE UNIQUE INDEX admin_invitations_pkey ON public.admin_invitations USING btree (id)'),
                ('admin_invitations', 'admin_invitations_token_hash_key', 'CREATE UNIQUE INDEX admin_invitations_token_hash_key ON public.admin_invitations USING btree (token_hash)'),
                ('admin_permission_assignments', 'admin_permission_assignments_admin_id_permission_id_key', 'CREATE UNIQUE INDEX admin_permission_assignments_admin_id_permission_id_key ON public.admin_permission_assignments USING btree (admin_id, permission_id)'),
                ('admin_permission_assignments', 'admin_permission_assignments_pkey', 'CREATE UNIQUE INDEX admin_permission_assignments_pkey ON public.admin_permission_assignments USING btree (id)'),
                ('admin_permissions', 'admin_permissions_permission_key_key', 'CREATE UNIQUE INDEX admin_permissions_permission_key_key ON public.admin_permissions USING btree (permission_key)'),
                ('admin_permissions', 'admin_permissions_pkey', 'CREATE UNIQUE INDEX admin_permissions_pkey ON public.admin_permissions USING btree (id)'),
                ('admins', 'admins_email_unique_idx', 'CREATE UNIQUE INDEX admins_email_unique_idx ON public.admins USING btree (lower((email)::text))'),
                ('admins', 'admins_pkey', 'CREATE UNIQUE INDEX admins_pkey ON public.admins USING btree (id)'),
                ('admins', 'admins_single_owner_idx', 'CREATE UNIQUE INDEX admins_single_owner_idx ON public.admins USING btree (role) WHERE ((role)::text = ''owner''::text)'),
                ('auth_verifications', 'auth_verifications_expiry_idx', 'CREATE INDEX auth_verifications_expiry_idx ON public.auth_verifications USING btree (otp_expires_at)'),
                ('auth_verifications', 'auth_verifications_method_contact_key', 'CREATE UNIQUE INDEX auth_verifications_method_contact_key ON public.auth_verifications USING btree (method, contact)'),
                ('auth_verifications', 'auth_verifications_pkey', 'CREATE UNIQUE INDEX auth_verifications_pkey ON public.auth_verifications USING btree (id)'),
                ('auth_verifications', 'auth_verifications_profile_token_unique_idx', 'CREATE UNIQUE INDEX auth_verifications_profile_token_unique_idx ON public.auth_verifications USING btree (profile_token_hash) WHERE (profile_token_hash IS NOT NULL)'),
                ('cart_items', 'cart_items_pkey', 'CREATE UNIQUE INDEX cart_items_pkey ON public.cart_items USING btree (id)'),
                ('cart_items', 'cart_items_user_id_plant_id_key', 'CREATE UNIQUE INDEX cart_items_user_id_plant_id_key ON public.cart_items USING btree (user_id, plant_id)'),
                ('categories', 'categories_name_key', 'CREATE UNIQUE INDEX categories_name_key ON public.categories USING btree (name)'),
                ('categories', 'categories_pkey', 'CREATE UNIQUE INDEX categories_pkey ON public.categories USING btree (id)'),
                ('favorites', 'favorites_pkey', 'CREATE UNIQUE INDEX favorites_pkey ON public.favorites USING btree (id)'),
                ('favorites', 'favorites_user_id_plant_id_key', 'CREATE UNIQUE INDEX favorites_user_id_plant_id_key ON public.favorites USING btree (user_id, plant_id)'),
                ('order_fulfillments', 'order_fulfillments_attempt_key', 'CREATE UNIQUE INDEX order_fulfillments_attempt_key ON public.order_fulfillments USING btree (payment_attempt_id)'),
                ('order_fulfillments', 'order_fulfillments_fulfilled_at_idx', 'CREATE INDEX order_fulfillments_fulfilled_at_idx ON public.order_fulfillments USING btree (fulfilled_at, id)'),
                ('order_fulfillments', 'order_fulfillments_order_key', 'CREATE UNIQUE INDEX order_fulfillments_order_key ON public.order_fulfillments USING btree (order_id)'),
                ('order_fulfillments', 'order_fulfillments_pkey', 'CREATE UNIQUE INDEX order_fulfillments_pkey ON public.order_fulfillments USING btree (id)'),
                ('order_fulfillments', 'order_fulfillments_transaction_key', 'CREATE UNIQUE INDEX order_fulfillments_transaction_key ON public.order_fulfillments USING btree (payment_transaction_id)'),
                ('order_items', 'order_items_order_id_idx', 'CREATE INDEX order_items_order_id_idx ON public.order_items USING btree (order_id)'),
                ('order_items', 'order_items_pkey', 'CREATE UNIQUE INDEX order_items_pkey ON public.order_items USING btree (id)'),
                ('order_items', 'order_items_plant_id_idx', 'CREATE INDEX order_items_plant_id_idx ON public.order_items USING btree (plant_id)'),
                ('orders', 'orders_active_reservation_expiry_idx', 'CREATE INDEX orders_active_reservation_expiry_idx ON public.orders USING btree (reservation_expires_at, id) WHERE ((reservation_status)::text = ''active''::text)'),
                ('orders', 'orders_customer_idempotency_unique', 'CREATE UNIQUE INDEX orders_customer_idempotency_unique ON public.orders USING btree (user_id, idempotency_key) WHERE (idempotency_key IS NOT NULL)'),
                ('orders', 'orders_pkey', 'CREATE UNIQUE INDEX orders_pkey ON public.orders USING btree (id)'),
                ('orders', 'orders_razorpay_order_id_unique', 'CREATE UNIQUE INDEX orders_razorpay_order_id_unique ON public.orders USING btree (razorpay_order_id)'),
                ('orders', 'orders_razorpay_payment_id_unique', 'CREATE UNIQUE INDEX orders_razorpay_payment_id_unique ON public.orders USING btree (razorpay_payment_id)'),
                ('payment_attempts', 'payment_attempts_audit_identity_unique', 'CREATE UNIQUE INDEX payment_attempts_audit_identity_unique ON public.payment_attempts USING btree (id, order_id)'),
                ('payment_attempts', 'payment_attempts_capture_recovery_idx', 'CREATE INDEX payment_attempts_capture_recovery_idx ON public.payment_attempts USING btree (updated_at, id) WHERE (((state)::text = ANY ((ARRAY[''awaiting_payment''::character varying, ''captured''::character varying])::text[])) AND (razorpay_order_id IS NOT NULL))'),
                ('payment_attempts', 'payment_attempts_fulfillment_ref_key', 'CREATE UNIQUE INDEX payment_attempts_fulfillment_ref_key ON public.payment_attempts USING btree (id, order_id, amount_paise, currency)'),
                ('payment_attempts', 'payment_attempts_one_open_idx', 'CREATE UNIQUE INDEX payment_attempts_one_open_idx ON public.payment_attempts USING btree (order_id) WHERE ((state)::text <> ''closed''::text)'),
                ('payment_attempts', 'payment_attempts_order_idx', 'CREATE INDEX payment_attempts_order_idx ON public.payment_attempts USING btree (order_id)'),
                ('payment_attempts', 'payment_attempts_pkey', 'CREATE UNIQUE INDEX payment_attempts_pkey ON public.payment_attempts USING btree (id)'),
                ('payment_attempts', 'payment_attempts_razorpay_order_id_key', 'CREATE UNIQUE INDEX payment_attempts_razorpay_order_id_key ON public.payment_attempts USING btree (razorpay_order_id)'),
                ('payment_attempts', 'payment_attempts_receipt_key', 'CREATE UNIQUE INDEX payment_attempts_receipt_key ON public.payment_attempts USING btree (receipt)'),
                ('payment_attempts', 'payment_attempts_recovery_idx', 'CREATE INDEX payment_attempts_recovery_idx ON public.payment_attempts USING btree (state, updated_at) WHERE ((state)::text = ANY ((ARRAY[''creating''::character varying, ''creation_unknown''::character varying, ''captured''::character varying, ''review_required''::character varying])::text[]))'),
                ('payment_recovery_jobs', 'payment_recovery_claim_token_idx', 'CREATE UNIQUE INDEX payment_recovery_claim_token_idx ON public.payment_recovery_jobs USING btree (claim_token) WHERE (claim_token IS NOT NULL)'),
                ('payment_recovery_jobs', 'payment_recovery_expired_lease_idx', 'CREATE INDEX payment_recovery_expired_lease_idx ON public.payment_recovery_jobs USING btree (lease_expires_at, payment_attempt_id) WHERE ((recovery_status)::text = ''processing''::text)'),
                ('payment_recovery_jobs', 'payment_recovery_jobs_pkey', 'CREATE UNIQUE INDEX payment_recovery_jobs_pkey ON public.payment_recovery_jobs USING btree (payment_attempt_id)'),
                ('payment_recovery_jobs', 'payment_recovery_ready_idx', 'CREATE INDEX payment_recovery_ready_idx ON public.payment_recovery_jobs USING btree (next_retry_at, payment_attempt_id) WHERE ((recovery_status)::text = ANY ((ARRAY[''pending''::character varying, ''retry_required''::character varying])::text[]))'),
                ('payment_recovery_jobs', 'payment_recovery_review_idx', 'CREATE INDEX payment_recovery_review_idx ON public.payment_recovery_jobs USING btree (updated_at, payment_attempt_id) WHERE ((recovery_status)::text = ''review_required''::text)'),
                ('payment_transactions', 'payment_transactions_attempt_idx', 'CREATE INDEX payment_transactions_attempt_idx ON public.payment_transactions USING btree (payment_attempt_id)'),
                ('payment_transactions', 'payment_transactions_fulfillment_ref_key', 'CREATE UNIQUE INDEX payment_transactions_fulfillment_ref_key ON public.payment_transactions USING btree (id, payment_attempt_id, amount_paise, currency)'),
                ('payment_transactions', 'payment_transactions_one_completed_idx', 'CREATE UNIQUE INDEX payment_transactions_one_completed_idx ON public.payment_transactions USING btree (payment_attempt_id) WHERE ((processing_status)::text = ''completed''::text)'),
                ('payment_transactions', 'payment_transactions_pkey', 'CREATE UNIQUE INDEX payment_transactions_pkey ON public.payment_transactions USING btree (id)'),
                ('payment_transactions', 'payment_transactions_razorpay_payment_id_key', 'CREATE UNIQUE INDEX payment_transactions_razorpay_payment_id_key ON public.payment_transactions USING btree (razorpay_payment_id)'),
                ('payment_transactions', 'payment_transactions_review_idx', 'CREATE INDEX payment_transactions_review_idx ON public.payment_transactions USING btree (processing_status, updated_at) WHERE ((processing_status)::text = ANY ((ARRAY[''review_required''::character varying, ''refund_pending''::character varying])::text[]))'),
                ('payment_webhook_deliveries', 'idx_webhook_deliveries_canonical_event', 'CREATE INDEX idx_webhook_deliveries_canonical_event ON public.payment_webhook_deliveries USING btree (canonical_event_id, received_at)'),
                ('payment_webhook_deliveries', 'idx_webhook_deliveries_payload_hash', 'CREATE INDEX idx_webhook_deliveries_payload_hash ON public.payment_webhook_deliveries USING btree (payload_sha256)'),
                ('payment_webhook_deliveries', 'idx_webhook_deliveries_received_at', 'CREATE INDEX idx_webhook_deliveries_received_at ON public.payment_webhook_deliveries USING btree (received_at)'),
                ('payment_webhook_deliveries', 'payment_webhook_deliveries_pkey', 'CREATE UNIQUE INDEX payment_webhook_deliveries_pkey ON public.payment_webhook_deliveries USING btree (provider_event_id)'),
                ('payment_webhook_events', 'payment_webhook_events_pkey', 'CREATE UNIQUE INDEX payment_webhook_events_pkey ON public.payment_webhook_events USING btree (id)'),
                ('payment_webhook_events', 'payment_webhook_events_provider_event_id_key', 'CREATE UNIQUE INDEX payment_webhook_events_provider_event_id_key ON public.payment_webhook_events USING btree (provider_event_id)'),
                ('payment_webhook_events', 'payment_webhooks_expired_lease_idx', 'CREATE INDEX payment_webhooks_expired_lease_idx ON public.payment_webhook_events USING btree (lease_expires_at, id) WHERE ((processing_status)::text = ''processing''::text)'),
                ('payment_webhook_events', 'payment_webhooks_manual_review_idx', 'CREATE INDEX payment_webhooks_manual_review_idx ON public.payment_webhook_events USING btree (updated_at, id) WHERE ((processing_status)::text = ''review_required''::text)'),
                ('payment_webhook_events', 'payment_webhooks_payload_lookup_idx', 'CREATE INDEX payment_webhooks_payload_lookup_idx ON public.payment_webhook_events USING btree (payload_sha256)'),
                ('payment_webhook_events', 'payment_webhooks_processing_idx', 'CREATE INDEX payment_webhooks_processing_idx ON public.payment_webhook_events USING btree (processing_status, updated_at) WHERE ((processing_status)::text = ANY ((ARRAY[''received''::character varying, ''processing''::character varying, ''retry_required''::character varying])::text[]))'),
                ('payment_webhook_events', 'payment_webhooks_ready_queue_idx', 'CREATE INDEX payment_webhooks_ready_queue_idx ON public.payment_webhook_events USING btree (received_at, id) WHERE ((recovery_ready = true) AND ((processing_status)::text = ''received''::text))'),
                ('payment_webhook_events', 'payment_webhooks_retry_queue_idx', 'CREATE INDEX payment_webhooks_retry_queue_idx ON public.payment_webhook_events USING btree (next_retry_at, id) WHERE ((recovery_ready = true) AND ((processing_status)::text = ''retry_required''::text))'),
                ('payment_webhook_events', 'uq_webhook_event_payload_identity', 'CREATE UNIQUE INDEX uq_webhook_event_payload_identity ON public.payment_webhook_events USING btree (id, payload_sha256)'),
                ('payment_webhook_payloads', 'payment_webhook_payloads_pkey', 'CREATE UNIQUE INDEX payment_webhook_payloads_pkey ON public.payment_webhook_payloads USING btree (payload_sha256)'),
                ('payment_webhook_payloads', 'uq_webhook_payload_canonical_event', 'CREATE UNIQUE INDEX uq_webhook_payload_canonical_event ON public.payment_webhook_payloads USING btree (canonical_event_id)'),
                ('payment_webhook_payloads', 'uq_webhook_payload_mapping', 'CREATE UNIQUE INDEX uq_webhook_payload_mapping ON public.payment_webhook_payloads USING btree (payload_sha256, canonical_event_id)'),
                ('plants', 'plants_pkey', 'CREATE UNIQUE INDEX plants_pkey ON public.plants USING btree (id)'),
                ('users', 'users_email_key', 'CREATE UNIQUE INDEX users_email_key ON public.users USING btree (email)'),
                ('users', 'users_email_lower_unique_idx', 'CREATE UNIQUE INDEX users_email_lower_unique_idx ON public.users USING btree (lower((email)::text))'),
                ('users', 'users_phone_unique_idx', 'CREATE UNIQUE INDEX users_phone_unique_idx ON public.users USING btree (phone) WHERE (phone IS NOT NULL)'),
                ('users', 'users_pkey', 'CREATE UNIQUE INDEX users_pkey ON public.users USING btree (id)')
    ),
    actual AS (
        SELECT
            tablename::text AS table_name,
            indexname::text AS object_name,
            indexdef AS definition
        FROM pg_indexes
        WHERE schemaname = 'public'
    )
    SELECT
        COALESCE(e.table_name, a.table_name) AS table_name,
        COALESCE(e.object_name, a.object_name) AS object_name,
        CASE
            WHEN e.object_name IS NULL THEN 'unexpected'
            WHEN a.object_name IS NULL THEN 'missing'
            ELSE 'definition or state differs'
        END AS problem
    INTO mismatch
    FROM expected e
    FULL OUTER JOIN actual a
      ON a.table_name = e.table_name
     AND a.object_name = e.object_name
    WHERE e.object_name IS NULL
       OR a.object_name IS NULL
       OR a.definition IS DISTINCT FROM e.definition
    ORDER BY 1, 2
    LIMIT 1;

    IF FOUND THEN
        RAISE EXCEPTION 'Index mismatch: %.% (%)',
            mismatch.table_name, mismatch.object_name, mismatch.problem;
    END IF;

    RAISE NOTICE 'PASS: All 91 index entries match rehearsal (names and definitions)';
END;
$inventory$;

-- ==================================================
-- 7. VERIFY ALL 11 NON-INTERNAL PROTECTION TRIGGERS
-- ==================================================

DO $inventory$
DECLARE
    mismatch RECORD;
    actual_count INTEGER;
BEGIN
    SELECT COUNT(*) INTO actual_count
    FROM (
        SELECT
            r.relname::text AS table_name,
            t.tgname::text AS object_name,
            t.tgenabled::text AS enabled,
            pg_get_triggerdef(t.oid) AS definition
        FROM pg_trigger t
        JOIN pg_class r ON r.oid = t.tgrelid
        JOIN pg_namespace n ON n.oid = r.relnamespace
        WHERE n.nspname = 'public'
          AND NOT t.tgisinternal
    ) AS catalog_inventory;

    IF actual_count <> 11 THEN
        RAISE EXCEPTION 'Expected 11 trigger entries, found %', actual_count;
    END IF;

    WITH expected(table_name, object_name, enabled, definition) AS (
        VALUES
                ('admin_audit_logs', 'prevent_admin_audit_logs_truncate', 'O', 'CREATE TRIGGER prevent_admin_audit_logs_truncate BEFORE TRUNCATE ON public.admin_audit_logs FOR EACH STATEMENT EXECUTE FUNCTION prevent_admin_audit_truncate()'),
                ('admin_audit_logs', 'protect_durable_admin_audit_log_trigger', 'O', 'CREATE TRIGGER protect_durable_admin_audit_log_trigger BEFORE DELETE OR UPDATE ON public.admin_audit_logs FOR EACH ROW EXECUTE FUNCTION protect_durable_admin_audit_log()'),
                ('admin_audit_operations', 'prevent_admin_audit_operations_truncate', 'O', 'CREATE TRIGGER prevent_admin_audit_operations_truncate BEFORE TRUNCATE ON public.admin_audit_operations FOR EACH STATEMENT EXECUTE FUNCTION prevent_admin_audit_truncate()'),
                ('admin_audit_operations', 'protect_admin_audit_operation_trigger', 'O', 'CREATE TRIGGER protect_admin_audit_operation_trigger BEFORE DELETE OR UPDATE ON public.admin_audit_operations FOR EACH ROW EXECUTE FUNCTION protect_admin_audit_operation()'),
                ('admins', 'protect_admin_owner_trigger', 'O', 'CREATE TRIGGER protect_admin_owner_trigger BEFORE DELETE OR UPDATE ON public.admins FOR EACH ROW EXECUTE FUNCTION protect_admin_owner()'),
                ('order_fulfillments', 'order_fulfillments_no_truncate', 'O', 'CREATE TRIGGER order_fulfillments_no_truncate BEFORE TRUNCATE ON public.order_fulfillments FOR EACH STATEMENT EXECUTE FUNCTION prevent_fulfillment_mutation()'),
                ('order_fulfillments', 'order_fulfillments_no_update_delete', 'O', 'CREATE TRIGGER order_fulfillments_no_update_delete BEFORE DELETE OR UPDATE ON public.order_fulfillments FOR EACH ROW EXECUTE FUNCTION prevent_fulfillment_mutation()'),
                ('payment_webhook_deliveries', 'trg_webhook_delivery_immutable', 'O', 'CREATE TRIGGER trg_webhook_delivery_immutable BEFORE DELETE OR UPDATE ON public.payment_webhook_deliveries FOR EACH ROW EXECUTE FUNCTION prevent_webhook_replay_mutation()'),
                ('payment_webhook_deliveries', 'trg_webhook_delivery_no_truncate', 'O', 'CREATE TRIGGER trg_webhook_delivery_no_truncate BEFORE TRUNCATE ON public.payment_webhook_deliveries FOR EACH STATEMENT EXECUTE FUNCTION prevent_webhook_replay_mutation()'),
                ('payment_webhook_payloads', 'trg_webhook_payload_immutable', 'O', 'CREATE TRIGGER trg_webhook_payload_immutable BEFORE DELETE OR UPDATE ON public.payment_webhook_payloads FOR EACH ROW EXECUTE FUNCTION prevent_webhook_replay_mutation()'),
                ('payment_webhook_payloads', 'trg_webhook_payload_no_truncate', 'O', 'CREATE TRIGGER trg_webhook_payload_no_truncate BEFORE TRUNCATE ON public.payment_webhook_payloads FOR EACH STATEMENT EXECUTE FUNCTION prevent_webhook_replay_mutation()')
    ),
    actual AS (
        SELECT
            r.relname::text AS table_name,
            t.tgname::text AS object_name,
            t.tgenabled::text AS enabled,
            pg_get_triggerdef(t.oid) AS definition
        FROM pg_trigger t
        JOIN pg_class r ON r.oid = t.tgrelid
        JOIN pg_namespace n ON n.oid = r.relnamespace
        WHERE n.nspname = 'public'
          AND NOT t.tgisinternal
    )
    SELECT
        COALESCE(e.table_name, a.table_name) AS table_name,
        COALESCE(e.object_name, a.object_name) AS object_name,
        CASE
            WHEN e.object_name IS NULL THEN 'unexpected'
            WHEN a.object_name IS NULL THEN 'missing'
            ELSE 'definition or state differs'
        END AS problem
    INTO mismatch
    FROM expected e
    FULL OUTER JOIN actual a
      ON a.table_name = e.table_name
     AND a.object_name = e.object_name
    WHERE e.object_name IS NULL
       OR a.object_name IS NULL
       OR a.definition IS DISTINCT FROM e.definition
       OR a.enabled IS DISTINCT FROM e.enabled
    ORDER BY 1, 2
    LIMIT 1;

    IF FOUND THEN
        RAISE EXCEPTION 'Trigger mismatch: %.% (%)',
            mismatch.table_name, mismatch.object_name, mismatch.problem;
    END IF;

    RAISE NOTICE 'PASS: All 11 trigger entries match rehearsal (names and definitions)';
END;
$inventory$;

-- ==================================================
-- 8. VERIFY EMPTY DEPLOYMENT BASELINE
-- ==================================================

DO $verify$
DECLARE
    target_table TEXT;
    row_count BIGINT;
BEGIN
    FOREACH target_table IN ARRAY ARRAY[
        'users',
        'admins',
        'plants',
        'categories',
        'orders',
        'order_items',
        'cart_items',
        'favorites',
        'payment_attempts',
        'payment_transactions',
        'payment_webhook_events',
        'order_fulfillments',
        'payment_webhook_payloads',
        'payment_webhook_deliveries',
        'payment_recovery_jobs',
        'admin_audit_operations',
        'admin_audit_logs',
        'admin_auth_verifications',
        'admin_invitations',
        'admin_permission_assignments',
        'auth_verifications'
    ]
    LOOP
        EXECUTE format(
            'SELECT COUNT(*) FROM public.%I',
            target_table
        )
        INTO row_count;

        IF row_count <> 0 THEN
            RAISE EXCEPTION
                'Unexpected deployment data: % has % rows',
                target_table,
                row_count;
        END IF;
    END LOOP;

    RAISE NOTICE 'PASS: All 21 non-permission tables are empty';
END;
$verify$;

-- ==================================================
-- 9. GLOBAL CONSTRAINT AND INDEX HEALTH
-- ==================================================

DO $verify$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM pg_constraint c
        JOIN pg_namespace n
          ON n.oid = c.connamespace
        WHERE n.nspname = 'public'
          AND NOT c.convalidated
    ) THEN
        RAISE EXCEPTION 'Unvalidated constraint detected';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM pg_index i
        JOIN pg_class c
          ON c.oid = i.indexrelid
        JOIN pg_namespace n
          ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND (
              NOT i.indisvalid
              OR NOT i.indisready
              OR NOT i.indislive
          )
    ) THEN
        RAISE EXCEPTION 'Invalid or incomplete index detected';
    END IF;

    RAISE NOTICE 'PASS: Global schema health verified';
END;
$verify$;

-- ==================================================
-- 10. DATABASE STRUCTURE SUMMARY
-- ==================================================

SELECT
    current_database() AS database_name,
    session_user AS credential,
    current_user AS database_role,
    current_setting('server_version') AS server_version,
    current_setting('transaction_read_only') AS read_only;

SELECT
    ssl,
    version AS tls_version,
    cipher
FROM pg_stat_ssl
WHERE pid = pg_backend_pid();

SELECT
    table_name
FROM information_schema.tables
WHERE table_schema = 'public'
  AND table_type = 'BASE TABLE'
ORDER BY table_name;

SELECT
    permission_key,
    description
FROM public.admin_permissions
ORDER BY permission_key;

SELECT
    c.relname AS table_name,
    t.tgname AS trigger_name,
    t.tgenabled AS enabled,
    pg_get_triggerdef(t.oid) AS definition
FROM pg_trigger t
JOIN pg_class c
  ON c.oid = t.tgrelid
JOIN pg_namespace n
  ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND NOT t.tgisinternal
ORDER BY c.relname, t.tgname;

SELECT
    tablename,
    indexname,
    indexdef
FROM pg_indexes
WHERE schemaname = 'public'
ORDER BY tablename, indexname;

-- ==================================================
-- 11. COMPLETE VERIFICATION
-- ==================================================

DO $verify$
BEGIN
    RAISE NOTICE
        'PASS: COMPLETE EXPECTED RENDER SCHEMA INVENTORY VERIFIED';
END;
$verify$;

ROLLBACK;
