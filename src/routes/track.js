// src/routes/track.js
const express = require('express');
const { z } = require('zod');
const pool = require('../db/pool');
const { requireAdmin } = require('../middleware/requireAdmin');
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

// Admin: list latest orders with rider info and status.
// Unions legacy `orders` (not yet migrated) + new-model `vendor_orders` (Phase B+).
router.get('/list-orders', async (req, res) => {
  try {
    const result = await pool.query(
      `WITH combined AS (
         -- Legacy orders not yet migrated into vendor_orders
         SELECT o.order_number,
                o.status,
                o.pickup_address,
                o.delivery_address,
                o.customer_phone,
                NULL::text AS customer_name,
                o.rider_id,
                o.rider_name,
                o.rider_lat,
                o.rider_lng,
                o.created_at,
                o.assignment_status,
                NULL::text AS vendor_name,
                NULL::text AS vendor_address,
                NULL::double precision AS vendor_lat,
                NULL::double precision AS vendor_lng,
                NULL::text AS vendor_status,
                NULL::text AS cancellation_reason,
                NULL::text AS cancellation_code,
                NULL::text AS cancelled_by,
                NULL::timestamptz AS cancelled_at,
                'legacy'::text AS source
         FROM orders o
         WHERE o.legacy_migrated = FALSE

         UNION ALL

         -- New model (Phase B+) - one row per vendor_order
         SELECT vo.order_number,
                COALESCE(vo.dispatch_status, 'unassigned') AS status,
                og.pickup_address,
                og.delivery_address,
                og.customer_phone,
                og.customer_name,
                vo.rider_id,
                vo.rider_name,
                vo.rider_lat,
                vo.rider_lng,
                vo.created_at,
                vo.assignment_status,
                v.name AS vendor_name,
                v.address AS vendor_address,
                v.lat AS vendor_lat,
                v.lng AS vendor_lng,
                vo.vendor_status,
                vo.cancellation_reason,
                vo.cancellation_code,
                vo.cancelled_by,
                vo.cancelled_at,
                'new'::text AS source
         FROM vendor_orders vo
         JOIN order_groups og ON og.id = vo.order_group_id
         JOIN vendors v ON v.id = vo.vendor_id
       )
       SELECT * FROM combined
       ORDER BY created_at DESC
       LIMIT 50`
    );
    res.json({ orders: result.rows });
  } catch (err) {
    console.error('List orders error:', err.message);
    res.status(500).json({ error: 'Could not load orders' });
  }
});

// Admin: generate signed tracking URL for WhatsApp sharing
router.get('/sign/:orderNumber', requireAdmin, (req, res) => {
  const { orderNumber } = req.params;
  const sig = signTrackingToken(orderNumber);
  const baseUrl = process.env.BASE_URL || 'https://yegg-backend-production.up.railway.app';
  const trackUrl = `${baseUrl}/track-map.html?order=${encodeURIComponent(orderNumber)}&sig=${sig}`;
  res.json({ trackUrl, sig });
});

// GET /track/:orderNumber?sig=<32-char>
// Tries new model first, falls back to legacy orders.
router.get('/:orderNumber', async (req, res) => {
  const { orderNumber } = req.params;
  const parsed = trackQuerySchema.safeParse(req.query);

  if (!parsed.success) {
    return res.status(400).json({ error: 'Invalid tracking link' });
  }

  if (!verifyTrackingToken(orderNumber, parsed.data.sig)) {
    return res.status(403).json({ error: 'Invalid tracking signature' });
  }

  try {
    // ---- Try new-model vendor_orders first ----
    const { rows: newRows } = await pool.query(
      `SELECT vo.*,
              og.pickup_address, og.delivery_address,
              og.pickup_lat, og.pickup_lng,
              og.delivery_lat, og.delivery_lng,
              og.customer_phone, og.customer_name, og.order_group_number,
              v.name AS vendor_name,
              v.address AS vendor_address,
              v.lat AS vendor_lat,
              v.lng AS vendor_lng
       FROM vendor_orders vo
       JOIN order_groups og ON og.id = vo.order_group_id
       JOIN vendors v ON v.id = vo.vendor_id
       WHERE vo.order_number = $1`,
      [orderNumber]
    );

    if (newRows[0]) {
      const vo = newRows[0];
      const { rows: items } = await pool.query(
        `SELECT product_name, quantity, unit_price_minor, line_total_minor
         FROM order_items WHERE vendor_order_id = $1`,
        [vo.id]
      );
      const newEvents = await getTrackingEvents(orderNumber);
      return res.json({
        orderNumber: vo.order_number,
        status: vo.dispatch_status,
        pickupAddress: vo.pickup_address,
        deliveryAddress: vo.delivery_address,
        pickupLat: vo.pickup_lat,
        pickupLng: vo.pickup_lng,
        deliveryLat: vo.delivery_lat,
        deliveryLng: vo.delivery_lng,
        riderLat: vo.rider_lat,
        riderLng: vo.rider_lng,
        riderName: vo.rider_name,
        riderPhone: vo.rider_phone,
        createdAt: vo.created_at,
        source: 'new',
        vendor_status: vo.vendor_status,
        dispatch_status: vo.dispatch_status,
        customer_name: vo.customer_name,
        customer_phone: vo.customer_phone,
        vendor_name: vo.vendor_name,
        vendor_address: vo.vendor_address,
        vendor_lat: vo.vendor_lat,
        vendor_lng: vo.vendor_lng,
        cancellation_reason: vo.cancellation_reason,
        cancellation_code: vo.cancellation_code,
        cancelled_by: vo.cancelled_by,
        cancelled_at: vo.cancelled_at,
        items: items.map((i) => ({
          name: i.product_name,
          quantity: i.quantity,
          unitPriceMinor: i.unit_price_minor,
          lineTotalMinor: i.line_total_minor,
        })),
        events: newEvents.map((e) => ({
          status: e.status,
          location: e.location,
          note: e.note,
          time: e.created_at,
        })),
      });
    }

    // ---- Fallback to legacy orders ----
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
      source: 'legacy',
      customer_phone: order.customer_phone,
      events: events.map((e) => ({
        status: e.status,
        location: e.location,
        note: e.note,
        time: e.created_at,
      })),
    });
  } catch (err) {
    console.error('Track get error:', err.message);
    res.status(500).json({ error: 'Could not load tracking' });
  }
});

module.exports = router;