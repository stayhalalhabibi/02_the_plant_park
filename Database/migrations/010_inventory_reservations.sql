
-- =====================================================
-- MIGRATION 010: INVENTORY RESERVATIONS
-- PROJECT: THE PLANT PARK
-- LOCAL DEVELOPMENT / INTEGRATION TESTING ONLY
-- =====================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- =====================================================
-- 1. DATABASE SAFETY GUARD
-- =====================================================

DO $$
BEGIN
    IF current_database() NOT IN (
        'plant_park',
        'plant_park_integration_test'
    ) THEN
        RAISE EXCEPTION
            'Unsafe database: %',
            current_database();
    END IF;

    IF host(inet_server_addr()) IS NULL
       OR host(inet_server_addr()) NOT IN (
           '127.0.0.1',
           '::1'
       )
       OR inet_server_port() <> 5432
    THEN
        RAISE EXCEPTION
            'Migration requires local PostgreSQL';
    END IF;
END
$$;

-- Prevent concurrent writes during migration.

LOCK TABLE
    public.plants,
    public.orders,
    public.order_items
IN ACCESS EXCLUSIVE MODE;

-- =====================================================
-- 2. EXISTING DATA VALIDATION
-- =====================================================

DO $$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM public.plants
        WHERE stock IS NULL
           OR stock < 0
    ) THEN
        RAISE EXCEPTION
            'Invalid existing plant stock';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM public.orders
        WHERE user_id IS NULL
    ) THEN
        RAISE EXCEPTION
            'Orders with missing customer IDs exist';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM public.order_items
        WHERE order_id IS NULL
           OR plant_id IS NULL
           OR quantity <= 0
    ) THEN
        RAISE EXCEPTION
            'Invalid existing order items';
    END IF;
END
$$;

-- =====================================================
-- 3. PHYSICAL INVENTORY PROTECTION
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
-- 4. ORDER OWNERSHIP PROTECTION
-- =====================================================

ALTER TABLE public.orders
    ALTER COLUMN user_id SET NOT NULL;

-- =====================================================
-- 5. ORDER ITEM PROTECTION
-- =====================================================

ALTER TABLE public.order_items
    ALTER COLUMN order_id SET NOT NULL,
    ALTER COLUMN plant_id SET NOT NULL;

ALTER TABLE public.order_items
    ADD CONSTRAINT order_items_quantity_positive
        CHECK (quantity > 0);

-- =====================================================
-- 6. CHECKOUT IDEMPOTENCY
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
-- 7. RESERVATION LIFECYCLE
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
-- 8. RESERVATION STATE CONSISTENCY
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
-- 9. PERFORMANCE INDEXES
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
-- 10. COMMIT
-- =====================================================

COMMIT;

-- END OF MIGRATION 010
