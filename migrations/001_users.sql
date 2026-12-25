-- migrations/001_users.sql
-- Phase A Step 1: unified users table + linkage to vendors/riders

BEGIN;

-- 1) users table
CREATE TABLE IF NOT EXISTS users (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  role          TEXT NOT NULL CHECK (role IN ('customer','vendor','rider','admin')),
  full_name     TEXT NOT NULL,
  phone         TEXT NOT NULL UNIQUE,          -- E.164, e.g. +2207001234
  email         TEXT UNIQUE,
  password_hash TEXT,                          -- nullable: WhatsApp-only customers
  is_active     BOOLEAN NOT NULL DEFAULT TRUE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_users_role ON users(role);
CREATE INDEX IF NOT EXISTS idx_users_phone ON users(phone);

-- 2) link vendors + riders to users (nullable during transition)
ALTER TABLE vendors ADD COLUMN IF NOT EXISTS user_id UUID REFERENCES users(id);
ALTER TABLE riders  ADD COLUMN IF NOT EXISTS user_id UUID REFERENCES users(id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_vendors_user_id ON vendors(user_id) WHERE user_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_riders_user_id  ON riders(user_id)  WHERE user_id IS NOT NULL;

-- 3) backfill: create a user for every existing vendor, link it
INSERT INTO users (role, full_name, phone, password_hash, is_active, created_at)
SELECT 'vendor',
       v.name,
       -- normalize to E.164: strip non-digits, prefix +220 if not already
       CASE WHEN v.phone LIKE '+%' THEN v.phone
            WHEN v.phone LIKE '220%' THEN '+' || regexp_replace(v.phone,'\D','','g')
            ELSE '+220' || regexp_replace(v.phone,'\D','','g') END,
       v.password_hash,
       COALESCE(v.active, TRUE),
       COALESCE(v.created_at, NOW())
FROM vendors v
WHERE v.user_id IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM users u
    WHERE u.phone = CASE WHEN v.phone LIKE '+%' THEN v.phone
                         WHEN v.phone LIKE '220%' THEN '+' || regexp_replace(v.phone,'\D','','g')
                         ELSE '+220' || regexp_replace(v.phone,'\D','','g') END
  );

UPDATE vendors v
SET user_id = u.id
FROM users u
WHERE v.user_id IS NULL
  AND u.role = 'vendor'
  AND u.phone = CASE WHEN v.phone LIKE '+%' THEN v.phone
                     WHEN v.phone LIKE '220%' THEN '+' || regexp_replace(v.phone,'\D','','g')
                     ELSE '+220' || regexp_replace(v.phone,'\D','','g') END;

-- 4) backfill: create a user for every existing rider, link it
INSERT INTO users (role, full_name, phone, password_hash, is_active, created_at)
SELECT 'rider',
       r.name,
       CASE WHEN r.phone LIKE '+%' THEN r.phone
            WHEN r.phone LIKE '220%' THEN '+' || regexp_replace(r.phone,'\D','','g')
            ELSE '+220' || regexp_replace(r.phone,'\D','','g') END,
       r.pin_hash,
       COALESCE(r.active, TRUE),
       COALESCE(r.created_at, NOW())
FROM riders r
WHERE r.user_id IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM users u
    WHERE u.phone = CASE WHEN r.phone LIKE '+%' THEN r.phone
                         WHEN r.phone LIKE '220%' THEN '+' || regexp_replace(r.phone,'\D','','g')
                         ELSE '+220' || regexp_replace(r.phone,'\D','','g') END
  );

UPDATE riders r
SET user_id = u.id
FROM users u
WHERE r.user_id IS NULL
  AND u.role = 'rider'
  AND u.phone = CASE WHEN r.phone LIKE '+%' THEN r.phone
                     WHEN r.phone LIKE '220%' THEN '+' || regexp_replace(r.phone,'\D','','g')
                     ELSE '+220' || regexp_replace(r.phone,'\D','','g') END;

-- 5) updated_at trigger (reusable)
CREATE OR REPLACE FUNCTION set_updated_at() RETURNS TRIGGER AS $$
BEGIN NEW.updated_at = NOW(); RETURN NEW; END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_users_updated_at ON users;
CREATE TRIGGER trg_users_updated_at
BEFORE UPDATE ON users
FOR EACH ROW EXECUTE FUNCTION set_updated_at();

COMMIT;