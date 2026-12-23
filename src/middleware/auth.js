const jwt = require('jsonwebtoken');
const { jwtSecret } = require('../config/env');

function requireVendorAuth(req, res, next) {
  const header = req.get('Authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;

  if (!token) {
    return res.status(401).json({ error: 'Missing auth token' });
  }

  try {
    const payload = jwt.verify(token, jwtSecret);
    if (payload.role !== 'vendor') {
      return res.status(403).json({ error: 'Not a vendor token' });
    }
    req.vendor = { id: payload.vendorId, slug: payload.slug };
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

module.exports = { requireVendorAuth };