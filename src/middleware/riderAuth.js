const jwt = require('jsonwebtoken');
const { jwtSecret } = require('../config/env');

function requireRiderAuth(req, res, next) {
  const header = req.get('Authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;

  if (!token) {
    return res.status(401).json({ error: 'Missing rider auth token' });
  }

  try {
    const payload = jwt.verify(token, jwtSecret);
    if (payload.role !== 'rider') {
      return res.status(403).json({ error: 'Not a rider token' });
    }
    req.rider = { id: payload.riderId, name: payload.name, phone: payload.phone };
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired rider token' });
  }
}

module.exports = { requireRiderAuth };