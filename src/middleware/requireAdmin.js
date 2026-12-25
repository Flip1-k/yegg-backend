// src/middleware/requireAdmin.js
const jwt = require('jsonwebtoken');
const { jwtSecret: JWT_SECRET } = require('../config/env');

// Accepts EITHER:
//   - X-Admin-Key header (or ?key= query) matching ADMIN_KEY env
//   - Authorization: Bearer <admin JWT>
// Sets req.admin = { via: 'key' } or { via: 'jwt', userId, phone }
function requireAdmin(req, res, next) {
  // 1) API key path (legacy, kept for cutover)
  const key = req.get('X-Admin-Key') || req.query.key;
  const adminKey = process.env.ADMIN_KEY || 'yegg_admin_2026';
  if (key && key === adminKey) {
    req.admin = { via: 'key' };
    return next();
  }

  // 2) JWT path
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (token) {
    try {
      const payload = jwt.verify(token, JWT_SECRET);
      if (payload.role === 'admin') {
        req.admin = { via: 'jwt', userId: payload.sub, phone: payload.phone };
        return next();
      }
    } catch (_) { /* fall through to 403 */ }
  }

  return res.status(403).json({ error: 'Admin key or admin token required' });
}

module.exports = { requireAdmin };