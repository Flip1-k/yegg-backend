// src/services/settingsService.js
// In-memory-cached access to platform_settings.
// 30s TTL so checkout doesn't hit the DB on every order; setSetting busts the cache immediately.

const pool = require('../db/pool');

const TTL_MS = 30 * 1000;
let cache = { data: null, expiresAt: 0 };

const KNOWN_KEYS = {
  default_commission_bps:          { type: 'int',  min: 0, max: 10000 },
  delivery_fee_platform_share_bps: { type: 'int',  min: 0, max: 10000 },
  cod_enabled:                     { type: 'bool' },
  dispute_window_hours:            { type: 'int',  min: 0, max: 168 },
};

function validate(key, value) {
  const spec = KNOWN_KEYS[key];
  if (!spec) return `Unknown setting: ${key}`;
  if (spec.type === 'int') {
    const n = Number(value);
    if (!Number.isInteger(n)) return `${key} must be an integer`;
    if (n < spec.min || n > spec.max) return `${key} must be between ${spec.min} and ${spec.max}`;
    return null;
  }
  if (spec.type === 'bool') {
    if (value !== 'true' && value !== 'false' && value !== true && value !== false) {
      return `${key} must be "true" or "false"`;
    }
    return null;
  }
  return null;
}

async function getAllSettings() {
  if (cache.data && Date.now() < cache.expiresAt) return cache.data;
  const { rows } = await pool.query('SELECT key, value FROM platform_settings');
  cache = {
    data: Object.fromEntries(rows.map(r => [r.key, r.value])),
    expiresAt: Date.now() + TTL_MS,
  };
  return cache.data;
}

async function getSetting(key, fallback = null) {
  const all = await getAllSettings();
  return all[key] !== undefined ? all[key] : fallback;
}

async function setSetting(key, value, adminId = null) {
  const err = validate(key, value);
  if (err) throw Object.assign(new Error(err), { status: 400 });
  const strValue = (value === true || value === 'true') ? 'true'
                 : (value === false || value === 'false') ? 'false'
                 : String(value);
  await pool.query(
    `INSERT INTO platform_settings (key, value, updated_by, updated_at)
     VALUES ($1, $2, $3, NOW())
     ON CONFLICT (key) DO UPDATE
       SET value = EXCLUDED.value,
           updated_by = EXCLUDED.updated_by,
           updated_at = NOW()`,
    [key, strValue, adminId]
  );
  cache.data = null;
  return { key, value: strValue };
}

async function setSettingsBulk(obj, adminId = null) {
  const out = [];
  for (const [k, v] of Object.entries(obj)) {
    out.push(await setSetting(k, v, adminId));
  }
  return out;
}

module.exports = { getAllSettings, getSetting, setSetting, setSettingsBulk, KNOWN_KEYS };