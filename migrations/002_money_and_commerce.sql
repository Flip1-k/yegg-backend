-- migrations/002_money_and_commerce.sql
-- Phase A Step 1c: minor units (bututs) + categories + delivery_zones + carts + customer_addresses

BEGIN;

-- ============================================================
-- 1. Money columns: NUMERIC(12,2) GMD -> integer minor units
-- ============================================================
-- Add *_minor columns with default 0; backfill from legacy columns * 100
ALTER TABLE products    ADD COLUMN IF NOT EXISTS price_minor        INTEGER NOT NULL DEFAULT 0;
ALTER TABLE products    ADD COLUMN IF NOT EXISTS currency           TEXT    NOT NULL DEFAULT 'GMD';

ALTER TABLE orders      ADD COLUMN IF NOT EXISTS total_minor        INTEGER NOT NULL DEFAULT 0;
ALTER TABLE orders      ADD COLUMN IF NOT EXISTS subtotal_minor     INTEGER NOT NULL DEFAULT 0;
ALTER TABLE orders      ADD COLUMN IF NOT EXISTS delivery_fee_minor INTEGER NOT NULL DEFAULT 0;
ALTER TABLE orders      ADD COLUMN IF NOT EXISTS commission_bps     INTEGER NOT NULL DEFAULT 0;

ALTER TABLE order_items ADD COLUMN IF NOT EXISTS unit_price_minor   INTEGER NOT NULL DEFAULT 0;
ALTER TABLE order_items ADD COLUMN IF NOT EXISTS line_total_minor   INTEGER NOT NULL DEFAULT 0;

-- Backfill (only where minor is still 0 AND legacy column has a value > 0)
UPDATE products
SET price_minor = ROUND(COALESCE(price, 0) * 100)::INTEGER
WHERE price_minor = 0 AND COALESCE(price, 0) > 0;

UPDATE orders
SET total_minor = ROUND(COALESCE(total_amount, 0) * 100)::INTEGER
WHERE total_minor = 0 AND COALESCE(total_amount, 0) > 0;

UPDATE order_items
SET unit_price_minor = ROUND(COALESCE(unit_price, 0) * 100)::INTEGER
WHERE unit_price_minor = 0 AND COALESCE(unit_price, 0) > 0;

UPDATE order_items
SET line_total_minor = ROUND(COALESCE(unit_price, 0) * COALESCE(quantity, 1) * 100)::INTEGER
WHERE line_total_minor = 0 AND COALESCE(unit_price, 0) > 0;

-- ============================================================
-- 2. Vendor + product additions
-- ============================================================
ALTER TABLE vendors  ADD COLUMN IF NOT EXISTS commission_bps INTEGER NOT NULL DEFAULT 0;
ALTER TABLE vendors  ADD COLUMN IF NOT EXISTS is_open        BOOLEAN NOT NULL DEFAULT TRUE;

ALTER TABLE products ADD COLUMN IF NOT EXISTS stock_qty     INTEGER NOT NULL DEFAULT 0;
ALTER TABLE products ADD COLUMN IF NOT EXISTS category_id   INTEGER;
ALTER TABLE products ADD COLUMN IF NOT EXISTS slug          TEXT;

