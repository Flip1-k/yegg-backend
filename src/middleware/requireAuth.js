// src/middleware/requireAuth.js
const jwt = require('jsonwebtoken');
const { jwtSecret: JWT_SECRET } = require('../config/env');

function requireAuth(roles) {
  const allowed = roles ? (Array.isArray(roles) ? roles : [roles]) : null;
  return function (req, res, next) {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) return res.status(401).json({ error: 'Missing token' });

    let payload;
    try { payload = jwt.verify(token, JWT_SECRET); }
    catch { return res.status(401).json({ error: 'Invalid token' }); }

    if (allowed && !allowed.includes(payload.role)) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    req.user = payload; // { sub, role, phone }
    next();
  };
}

module.exports = { requireAuth };