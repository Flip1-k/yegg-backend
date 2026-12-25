// src/services/authService.js
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const pool = require('../db/pool');
const { jwtSecret: JWT_SECRET } = require('../config/env');

const JWT_EXPIRES = '7d';

function signToken(user) {
  return jwt.sign(
    { sub: user.id, role: user.role, phone: user.phone },
    JWT_SECRET,
    { expiresIn: JWT_EXPIRES }
  );
}

function normalizePhone(raw) {
  if (!raw) return raw;
  const digits = String(raw).replace(/\D/g, '');
  if (String(raw).startsWith('+')) return '+' + digits;
  if (digits.startsWith('220')) return '+' + digits;
  return '+220' + digits;
}

async function findUserByPhone(phone, role) {
  const p = normalizePhone(phone);
  const q = role
    ? 'SELECT * FROM users WHERE phone = $1 AND role = $2'
    : 'SELECT * FROM users WHERE phone = $1';
  const { rows } = await pool.query(q, role ? [p, role] : [p]);
  return rows[0] || null;
}

async function verifyPassword(user, password) {
  if (!user || !user.password_hash) return false;
  return bcrypt.compare(String(password), user.password_hash);
}

async function createUser({ role, full_name, phone, email, password }) {
  const p = normalizePhone(phone);
  const hash = password ? await bcrypt.hash(String(password), 10) : null;
  const { rows } = await pool.query(
    `INSERT INTO users (role, full_name, phone, email, password_hash)
     VALUES ($1,$2,$3,$4,$5) RETURNING *`,
    [role, full_name, p, email || null, hash]
  );
  return rows[0];
}

module.exports = {
  signToken,
  normalizePhone,
  findUserByPhone,
  verifyPassword,
  createUser,
};