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

async function createOrder({
  customerPhone,
  pickupAddress,
  deliveryAddress,
  description,
  pickupLat = null,
  pickupLng = null,
  deliveryLat = null,
  deliveryLng = null,
  vendorId = null,
  orderSource = 'whatsapp',
  totalAmount = 0,
}) {
  const orderNumber = generateOrderNumber();

  const result = await pool.query(
    `INSERT INTO orders (
      order_number, customer_phone, pickup_address, delivery_address, description, status,
      pickup_lat, pickup_lng, delivery_lat, delivery_lng,
      vendor_id, order_source, total_amount, created_at
    )
     VALUES ($1, $2, $3, $4, $5, 'pending', $6, $7, $8, $9, $10, $11, $12, NOW())
     RETURNING *`,
    [
      orderNumber,
      customerPhone,
      pickupAddress,
      deliveryAddress,
      description,
      pickupLat,
      pickupLng,
      deliveryLat,
      deliveryLng,
      vendorId,
      orderSource,
      totalAmount,
    ]
  );

  const order = result.rows[0];
  await addTrackingEvent(orderNumber, 'pending', pickupAddress, 'Order received');
  return order;
}

async function getOrderByNumber(orderNumber) {
  const result = await pool.query(
    `SELECT * FROM orders WHERE order_number = $1`,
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

async function addTrackingEvent(orderNumber, status, location, note) {
  await pool.query(
    `INSERT INTO tracking_events (order_number, status, location, note, created_at)
     VALUES ($1, $2, $3, $4, NOW())`,
    [orderNumber, status, location, note]
  );
  await pool.query(
    `UPDATE orders SET status = $1, updated_at = NOW() WHERE order_number = $2`,
    [status, orderNumber]
  );
}

async function updateRiderLocation(orderNumber, lat, lng, riderName = null) {
  await pool.query(
    `UPDATE orders
     SET rider_lat = $1, rider_lng = $2,
         rider_name = COALESCE($3, rider_name),
         updated_at = NOW()
     WHERE order_number = $4`,
    [lat, lng, riderName, orderNumber]
  );
}

async function assignRider(orderNumber, riderName, riderPhone, riderId = null) {
  await pool.query(
    `UPDATE orders
     SET rider_name = $1,
         rider_phone = $2,
         rider_id = COALESCE($3, rider_id),
         updated_at = NOW()
     WHERE order_number = $4`,
    [riderName, riderPhone, riderId, orderNumber]
  );
}

module.exports = {
  generateOrderNumber,
  signTrackingToken,
  verifyTrackingToken,
  createOrder,
  getOrderByNumber,
  getTrackingEvents,
  addTrackingEvent,
  updateRiderLocation,
  assignRider,
};