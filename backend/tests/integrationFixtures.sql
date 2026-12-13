
\set ON_ERROR_STOP on

BEGIN;

-- 1. Mandatory database safety guard

DO $$
BEGIN
    IF current_database() <> 'plant_park_integration_test'
       OR inet_server_addr() IS NULL
       OR inet_server_addr() NOT IN (
           '127.0.0.1'::inet,
           '::1'::inet
       )
       OR inet_server_port() IS DISTINCT FROM 5432
    THEN
        RAISE EXCEPTION 'Unsafe database. Fixture insertion aborted.';
    END IF;
END;
$$;

-- 2. Lock fixture tables during initialization

LOCK TABLE users, categories, plants, cart_items, favorites
IN SHARE ROW EXCLUSIVE MODE;

-- 3. Ensure fixture tables are empty

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM users)
       OR EXISTS (SELECT 1 FROM categories)
       OR EXISTS (SELECT 1 FROM plants)
       OR EXISTS (SELECT 1 FROM cart_items)
       OR EXISTS (SELECT 1 FROM favorites)
    THEN
        RAISE EXCEPTION 'Fixture tables are not empty. Insertion aborted.';
    END IF;
END;
$$;

-- 4. Insert fictional customers

INSERT INTO users (name, email)
VALUES
    ('Integration Customer A', 'customer-a@example.test'),
    ('Integration Customer B', 'customer-b@example.test');

-- 5. Insert fictional category

INSERT INTO categories (name, description)
VALUES (
    'Integration Test Plants',
    'Synthetic category for automated testing'
);

-- 6. Insert fictional plants

INSERT INTO plants (
    name,
    description,
    price,
    stock,
    category_id,
    is_active
)
SELECT
    fixture.name,
    fixture.description,
    fixture.price,
    fixture.stock,
    categories.id,
    fixture.is_active
FROM categories
CROSS JOIN (
    VALUES
        (
            'Test Monstera',
            'Available integration test plant',
            499.00,
            10,
            TRUE
        ),
        (
            'Test Snake Plant',
            'Out-of-stock integration test plant',
            299.00,
            0,
            TRUE
        ),
        (
            'Test Archived Plant',
            'Archived integration test plant',
            399.00,
            5,
            FALSE
        )
) AS fixture (
    name,
    description,
    price,
    stock,
    is_active
)
WHERE categories.name = 'Integration Test Plants';

-- 7. Verify fixture counts before commit

DO $$
BEGIN
    IF (SELECT COUNT(*) FROM users) <> 2
       OR (SELECT COUNT(*) FROM categories) <> 1
       OR (SELECT COUNT(*) FROM plants) <> 3
       OR (SELECT COUNT(*) FROM cart_items) <> 0
       OR (SELECT COUNT(*) FROM favorites) <> 0
    THEN
        RAISE EXCEPTION 'Unexpected fixture counts';
    END IF;

    RAISE NOTICE 'All fixture checks passed';
END;
$$;

COMMIT;

-- 8. Display inserted test records

SELECT id, name, email
FROM users
ORDER BY id;

SELECT id, name
FROM categories
ORDER BY id;

SELECT id, name, price, stock, is_active
FROM plants
ORDER BY id;

SELECT 'users' AS table_name, COUNT(*) FROM users
UNION ALL
SELECT 'categories', COUNT(*) FROM categories
UNION ALL
SELECT 'plants', COUNT(*) FROM plants
UNION ALL
SELECT 'cart_items', COUNT(*) FROM cart_items
UNION ALL
SELECT 'favorites', COUNT(*) FROM favorites;
