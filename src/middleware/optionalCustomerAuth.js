// src/middleware/optionalCustomerAuth.js
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { jwtSecret: JWT_SECRET } = require('../config/env');

const GUEST_COOKIE = 'yegg_cart_token';
const COOKIE_MAX_AGE_MS = 1000 * 60 * 60 * 24 * 30; // 30 days

// Reads a cookie value by name from req.headers.cookie
function readCookie(req, name) {
  const header = req.headers.cookie || '';
  const parts = header.split(';').map(s => s.trim());
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq) === name) {
      return decodeURIComponent(part.slice(eq + 1));
    }
  }
  return null;
}

function setGuestCookie(res, token) {
  res.setHeader(
    'Set-Cookie',
    `${GUEST_COOKIE}=${encodeURIComponent(token)}; Max-Age=${Math.floor(COOKIE_MAX_AGE_MS / 1000)}; Path=/; HttpOnly; SameSite=Lax`
  );
}

// Resolves req.customer = { userId, guestToken } — either can be null.
// If a logged-in customer has a guest token, the caller may merge the guest cart (see cart.js).
function optionalCustomerAuth(req, res, next) {
  let userId = null;

  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (token) {
    try {
      const payload = jwt.verify(token, JWT_SECRET);
      if (payload.role === 'customer') userId = payload.sub;
    } catch (_) { /* ignore bad token — fall through to guest */ }
  }

  let guestToken = readCookie(req, GUEST_COOKIE);
  if (!guestToken) {
    guestToken = crypto.randomBytes(18).toString('hex');
    setGuestCookie(res, guestToken);
  }

  req.customer = { userId, guestToken };
  next();
}

module.exports = { optionalCustomerAuth, GUEST_COOKIE };