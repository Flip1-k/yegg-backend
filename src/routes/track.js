const express = require('express');
const { z } = require('zod');
const pool = require('../db/pool');
const {
  verifyTrackingToken,
  signTrackingToken,
  getOrderByNumber,
  getTrackingEvents,
} = require('../services/orderService');

const router = express.Router();

const trackQuerySchema = z.object({
  sig: z.string().length(32),
});

// Admin: list latest orders with rider info and status
router.get('/list-orders', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT order_number, status, pickup_address, delivery_address,
              customer_phone, rider_id, rider_name, rider_lat, rider_lng, created_at
       FROM orders
       ORDER BY created_at DESC
       LIMIT 25`
    );
    res.json({ orders: result.rows });
  } catch (err) {
    console.error('List orders error:', err.message);
    res.status(500).json({ error: 'Could not load orders' });
  }
});

// Admin: generate signed tracking URL for WhatsApp sharing
router.get('/sign/:orderNumber', (req, res) => {
  const key = req.get('X-Admin-Key') || req.query.key;
  const adminKey = process.env.ADMIN_KEY || 'yegg_admin_2026';
  if (!key || key !== adminKey) {
    return res.status(403).json({ error: 'Admin key required' });
  }
  const { orderNumber } = req.params;
  const sig = signTrackingToken(orderNumber);
  const baseUrl = process.env.BASE_URL || 'https://yegg-backend-production.up.railway.app';
  const trackUrl = `${baseUrl}/track-map.html?order=${encodeURIComponent(orderNumber)}&sig=${sig}`;
  res.json({ trackUrl, sig });
});

// GET /track/:orderNumber?sig=<32-char>
router.get('/:orderNumber', async (req, res) => {
  const { orderNumber } = req.params;
  const parsed = trackQuerySchema.safeParse(req.query);

  if (!parsed.success) {
    return res.status(400).json({ error: 'Invalid tracking link' });
  }

  if (!verifyTrackingToken(orderNumber, parsed.data.sig)) {
    return res.status(403).json({ error: 'Invalid tracking signature' });
  }

  const order = await getOrderByNumber(orderNumber);
  if (!order) {
    return res.status(404).json({ error: 'Order not found' });
  }

  const events = await getTrackingEvents(orderNumber);

  res.json({
    orderNumber: order.order_number,
    status: order.status,
    pickupAddress: order.pickup_address,
    deliveryAddress: order.delivery_address,
    pickupLat: order.pickup_lat,
    pickupLng: order.pickup_lng,
    deliveryLat: order.delivery_lat,
    deliveryLng: order.delivery_lng,
    riderLat: order.rider_lat,
    riderLng: order.rider_lng,
    riderName: order.rider_name,
    riderPhone: order.rider_phone,
    createdAt: order.created_at,
    events: events.map((e) => ({
      status: e.status,
      location: e.location,
      note: e.note,
      time: e.created_at,
    })),
  });
});

module.exports = router;