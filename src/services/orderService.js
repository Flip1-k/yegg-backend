const crypto = require('crypto');
const pool = require('../db/pool');
const { trackingSecret } = require('../config/env');

function generateOrderNumber() {
  const random = crypto.randomBytes(16).toString('hex');
  const ts = Date.now().toString(36);
  return `YEG-${random}-${ts}`;
}

function signTrackingToken(orderNumber) {
  return crypto
    .createHmac('sha256', trackingSecret)
    .update(orderNumber)
    .digest('hex')
    .slice(0, 32);
}

function verifyTrackingToken(orderNumber, sig) {
  const expected = signTrackingToken(orderNumber);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

async function createOrder({ customerPhone, pickupAddress, deliveryAddress, description }) {
  const orderNumber = generateOrderNumber();
  const result = await pool.query(
    `INSERT INTO orders (order_number, customer_phone, pickup_address, delivery_address, description, status, created_at)
     VALUES ($1, $2, $3, $4, $5, 'pending', NOW())
     RETURNING id, order_number`,
    [orderNumber, customerPhone, pickupAddress, deliveryAddress, description]
  );
  return result.rows[0];
}

async function getOrderByNumber(orderNumber) {
  const result = await pool.query(
    `SELECT order_number, status, pickup_address, delivery_address, description, created_at, updated_at
     FROM orders WHERE order_number = $1`,
    [orderNumber]
  );
  return result.rows[0] || null;
}

async function getTrackingEvents(orderNumber) {
  const result = await pool.query(
    `SELECT status, location, note, created_at
     FROM tracking_events WHERE order_number = $1 ORDER BY created_at ASC`,
    [orderNumber]
  );
  return result.rows;
}

module.exports = {
  generateOrderNumber,
  signTrackingToken,
  verifyTrackingToken,
  createOrder,
  getOrderByNumber,
  getTrackingEvents,
};