
-- =====================================================
-- RENDER DEPLOYMENT MIGRATION 010
-- PROJECT: THE PLANT PARK
-- PURPOSE: INVENTORY RESERVATIONS
-- TARGET: plant_park_jwxf
-- =====================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
SET LOCAL search_path = pg_catalog, public;

-- =====================================================
-- 1. DEPLOYMENT SAFETY GUARD
-- =====================================================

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
    ) IS DISTINCT FROM 'APPROVED_RENDER_010'
    THEN
        RAISE EXCEPTION 'Explicit deployment approval required';
    END IF;

    IF NOT pg_try_advisory_xact_lock(20261219, 104) THEN
        RAISE EXCEPTION 'Another deployment operation is running';
    END IF;
END
$$;

-- =====================================================
-- 2. LOCK REQUIRED TABLES
-- =====================================================

LOCK TABLE
    public.plants,
    public.orders,
    public.order_items
IN ACCESS EXCLUSIVE MODE;

-- =====================================================
-- 3. BASELINE AND EXISTING DATA VALIDATION
-- =====================================================

DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM public.orders
    ) OR EXISTS (
        SELECT 1 FROM public.order_items
    ) THEN
        RAISE EXCEPTION
            'Existing commerce records require migration review';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND (
              (
                  table_name = 'plants'
                  AND column_name = 'reserved_stock'
              )
              OR
              (
                  table_name = 'orders'
                  AND column_name IN (
                      'idempotency_key',
                      'reservation_status',
                      'reserved_at',
                      'reservation_expires_at',
                      'reservation_released_at'
                  )
              )
          )
    ) THEN
        RAISE EXCEPTION
            'Migration already applied or partially applied';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM public.plants
        WHERE stock IS NULL
           OR stock < 0
    ) THEN
        RAISE EXCEPTION 'Invalid existing plant stock';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM public.orders
        WHERE user_id IS NULL
    ) THEN
        RAISE EXCEPTION 'Orders with missing customer IDs exist';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM public.order_items
        WHERE order_id IS NULL
           OR plant_id IS NULL
           OR quantity <= 0
    ) THEN
        RAISE EXCEPTION 'Invalid existing order items';
    END IF;
END
$$;

-- =====================================================
-- 4. PHYSICAL INVENTORY PROTECTION
-- =====================================================

ALTER TABLE public.plants
    ALTER COLUMN stock SET DEFAULT 0,
    ALTER COLUMN stock SET NOT NULL;

ALTER TABLE public.plants
    ADD COLUMN reserved_stock INTEGER
        NOT NULL DEFAULT 0;

ALTER TABLE public.plants
    ADD CONSTRAINT plants_stock_nonnegative
        CHECK (stock >= 0),

    ADD CONSTRAINT plants_reserved_stock_nonnegative
        CHECK (reserved_stock >= 0),

    ADD CONSTRAINT plants_reserved_stock_within_stock
        CHECK (reserved_stock <= stock);

-- =====================================================
-- 5. ORDER OWNERSHIP PROTECTION
-- =====================================================

ALTER TABLE public.orders
    ALTER COLUMN user_id SET NOT NULL;

-- =====================================================
-- 6. ORDER ITEM PROTECTION
-- =====================================================

ALTER TABLE public.order_items
    ALTER COLUMN order_id SET NOT NULL,
    ALTER COLUMN plant_id SET NOT NULL;

ALTER TABLE public.order_items
    ADD CONSTRAINT order_items_quantity_positive
        CHECK (quantity > 0);

-- =====================================================
-- 7. CHECKOUT IDEMPOTENCY
-- =====================================================

ALTER TABLE public.orders
    ADD COLUMN idempotency_key VARCHAR(100);

ALTER TABLE public.orders
    ADD CONSTRAINT orders_idempotency_key_format
    CHECK (
        idempotency_key IS NULL
        OR idempotency_key ~ '^[A-Za-z0-9_-]{16,100}$'
    );

CREATE UNIQUE INDEX orders_customer_idempotency_unique
    ON public.orders (
        user_id,
        idempotency_key
    )
    WHERE idempotency_key IS NOT NULL;

-- =====================================================
-- 8. RESERVATION LIFECYCLE
-- =====================================================

ALTER TABLE public.orders
    ADD COLUMN reservation_status VARCHAR(20)
        NOT NULL DEFAULT 'none',

    ADD COLUMN reserved_at TIMESTAMPTZ,

    ADD COLUMN reservation_expires_at TIMESTAMPTZ,

    ADD COLUMN reservation_released_at TIMESTAMPTZ;

ALTER TABLE public.orders
    ADD CONSTRAINT orders_reservation_status_valid
    CHECK (
        reservation_status IN (
            'none',
            'active',
            'consumed',
            'released'
        )
    );

-- =====================================================
-- 9. RESERVATION STATE CONSISTENCY
-- =====================================================

ALTER TABLE public.orders
    ADD CONSTRAINT orders_reservation_state_consistent
    CHECK (
        (
            reservation_status = 'none'
            AND reserved_at IS NULL
            AND reservation_expires_at IS NULL
            AND reservation_released_at IS NULL
        )
        OR
        (
            reservation_status = 'active'
            AND reserved_at IS NOT NULL
            AND reservation_expires_at IS NOT NULL
            AND reservation_expires_at > reserved_at
            AND reservation_released_at IS NULL
            AND inventory_deducted = FALSE
        )
        OR
        (
            reservation_status = 'consumed'
            AND reserved_at IS NOT NULL
            AND reservation_expires_at IS NOT NULL
            AND reservation_expires_at > reserved_at
            AND reservation_released_at IS NULL
            AND inventory_deducted = TRUE
            AND payment_status IS NOT DISTINCT FROM 'paid'
        )
        OR
        (
            reservation_status = 'released'
            AND reserved_at IS NOT NULL
            AND reservation_expires_at IS NOT NULL
            AND reservation_expires_at > reserved_at
            AND reservation_released_at IS NOT NULL
            AND reservation_released_at >= reserved_at
            AND inventory_deducted = FALSE
        )
    );

-- =====================================================
-- 10. PERFORMANCE INDEXES
-- =====================================================

CREATE INDEX orders_active_reservation_expiry_idx
    ON public.orders (
        reservation_expires_at,
        id
    )
    WHERE reservation_status = 'active';

CREATE INDEX order_items_order_id_idx
    ON public.order_items (order_id);

CREATE INDEX order_items_plant_id_idx
    ON public.order_items (plant_id);

-- =====================================================
-- 11. POST-MIGRATION VALIDATION
-- =====================================================

DO $$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM public.plants
        WHERE reserved_stock <> 0
           OR stock < 0
    ) THEN
        RAISE EXCEPTION 'Unexpected inventory state';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conrelid IN (
            'public.plants'::regclass,
            'public.orders'::regclass,
            'public.order_items'::regclass
        )
        AND NOT convalidated
    ) THEN
        RAISE EXCEPTION 'Unvalidated database constraint';
    END IF;
END
$$;

COMMIT;

-- END OF RENDER DEPLOYMENT MIGRATION 010
