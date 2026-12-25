-- migrations/005_drop_tracking_events_fk.sql
-- tracking_events.order_number must accept both legacy orders(order_number)
-- and new-model vendor_orders(order_number) rows. The FK to orders(order_number)
-- blocks events for /checkout-created (new-model-only) orders.
-- Keep the column + idx_tracking_order_number; drop only the FK.

ALTER TABLE tracking_events
  DROP CONSTRAINT IF EXISTS tracking_events_order_number_fkey;