
\set ON_ERROR_STOP on

BEGIN;

-- Safety guard: only allow the designated local test database.
DO $$
BEGIN
    IF current_database() <>
       'plant_park_restore_test_20261206_164128'
       OR inet_server_addr() IS NULL
       OR inet_server_addr() NOT IN (
           '127.0.0.1'::inet,
           '::1'::inet
       )
       OR inet_server_port() <> 5432
    THEN
        RAISE EXCEPTION 'Unsafe database connection.';
    END IF;

    IF EXISTS (SELECT 1 FROM public.admins) THEN
        RAISE EXCEPTION 'Test admin table must be empty.';
    END IF;

    RAISE NOTICE 'Safety verification passed.';
END;
$$;

DO $$
DECLARE
    owner_id BIGINT;
    admin_id BIGINT;
    violated_constraint TEXT;
BEGIN

    -- TEST 1: Create first owner.
    INSERT INTO public.admins (
        name, email, password_hash, role, status
    )
    VALUES (
        'Test Owner',
        'owner@example.invalid',
        'test-only-not-a-valid-password-hash',
        'owner',
        'active'
    )
    RETURNING id INTO owner_id;

    RAISE NOTICE 'PASS 01: First owner created';

    -- TEST 2: Reject second owner.
    BEGIN
        INSERT INTO public.admins (
            name, email, password_hash, role, status
        )
        VALUES (
            'Second Owner',
            'second@example.invalid',
            'test-only',
            'owner',
            'active'
        );

        RAISE EXCEPTION 'FAIL 02: Second owner accepted';

    EXCEPTION
        WHEN unique_violation THEN
            GET STACKED DIAGNOSTICS
                violated_constraint = CONSTRAINT_NAME;

            IF violated_constraint <>
               'admins_single_owner_idx' THEN
                RAISE;
            END IF;

            RAISE NOTICE 'PASS 02: Second owner rejected';
    END;

    -- TEST 3: Reject owner deletion.
    BEGIN
        DELETE FROM public.admins
        WHERE id = owner_id;

        RAISE EXCEPTION 'FAIL 03: Owner deleted';

    EXCEPTION
        WHEN raise_exception THEN
            IF SQLERRM <>
               'The Owner account cannot be deleted.' THEN
                RAISE;
            END IF;

            RAISE NOTICE 'PASS 03: Owner deletion rejected';
    END;

    -- TEST 4: Reject owner demotion.
    BEGIN
        UPDATE public.admins
        SET role = 'admin'
        WHERE id = owner_id;

        RAISE EXCEPTION 'FAIL 04: Owner demoted';

    EXCEPTION
        WHEN raise_exception THEN
            IF SQLERRM <>
               'The Owner role cannot be changed.' THEN
                RAISE;
            END IF;

            RAISE NOTICE 'PASS 04: Owner demotion rejected';
    END;

    -- TEST 5: Reject owner suspension.
    BEGIN
        UPDATE public.admins
        SET status = 'suspended'
        WHERE id = owner_id;

        RAISE EXCEPTION 'FAIL 05: Owner suspended';

    EXCEPTION
        WHEN raise_exception THEN
            IF SQLERRM <>
               'The Owner account cannot be suspended.' THEN
                RAISE;
            END IF;

            RAISE NOTICE 'PASS 05: Owner suspension rejected';
    END;

    -- TEST 6: Allow owner name update.
    UPDATE public.admins
    SET name = 'Updated Test Owner'
    WHERE id = owner_id;

    IF NOT EXISTS (
        SELECT 1 FROM public.admins
        WHERE id = owner_id
        AND name = 'Updated Test Owner'
        AND role = 'owner'
        AND status = 'active'
    ) THEN
        RAISE EXCEPTION 'FAIL 06: Owner update failed';
    END IF;

    RAISE NOTICE 'PASS 06: Owner name update allowed';

    -- TEST 7: Create regular administrator.
    INSERT INTO public.admins (
        name, email, password_hash, role, status
    )
    VALUES (
        'Test Administrator',
        'admin@example.invalid',
        'test-only-not-a-valid-password-hash',
        'admin',
        'active'
    )
    RETURNING id INTO admin_id;

    RAISE NOTICE 'PASS 07: Regular admin created';

    -- TEST 8: Suspend regular administrator.
    UPDATE public.admins
    SET status = 'suspended'
    WHERE id = admin_id;

    IF NOT EXISTS (
        SELECT 1 FROM public.admins
        WHERE id = admin_id
        AND status = 'suspended'
    ) THEN
        RAISE EXCEPTION 'FAIL 08: Admin suspension failed';
    END IF;

    RAISE NOTICE 'PASS 08: Regular admin suspended';

    -- TEST 9: Reactivate regular administrator.
    UPDATE public.admins
    SET status = 'active'
    WHERE id = admin_id;

    IF NOT EXISTS (
        SELECT 1 FROM public.admins
        WHERE id = admin_id
        AND status = 'active'
    ) THEN
        RAISE EXCEPTION 'FAIL 09: Admin reactivation failed';
    END IF;

    RAISE NOTICE 'PASS 09: Regular admin reactivated';

    -- TEST 10: Delete regular administrator.
    DELETE FROM public.admins
    WHERE id = admin_id;

    IF EXISTS (
        SELECT 1 FROM public.admins
        WHERE id = admin_id
    ) THEN
        RAISE EXCEPTION 'FAIL 10: Admin deletion failed';
    END IF;

    RAISE NOTICE 'PASS 10: Regular admin deleted';

    -- Final owner integrity assertion.
    IF (SELECT COUNT(*) FROM public.admins) <> 1
       OR NOT EXISTS (
           SELECT 1 FROM public.admins
           WHERE id = owner_id
           AND role = 'owner'
           AND status = 'active'
       )
    THEN
        RAISE EXCEPTION 'Final owner integrity check failed';
    END IF;

    RAISE NOTICE 'SUCCESS: All 10 owner protection tests passed';

END;
$$;

-- Never commit temporary test records.
ROLLBACK;

SELECT COUNT(*) AS remaining_admins
FROM public.admins;
