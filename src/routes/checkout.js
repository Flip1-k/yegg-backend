// src/routes/checkout.js
const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { z } = require('zod');
const pool = require('../db/pool');
const { optionalCustomerAuth } = require('../middleware/optionalCustomerAuth');
const { idempotency } = require('../middleware/idempotency');
const { toMinor } = require('../utils/money');
const { getIO } = require('../socket');

const router = express.Router();

function genOtp() {
  return String(crypto.randomInt(1000, 10000));
}

function genOrderNumber() {
  return 'YEG-' + crypto.randomBytes(16).toString('hex');
}

const checkoutSchema = z.object({
  cart_id: z.string().uuid().optional(),
  delivery_address_id: z.number().int().positive().optional(),
  delivery_address: z.string().min(2).max(500).optional(),
  delivery_lat: z.number().nullable().optional(),
  delivery_lng: z.number().nullable().optional(),
  delivery_zone_id: z.number().int().positive().optional(),
  customer_phone: z.string().min(6).max(32).optional(),
  pickup_address: z.string().min(2).max(500).optional(),
  pickup_lat: z.number().nullable().optional(),
  pickup_lng: z.number().nullable().optional(),
  notes: z.string().max(500).optional(),
  idempotency_key: z.string().min(8).max(128).optional(),
});

