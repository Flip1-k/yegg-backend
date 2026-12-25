// src/utils/money.js

// Convert GMD "major" (numeric, e.g. 650.00) -> integer bututs (65000).
// Rounds to nearest butut. Rejects NaN/negative by default.
function toMinor(major, { allowNegative = false } = {}) {
  const n = Number(major);
  if (!Number.isFinite(n)) throw new Error('Invalid money amount');
  if (!allowNegative && n < 0) throw new Error('Money amount cannot be negative');
  return Math.round(n * 100);
}

// Integer bututs -> GMD major number (2 decimals). For display only.
function toMajor(minor) {
  const n = Number(minor);
  if (!Number.isInteger(n)) throw new Error('Money minor must be integer');
  return n / 100;
}

// Format bututs -> "1,234.50 GMD" string for UI
function formatMinor(minor, currency = 'GMD') {
  const n = Number(minor);
  if (!Number.isInteger(n)) throw new Error('Money minor must be integer');
  const major = (n / 100).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${major} ${currency}`;
}

// Line total = unit_price_minor * qty, integer math
function lineTotalMinor(unitPriceMinor, quantity) {
  if (!Number.isInteger(unitPriceMinor) || !Number.isInteger(quantity)) {
    throw new Error('lineTotalMinor requires integers');
  }
  return unitPriceMinor * quantity;
}

module.exports = { toMinor, toMajor, formatMinor, lineTotalMinor };