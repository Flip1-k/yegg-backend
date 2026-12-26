-- migrations/010_customer_name.sql
-- Buyer name captured at checkout. Optional — falls back to phone display
-- if the buyer doesn't provide a name.
-- Also used on dispatch, track page, rider portal, vendor dashboard.

ALTER TABLE order_groups ADD COLUMN IF NOT EXISTS customer_name VARCHAR(120);