CREATE INDEX IF NOT EXISTS idx_products_category ON products(category_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_products_vendor_slug ON products(vendor_id, slug) WHERE slug IS NOT NULL;

-- ============================================================
-- 3. Categories
-- ============================================================
CREATE TABLE IF NOT EXISTS categories (
  id          SERIAL PRIMARY KEY,
  name        TEXT NOT NULL,
  slug        TEXT NOT NULL UNIQUE,
  parent_id   INTEGER REFERENCES categories(id) ON DELETE SET NULL,
  icon        TEXT,
  sort_order  INTEGER NOT NULL DEFAULT 0,
  is_active   BOOLEAN NOT NULL DEFAULT TRUE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Seed a small starter set (idempotent via slug)
INSERT INTO categories (name, slug, sort_order) VALUES
  ('Groceries',        'groceries',        10),
  ('Beverages',        'beverages',        20),
  ('Pharmacy',         'pharmacy',         30),
  ('Electronics',      'electronics',      40),
  ('Household',        'household',        50),
  ('Food & Restaurant','food-restaurant',  60)
ON CONFLICT (slug) DO NOTHING;

-- ============================================================
-- 4. Delivery zones
-- ============================================================
CREATE TABLE IF NOT EXISTS delivery_zones (
  id             SERIAL PRIMARY KEY,
  name           TEXT NOT NULL,
  fee_minor      INTEGER NOT NULL DEFAULT 0,
  currency       TEXT NOT NULL DEFAULT 'GMD',
  -- Simple circular zone: center + radius (meters). Nullable to allow polygon zones later.
  center_lat     DOUBLE PRECISION,
  center_lng     DOUBLE PRECISION,
  radius_m       INTEGER,
  -- If radius_m IS NULL, the zone is a named catch-all (e.g. "Rest of The Gambia")
  is_active      BOOLEAN NOT NULL DEFAULT TRUE,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Seed a default "Rest of Gambia" catch-all so checkout never fails on missing zone
INSERT INTO delivery_zones (name, fee_minor, currency, is_active)
VALUES ('Rest of The Gambia', 5000, 'GMD', TRUE)
ON CONFLICT DO NOTHING;

-- ============================================================
-- 5. Customer addresses
-- ============================================================
CREATE TABLE IF NOT EXISTS customer_addresses (
  id             SERIAL PRIMARY KEY,
  user_id        UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label          TEXT,                   -- "Home", "Office", etc.
  full_address   TEXT NOT NULL,
  lat            DOUBLE PRECISION,
  lng            DOUBLE PRECISION,
  phone          TEXT,
  is_default     BOOLEAN NOT NULL DEFAULT FALSE,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_customer_addresses_user ON customer_addresses(user_id);

-- ============================================================
-- 6. Carts + cart_items (server-side, guest via cookie token)
-- ============================================================
CREATE TABLE IF NOT EXISTS carts (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID REFERENCES users(id) ON DELETE SET NULL,
  guest_token TEXT UNIQUE,               -- cookie-set opaque token for guests
  currency    TEXT NOT NULL DEFAULT 'GMD',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_carts_user  ON carts(user_id);
CREATE INDEX IF NOT EXISTS idx_carts_guest ON carts(guest_token);

CREATE TABLE IF NOT EXISTS cart_items (
  id          BIGSERIAL PRIMARY KEY,
  cart_id     UUID NOT NULL REFERENCES carts(id) ON DELETE CASCADE,
  vendor_id   INTEGER NOT NULL REFERENCES vendors(id) ON DELETE CASCADE,
  product_id  INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  quantity    INTEGER NOT NULL CHECK (quantity > 0),
  unit_price_minor INTEGER NOT NULL DEFAULT 0,   -- price snapshot at add time
  currency    TEXT NOT NULL DEFAULT 'GMD',
  added_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (cart_id, product_id)
);

CREATE INDEX IF NOT EXISTS idx_cart_items_cart   ON cart_items(cart_id);
CREATE INDEX IF NOT EXISTS idx_cart_items_vendor ON cart_items(vendor_id);

-- ============================================================
-- 7. updated_at trigger for new tables
-- ============================================================
-- set_updated_at() already exists from migration 001
DROP TRIGGER IF EXISTS trg_customer_addresses_updated_at ON customer_addresses;
CREATE TRIGGER trg_customer_addresses_updated_at
BEFORE UPDATE ON customer_addresses
FOR EACH ROW EXECUTE FUNCTION set_updated_at();

DROP TRIGGER IF EXISTS trg_carts_updated_at ON carts;
CREATE TRIGGER trg_carts_updated_at
BEFORE UPDATE ON carts
FOR EACH ROW EXECUTE FUNCTION set_updated_at();

COMMIT;