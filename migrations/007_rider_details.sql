-- migrations/007_rider_details.sql
-- Rider profile details: number plate, driver's license, vehicle type, etc.
-- All columns are nullable — riders can exist without details initially;
-- admin fills them in via the edit modal.
-- license_image_url is a text URL for now — real upload deferred (same as B6 proof photo).

ALTER TABLE riders ADD COLUMN IF NOT EXISTS number_plate       VARCHAR(32);
ALTER TABLE riders ADD COLUMN IF NOT EXISTS license_number     VARCHAR(64);
ALTER TABLE riders ADD COLUMN IF NOT EXISTS license_expiry     DATE;
ALTER TABLE riders ADD COLUMN IF NOT EXISTS license_image_url  TEXT;
ALTER TABLE riders ADD COLUMN IF NOT EXISTS vehicle_type       VARCHAR(32);
ALTER TABLE riders ADD COLUMN IF NOT EXISTS address            TEXT;
ALTER TABLE riders ADD COLUMN IF NOT EXISTS notes              TEXT;