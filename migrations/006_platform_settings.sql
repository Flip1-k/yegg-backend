-- migrations/006_platform_settings.sql
-- Admin-configurable platform settings + per-vendor commission override semantics.
--
-- vendors.commission_bps becomes NULL-able:
--   NULL   = "no override — use platform default (platform_settings.default_commission_bps)"
--   0      = "explicitly 0%"
--   N      = "explicit N bps"
-- Existing 0s stay 0 (explicit 0% until admin changes them individually).
-- New vendors inherit the platform default via NULL.

CREATE TABLE IF NOT EXISTS platform_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  description TEXT,
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO platform_settings (key, value, description) VALUES
  ('default_commission_bps', '0',
   'Platform default commission in basis points (500 = 5%). Applies to vendors with commission_bps IS NULL.'),
  ('delivery_fee_platform_share_bps', '0',
   'Platform share of the delivery fee in basis points (0 = rider gets all, 10000 = platform gets all).'),
  ('cod_enabled', 'true',
   'Whether cash-on-delivery is allowed at checkout.'),
  ('dispute_window_hours', '24',
   'Hours a vendor earning stays pending before becoming available for payout.')
ON CONFLICT (key) DO NOTHING;

-- Make vendors.commission_bps nullable; NULL = use platform default.
ALTER TABLE vendors ALTER COLUMN commission_bps DROP NOT NULL;
ALTER TABLE vendors ALTER COLUMN commission_bps DROP DEFAULT;