// POST /checkout
router.post('/', optionalCustomerAuth, idempotency('checkout'), async (req, res) => {
  const parsed = checkoutSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Invalid body', details: parsed.error.flatten() });
  }
  const body = parsed.data;
  const { userId, guestToken } = req.customer;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // 1) Resolve cart
    let cart;
    if (body.cart_id) {
      const { rows } = await client.query(
        'SELECT * FROM carts WHERE id = $1 FOR UPDATE',
        [body.cart_id]
      );
      cart = rows[0];
    } else if (userId) {
      const { rows } = await client.query(
        'SELECT * FROM carts WHERE user_id = $1 FOR UPDATE LIMIT 1',
        [userId]
      );
      cart = rows[0];
    } else if (guestToken) {
      const { rows } = await client.query(
        'SELECT * FROM carts WHERE guest_token = $1 FOR UPDATE LIMIT 1',
        [guestToken]
      );
      cart = rows[0];
    }

    if (!cart) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Cart not found or empty' });
    }
    if (cart.user_id && cart.user_id !== userId) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'Cart does not belong to you' });
    }
    if (!cart.user_id && cart.guest_token && cart.guest_token !== guestToken) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'Guest cart mismatch' });
    }

    // 2) Lock cart items + products
    const { rows: items } = await client.query(
      `SELECT ci.*, p.vendor_id AS p_vendor_id, p.name AS p_name,
              p.price, p.price_minor, p.available, p.stock_qty,
              v.active AS v_active, v.commission_bps AS v_bps, v.name AS v_name
       FROM cart_items ci
       JOIN products p ON p.id = ci.product_id
       JOIN vendors  v ON v.id = p.vendor_id
       WHERE ci.cart_id = $1
       FOR UPDATE OF p`,
      [cart.id]
    );

    if (!items.length) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Cart is empty' });
    }

    // 3) Validate availability + stock + compute per-vendor totals
    const perVendor = new Map();
    for (const it of items) {
      if (!it.v_active) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `Vendor is not active: ${it.v_name}` });
      }
      if (!it.available) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `Product unavailable: ${it.p_name}` });
      }
      if (it.stock_qty < it.quantity) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `Insufficient stock for ${it.p_name} (have ${it.stock_qty})` });
      }
      const unitMinor = it.price_minor > 0 ? it.price_minor : toMinor(it.price || 0);
      const lineMinor = unitMinor * it.quantity;

      if (!perVendor.has(it.vendor_id)) {
        perVendor.set(it.vendor_id, {
          vendor_id: it.vendor_id,
          commission_bps: it.v_bps || 0,
          subtotal_minor: 0,
          items: [],
        });
      }
      const v = perVendor.get(it.vendor_id);
      v.subtotal_minor += lineMinor;
      v.items.push({ ...it, unit_minor: unitMinor, line_minor: lineMinor });
    }

    // 4) Resolve delivery address + fee
    let deliveryAddress = body.delivery_address || null;
    let deliveryLat = body.delivery_lat ?? null;
    let deliveryLng = body.delivery_lng ?? null;
    if (body.delivery_address_id) {
      const { rows } = await client.query(
        'SELECT * FROM customer_addresses WHERE id = $1 AND user_id = $2',
        [body.delivery_address_id, userId]
      );
      if (!rows[0]) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Delivery address not found' });
      }
      deliveryAddress = rows[0].full_address;
      deliveryLat = rows[0].lat ?? deliveryLat;
      deliveryLng = rows[0].lng ?? deliveryLng;
    }
    if (!deliveryAddress) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'delivery_address or delivery_address_id required' });
    }

    let deliveryFeeMinor = 0;
    if (body.delivery_zone_id) {
      const { rows } = await client.query(
        'SELECT fee_minor FROM delivery_zones WHERE id = $1 AND is_active = TRUE',
        [body.delivery_zone_id]
      );
      if (rows[0]) deliveryFeeMinor = rows[0].fee_minor;
    }

    // 5) Buyer phone
    let customerPhone = body.customer_phone || null;
    if (!customerPhone && userId) {
      const { rows } = await client.query('SELECT phone FROM users WHERE id = $1', [userId]);
      customerPhone = rows[0]?.phone || null;
    }
    if (!customerPhone) customerPhone = guestToken || 'unknown';

    // 6) Totals + commission snapshot
    let subtotalMinor = 0;
    for (const v of perVendor.values()) {
      v.commission_minor = Math.round((v.subtotal_minor * v.commission_bps) / 10000);
      v.vendor_payout_minor = v.subtotal_minor - v.commission_minor;
      subtotalMinor += v.subtotal_minor;
    }
    const totalMinor = subtotalMinor + deliveryFeeMinor;

    // 7) Create order_group
    const groupNumber = 'GRP-' + crypto.randomBytes(12).toString('hex');
    const deliveryOtpPlain = genOtp();
    const deliveryOtpHash = await bcrypt.hash(deliveryOtpPlain, 10);

    const { rows: grpRows } = await client.query(
      `INSERT INTO order_groups (
         order_group_number, customer_user_id, customer_phone,
         pickup_address, delivery_address,
         pickup_lat, pickup_lng, delivery_lat, delivery_lng,
         delivery_zone_id, delivery_fee_minor, subtotal_minor, total_minor, currency,
         payment_status, order_status, source,
         idempotency_key, otp_delivery_hash
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'GMD','unpaid','awaiting_vendor','web',$14,$15)
       RETURNING *`,
      [
        groupNumber, userId || null, customerPhone,
        body.pickup_address || 'Multi-vendor pickup',
        deliveryAddress,
        body.pickup_lat ?? null, body.pickup_lng ?? null, deliveryLat, deliveryLng,
        body.delivery_zone_id || null, deliveryFeeMinor, subtotalMinor, totalMinor,
        body.idempotency_key || req.get('Idempotency-Key') || null,
        deliveryOtpHash,
      ]
    );
    const group = grpRows[0];

    // 8) Create one vendor_order per vendor (pickup OTP is set on vendor accept)
    const createdVendorOrders = [];

    for (const v of perVendor.values()) {
      const orderNumber = genOrderNumber();

      const { rows: voRows } = await client.query(
        `INSERT INTO vendor_orders (
           order_group_id, order_number, vendor_id,
           vendor_status, dispatch_status, assignment_status,
           subtotal_minor, commission_bps_snapshot, commission_minor, vendor_payout_minor,
           currency
         ) VALUES ($1,$2,$3,'awaiting_vendor','unassigned',NULL,$4,$5,$6,$7,'GMD')
         RETURNING *`,
        [
          group.id, orderNumber, v.vendor_id,
          v.subtotal_minor, v.commission_bps, v.commission_minor, v.vendor_payout_minor,
        ]
      );
      const vo = voRows[0];

      // items
      for (const it of v.items) {
        await client.query(
          `INSERT INTO order_items (
             order_number, product_id, product_name, unit_price, quantity,
             unit_price_minor, line_total_minor, order_group_id, vendor_order_id, vendor_id
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [
            orderNumber, it.product_id, it.p_name,
            it.unit_minor / 100, it.quantity,
            it.unit_minor, it.line_minor,
            group.id, vo.id, v.vendor_id,
          ]
        );
      }

      // Atomic stock decrement + auto-unavailable if stock hits 0
      for (const it of v.items) {
        await client.query(
          `UPDATE products
           SET stock_qty = stock_qty - $1,
               available = CASE WHEN stock_qty - $1 <= 0 THEN FALSE ELSE available END
           WHERE id = $2`,
          [it.quantity, it.product_id]
        );
      }

      createdVendorOrders.push({
        vendor_order_id: vo.id,
        order_number: vo.order_number,
        vendor_id: v.vendor_id,
        vendor_name: v.v_name,
        subtotal_minor: v.subtotal_minor,
        commission_minor: v.commission_minor,
        vendor_payout_minor: v.vendor_payout_minor,
        item_count: v.items.length,
      });
    }

    // 9) Clear cart
    await client.query('DELETE FROM cart_items WHERE cart_id = $1', [cart.id]);

    await client.query('COMMIT');

    // 10) Socket notify admin_room
    try {
      const io = getIO();
      if (io) {
        io.to('admin_room').emit('new_order_group', {
          order_group_id: group.id,
          order_group_number: group.order_group_number,
          total_minor: totalMinor,
          vendor_orders: createdVendorOrders,
        });
      }
    } catch (_) {}

    res.status(201).json({
      order_group_id: group.id,
      order_group_number: group.order_group_number,
      subtotal_minor: subtotalMinor,
      delivery_fee_minor: deliveryFeeMinor,
      total_minor: totalMinor,
      currency: 'GMD',
      delivery_otp: deliveryOtpPlain,
      vendor_orders: createdVendorOrders,
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('checkout error:', err.message);
    res.status(500).json({ error: 'Could not complete checkout: ' + err.message });
  } finally {
    client.release();
  }
});

module.exports = router;