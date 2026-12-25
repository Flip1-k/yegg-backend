// src/routes/auth.js
const express = require('express');
const { z } = require('zod');
const pool = require('../db/pool');
const {
  signToken, findUserByPhone, verifyPassword, createUser, normalizePhone,
} = require('../services/authService');

const router = express.Router();

const phoneSchema = z.string().min(7).max(20);

const registerSchema = z.object({
  role: z.enum(['customer', 'vendor', 'rider', 'admin']).default('customer'),
  full_name: z.string().min(2).max(120),
  phone: phoneSchema,
  email: z.string().email().optional().nullable(),
  password: z.string().min(6).max(200).optional(),
});

const loginSchema = z.object({
  phone: phoneSchema,
  password: z.string().min(1),
  role: z.enum(['customer', 'vendor', 'rider', 'admin']).optional(),
});

function publicUser(u) {
  return {
    id: u.id, role: u.role, full_name: u.full_name,
    phone: u.phone, email: u.email, is_active: u.is_active,
  };
}

// POST /auth/register
router.post('/register', async (req, res, next) => {
  try {
    const parsed = registerSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid body', details: parsed.error.flatten() });
    }
    const { role, full_name, phone, email, password } = parsed.data;

    // admin registration is not allowed via public endpoint
    if (role === 'admin') return res.status(403).json({ error: 'Admin registration disabled' });

    const existing = await findUserByPhone(phone);
    if (existing) return res.status(409).json({ error: 'Phone already registered' });

    const user = await createUser({ role, full_name, phone, email, password });

    // If vendor/rider, create the domain row too (so existing flows still work)
    if (role === 'vendor') {
      await pool.query(
        `INSERT INTO vendors (name, slug, phone, password_hash, active, user_id)
         VALUES ($1, $2, $3, $4, TRUE, $5)`,
        [
          full_name,
          full_name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') + '-' + Date.now().toString(36),
          user.phone,
          user.password_hash,
          user.id,
        ]
      );
    } else if (role === 'rider') {
      await pool.query(
        `INSERT INTO riders (name, phone, pin_hash, active, user_id)
         VALUES ($1, $2, $3, TRUE, $4)`,
        [full_name, user.phone, user.password_hash, user.id]
      );
    }

    return res.status(201).json({ user: publicUser(user), token: signToken(user) });
  } catch (err) { next(err); }
});

// POST /auth/login
router.post('/login', async (req, res, next) => {
  try {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid body', details: parsed.error.flatten() });
    }
    const { phone, password, role } = parsed.data;

    const user = await findUserByPhone(phone, role);
    if (!user || !user.is_active) return res.status(401).json({ error: 'Invalid credentials' });

    const ok = await verifyPassword(user, password);
    if (!ok) return res.status(401).json({ error: 'Invalid credentials' });

    return res.json({ user: publicUser(user), token: signToken(user) });
  } catch (err) { next(err); }
});

// GET /auth/me  (works with any role token)
router.get('/me', async (req, res, next) => {
  try {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) return res.status(401).json({ error: 'Missing token' });

    const jwt = require('jsonwebtoken');
    const { jwtSecret: JWT_SECRET } = require('../config/env');
    let payload;
    try { payload = jwt.verify(token, JWT_SECRET); }
    catch { return res.status(401).json({ error: 'Invalid token' }); }

    const { rows } = await pool.query('SELECT * FROM users WHERE id = $1', [payload.sub]);
    if (!rows[0]) return res.status(404).json({ error: 'User not found' });

    return res.json({ user: publicUser(rows[0]) });
  } catch (err) { next(err); }
});

module.exports = router;