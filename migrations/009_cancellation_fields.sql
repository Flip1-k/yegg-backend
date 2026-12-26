-- migrations/009_cancellation_fields.sql
-- Cancellation audit fields for orders. When a vendor or the timeout worker
-- cancels a vendor_order, the reason is stored here and surfaced on the
-- dispatch board, buyer track page, and rider portal.
-- Also propagated to order_groups when all vendor_orders in a group are cancelled.

ALTER TABLE vendor_orders
  ADD COLUMN IF NOT EXISTS cancellation_reason TEXT,
  ADD COLUMN IF NOT EXISTS cancellation_code VARCHAR(40),
  ADD COLUMN IF NOT EXISTS cancelled_by VARCHAR(20),
  ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;

ALTER TABLE order_groups
  ADD COLUMN IF NOT EXISTS cancellation_reason TEXT,
  ADD COLUMN IF NOT EXISTS cancellation_code VARCHAR(40),
  ADD COLUMN IF NOT EXISTS cancelled_by VARCHAR(20),
  ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;