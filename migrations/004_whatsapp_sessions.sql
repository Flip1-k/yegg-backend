-- migrations/004_whatsapp_sessions.sql
-- Phase C: Postgres-backed WhatsApp sessions + MessageSid dedup

BEGIN;

CREATE TABLE IF NOT EXISTS whatsapp_sessions (
  phone            TEXT PRIMARY KEY,
  state            TEXT NOT NULL DEFAULT 'idle',
  context          JSONB NOT NULL DEFAULT '{}'::jsonb,
  last_message_at  TIMESTAMPTZ,
  last_message_sid TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_whatsapp_sessions_updated ON whatsapp_sessions(updated_at DESC);

CREATE TABLE IF NOT EXISTS twilio_message_events (
  message_sid  TEXT PRIMARY KEY,
  direction    TEXT NOT NULL DEFAULT 'inbound',
  phone        TEXT,
  status       TEXT,
  payload      JSONB,
  received_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  processed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_twilio_events_phone ON twilio_message_events(phone);
CREATE INDEX IF NOT EXISTS idx_twilio_events_received ON twilio_message_events(received_at DESC);

-- updated_at trigger (set_updated_at exists from migration 001)
DROP TRIGGER IF EXISTS trg_whatsapp_sessions_updated_at ON whatsapp_sessions;
CREATE TRIGGER trg_whatsapp_sessions_updated_at
BEFORE UPDATE ON whatsapp_sessions
FOR EACH ROW EXECUTE FUNCTION set_updated_at();

COMMIT;