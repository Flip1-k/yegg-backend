// src/routes/checkout.js
const express = require('express');
const { z } = require('zod');
const pool = require('../db/pool');
const { optionalCustomerAuth } = require('../middleware/optionalCustomerAuth');
const { idempotency } = require('../middleware/idempotency');
const { performCheckout } = require('../services/checkoutService');
const { getIO } = require('../socket');
const { normalizePhone } = require('../services/authService');

const router = express.Router();

const checkoutSchema = z.object({
  cart_id: z.string().uuid().optional(),
  delivery_address_id: z.number().int().positive().optional(),
  delivery_address: z.string().min(2).max(500).optional(),
  delivery_lat: z.number().min(-90).max(90).nullable().optional(),
  delivery_lng: z.number().min(-180).max(180).nullable().optional(),
  delivery_zone_id: z.number().int().positive().optional(),
  customer_name: z.string().min(1).max(120).optional().nullable().or(z.literal('')),
  customer_phone: z.string().min(6).max(32).optional(),
  pickup_address: z.string().min(2).max(500).optional(),
  pickup_lat: z.number().min(-90).max(90).nullable().optional(),
  pickup_lng: z.number().min(-180).max(180).nullable().optional(),
  notes: z.string().max(500).optional(),
  idempotency_key: z.string().min(8).max(128).optional(),
});

router.post('/', optionalCustomerAuth, idempotency('checkout'), async (req, res) => {
  const parsed = checkoutSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Invalid body', details: parsed.error.flatten() });
  }
  const body = parsed.data;
  const { userId, guestToken } = req.customer;

  try {
    // 1) Resolve cart
    let cart;
    if (body.cart_id) {
      const { rows } = await pool.query('SELECT * FROM carts WHERE id = $1', [body.cart_id]);
      cart = rows[0];
    } else if (userId) {
      const { rows } = await pool.query('SELECT * FROM carts WHERE user_id = $1 LIMIT 1', [userId]);
      cart = rows[0];
    } else if (guestToken) {
      const { rows } = await pool.query('SELECT * FROM carts WHERE guest_token = $1 LIMIT 1', [guestToken]);
      cart = rows[0];
    }

    if (!cart) return res.status(400).json({ error: 'Cart not found or empty' });
    if (cart.user_id && cart.user_id !== userId) return res.status(403).json({ error: 'Cart does not belong to you' });
    if (!cart.user_id && cart.guest_token && cart.guest_token !== guestToken) return res.status(403).json({ error: 'Guest cart mismatch' });

    // 2) Load cart items
    const { rows: items } = await pool.query(
      'SELECT product_id, quantity FROM cart_items WHERE cart_id = $1',
      [cart.id]
    );
    if (!items.length) return res.status(400).json({ error: 'Cart is empty' });

    // 3) Delivery address resolution
    let deliveryAddress = body.delivery_address || null;
    let deliveryLat = body.delivery_lat ?? null;
    let deliveryLng = body.delivery_lng ?? null;
    if (body.delivery_address_id) {
      const { rows } = await pool.query(
        'SELECT * FROM customer_addresses WHERE id = $1 AND user_id = $2',
        [body.delivery_address_id, userId]
      );
      if (!rows[0]) return res.status(404).json({ error: 'Delivery address not found' });
      deliveryAddress = rows[0].full_address;
      deliveryLat = rows[0].lat ?? deliveryLat;
      deliveryLng = rows[0].lng ?? deliveryLng;
    }
    if (!deliveryAddress) return res.status(400).json({ error: 'delivery_address or delivery_address_id required' });

    // 4) Delivery fee from zone
    let deliveryFeeMinor = 0;
    if (body.delivery_zone_id) {
      const { rows } = await pool.query(
        'SELECT fee_minor FROM delivery_zones WHERE id = $1 AND is_active = TRUE',
        [body.delivery_zone_id]
      );
      if (rows[0]) deliveryFeeMinor = rows[0].fee_minor;
    }

    // 5) Buyer phone — normalize to E.164
    let customerPhone = body.customer_phone ? normalizePhone(body.customer_phone) : null;
    if (!customerPhone && userId) {
      const { rows } = await pool.query('SELECT phone FROM users WHERE id = $1', [userId]);
      customerPhone = rows[0]?.phone || null;
    }
    if (!customerPhone) customerPhone = guestToken || 'unknown';

    // 5b) Buyer name — optional; blank becomes null
    const customerName = body.customer_name && body.customer_name.trim()
      ? body.customer_name.trim()
      : null;

    // 6) Run checkout in one transaction
    // pickupAddress stays null — checkoutService derives it from the vendor(s)
    // for single-vendor carts (falls back to 'Multi-vendor pickup' for multi-vendor).
    const result = await performCheckout({
      source: 'web',
      userId,
      guestToken,
      customerPhone,
      customerName,
      items,
      deliveryAddress,
      deliveryLat,
      deliveryLng,
      deliveryFeeMinor,
      deliveryZoneId: body.delivery_zone_id || null,
      pickupAddress: body.pickup_address || null,
      pickupLat: body.pickup_lat ?? null,
      pickupLng: body.pickup_lng ?? null,
      notes: body.notes || null,
      idempotencyKey: body.idempotency_key || req.get('Idempotency-Key') || null,
    });

    // 7) Clear cart
    await pool.query('DELETE FROM cart_items WHERE cart_id = $1', [cart.id]);

    // 8) Socket notify admin_room
    try {
      const io = getIO();
      if (io) {
        io.to('admin_room').emit('new_order_group', {
          order_group_id: result.order_group.id,
          order_group_number: result.order_group.order_group_number,
          total_minor: result.total_minor,
          vendor_orders: result.vendor_orders,
        });
      }
    } catch (_) {}

    res.status(201).json({
      order_group_id: result.order_group.id,
      order_group_number: result.order_group.order_group_number,
      subtotal_minor: result.subtotal_minor,
      delivery_fee_minor: result.delivery_fee_minor,
      total_minor: result.total_minor,
      currency: result.currency,
      delivery_otp: result.delivery_otp,
      customer_name: result.order_group.customer_name,
      customer_phone: result.order_group.customer_phone,
      vendor_orders: result.vendor_orders,
    });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('checkout error:', err.message);
    res.status(500).json({ error: 'Could not complete checkout: ' + err.message });
  }
});

module.exports = router;