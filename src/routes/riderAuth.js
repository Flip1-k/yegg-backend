const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { z } = require('zod');
const pool = require('../db/pool');
const { jwtSecret } = require('../config/env');
const { requireRiderAuth } = require('../middleware/riderAuth');
const { addTrackingEvent } = require('../services/orderService');
const { getIO } = require('../socket');
const { normalizePhone } = require('../services/authService');

const router = express.Router();

function requireAdminKey(req, res, next) {
  const key = req.get('X-Admin-Key') || req.query.key;
  const adminKey = process.env.ADMIN_KEY || 'yegg_admin_2026';
  if (!key || key !== adminKey) {
    return res.status(403).json({ error: 'Admin key required' });
  }
  next();
}

// ADMIN: create rider
const createRiderSchema = z.object({
  name: z.string().min(2).max(120),
  phone: z.string().min(6).max(32),
  pin: z.string().min(4).max(10),
});

router.post('/admin/create', requireAdminKey, async (req, res) => {
  try {
    const parsed = createRiderSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Invalid rider data', details: parsed.error.issues });

    const { name, phone, pin } = parsed.data;
    const pinHash = await bcrypt.hash(pin, 10);
    const e164 = normalizePhone(phone);

    // 1) upsert user row (role: rider) — idempotent on phone
    const u = await pool.query(
      `INSERT INTO users (role, full_name, phone, password_hash)
       VALUES ('rider', $1, $2, $3)
       ON CONFLICT (phone) DO UPDATE SET password_hash = EXCLUDED.password_hash
       RETURNING id`,
      [name, e164, pinHash]
    );
    const userId = u.rows[0].id;

    // 2) insert rider linked to that user
    const result = await pool.query(
      `INSERT INTO riders (name, phone, pin_hash, user_id) VALUES ($1,$2,$3,$4)
       RETURNING id, name, phone, active, is_available, created_at`,
      [name, phone, pinHash, userId]
    );

    res.status(201).json({ rider: result.rows[0] });
  } catch (err) {
    if (err.code === '23505') return res.status(400).json({ error: 'Phone already registered for a rider' });
    console.error('Create rider error:', err.message);
    res.status(500).json({ error: 'Could not create rider' });
  }
});

// ADMIN: list riders
router.get('/admin/list', requireAdminKey, async (req, res) => {
  const result = await pool.query(
    `SELECT id, name, phone, active, is_available, created_at FROM riders ORDER BY created_at DESC`
  );
  res.json({ riders: result.rows });
});

// ADMIN: assign order to rider
router.post('/admin/assign', requireAdminKey, async (req, res) => {
  try {
    const { orderNumber, riderId } = req.body;
    if (!orderNumber || !riderId) return res.status(400).json({ error: 'orderNumber and riderId required' });

    const r = await pool.query(`SELECT id, name FROM riders WHERE id = $1 AND active = TRUE`, [riderId]);
    const rider = r.rows[0];
    if (!rider) return res.status(404).json({ error: 'Rider not found or inactive' });

    const o = await pool.query(`SELECT * FROM orders WHERE order_number = $1`, [orderNumber]);
    const order = o.rows[0];
    if (!order) return res.status(404).json({ error: 'Order not found' });

    await pool.query(
      `UPDATE orders
       SET rider_id = $1, rider_name = $2, assignment_status = 'assigned', updated_at = NOW()
       WHERE order_number = $3`,
      [rider.id, rider.name, orderNumber]
    );

    await addTrackingEvent(orderNumber, order.status || 'pending', order.pickup_address, `Assigned to rider ${rider.name}`);

    const io = getIO();
    if (io) {
      io.to(`order:${orderNumber}`).emit('order_status', { order: orderNumber, status: order.status || 'pending' });
      io.to('admin_room').emit('dispatch_update', {
        orderNumber,
        status: order.status || 'pending',
        riderName: rider.name,
        assignmentStatus: 'assigned',
      });
      io.to(`rider:${rider.id}`).emit('new_assignment', {
        orderNumber,
        pickupAddress: order.pickup_address,
        deliveryAddress: order.delivery_address,
      });
    }

    res.json({ ok: true, rider, orderNumber });
  } catch (err) {
    console.error('Assign rider error:', err.message);
    res.status(500).json({ error: 'Could not assign rider' });
  }
});

// RIDER: login
router.post('/login', async (req, res) => {
  try {
    const { phone, pin } = req.body;
    if (!phone || !pin) return res.status(400).json({ error: 'Phone and PIN required' });

    const result = await pool.query(
      `SELECT * FROM riders WHERE phone = $1 AND active = TRUE LIMIT 1`,
      [phone.trim()]
    );
    const rider = result.rows[0];
    if (!rider) return res.status(401).json({ error: 'Invalid phone or PIN' });

    const ok = await bcrypt.compare(pin, rider.pin_hash);
    if (!ok) return res.status(401).json({ error: 'Invalid phone or PIN' });

    const token = jwt.sign(
      { role: 'rider', riderId: rider.id, name: rider.name, phone: rider.phone },
      jwtSecret,
      { expiresIn: '7d' }
    );

    res.json({
      rider: { id: rider.id, name: rider.name, phone: rider.phone, is_available: rider.is_available },
      token,
    });
  } catch (err) {
    console.error('Rider login error:', err.message);
    res.status(500).json({ error: 'Could not login rider' });
  }
});

// RIDER: toggle availability
router.patch('/availability', requireRiderAuth, async (req, res) => {
  try {
    const { isAvailable } = req.body;
    if (typeof isAvailable !== 'boolean') {
      return res.status(400).json({ error: 'isAvailable boolean required' });
    }

    const result = await pool.query(
      `UPDATE riders SET is_available = $1 WHERE id = $2 RETURNING id, name, is_available`,
      [isAvailable, req.rider.id]
    );

    const io = getIO();
    if (io) {
      io.to('admin_room').emit('rider_availability', {
        riderId: req.rider.id,
        name: req.rider.name,
        isAvailable,
      });
    }

    res.json({ rider: result.rows[0] });
  } catch (err) {
    console.error('Rider availability error:', err.message);
    res.status(500).json({ error: 'Could not update availability' });
  }
});

// RIDER: get my assigned orders
router.get('/orders', requireRiderAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT o.order_number, o.status, o.assignment_status, o.customer_phone,
              o.pickup_address, o.delivery_address, o.description, o.total_amount,
              o.pickup_lat, o.pickup_lng, o.delivery_lat, o.delivery_lng,
              o.rider_lat, o.rider_lng, o.created_at
       FROM orders o
       WHERE o.rider_id = $1
       ORDER BY o.created_at DESC`,
      [req.rider.id]
    );
    res.json({ orders: result.rows });
  } catch (err) {
    console.error('Rider orders error:', err.message);
    res.status(500).json({ error: 'Could not load orders' });
  }
});

// RIDER: accept or reject assignment
router.post('/orders/:orderNumber/assignment', requireRiderAuth, async (req, res) => {
  try {
    const { orderNumber } = req.params;
    const { decision } = req.body;
    if (!['accepted', 'rejected'].includes(decision)) {
      return res.status(400).json({ error: 'decision must be accepted or rejected' });
    }

    const o = await pool.query(
      `SELECT * FROM orders WHERE order_number = $1 AND rider_id = $2`,
      [orderNumber, req.rider.id]
    );
    const order = o.rows[0];
    if (!order) return res.status(404).json({ error: 'Order not found or not assigned to you' });

    if (decision === 'accepted') {
      await pool.query(
        `UPDATE orders SET assignment_status = 'accepted', updated_at = NOW() WHERE order_number = $1`,
        [orderNumber]
      );
      await addTrackingEvent(orderNumber, order.status || 'pending', order.pickup_address, `${req.rider.name} accepted delivery`);
    } else {
      await pool.query(
        `UPDATE orders SET rider_id = NULL, rider_name = NULL, assignment_status = 'rejected', updated_at = NOW() WHERE order_number = $1`,
        [orderNumber]
      );
      await addTrackingEvent(orderNumber, order.status || 'pending', order.pickup_address, `${req.rider.name} rejected delivery — needs reassignment`);
    }

    const io = getIO();
    if (io) {
      io.to('admin_room').emit('assignment_decision', {
        orderNumber,
        riderName: req.rider.name,
        riderId: req.rider.id,
        decision,
      });
      io.to(`order:${orderNumber}`).emit('order_status', { order: orderNumber, status: order.status || 'pending' });
    }

    res.json({ ok: true, decision });
  } catch (err) {
    console.error('Assignment decision error:', err.message);
    res.status(500).json({ error: 'Could not update assignment' });
  }
});

// RIDER: update delivery status
const statusSchema = z.object({
  status: z.enum(['picked_up', 'in_transit', 'out_for_delivery', 'delivered']),
  note: z.string().max(300).optional().or(z.literal('')),
});

router.post('/orders/:orderNumber/status', requireRiderAuth, async (req, res) => {
  try {
    const { orderNumber } = req.params;
    const parsed = statusSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Invalid status' });

    const o = await pool.query(
      `SELECT * FROM orders WHERE order_number = $1 AND rider_id = $2`,
      [orderNumber, req.rider.id]
    );
    const order = o.rows[0];
    if (!order) return res.status(404).json({ error: 'Order not found or not assigned to you' });

    const { status, note } = parsed.data;
    await addTrackingEvent(orderNumber, status, order.delivery_address || '', note || `Status updated to ${status}`);

    const io = getIO();
    if (io) {
      io.to(`order:${orderNumber}`).emit('order_status', { order: orderNumber, status });
      io.to('admin_room').emit('dispatch_update', { orderNumber, status, riderName: req.rider.name });
    }

    res.json({ ok: true, status });
  } catch (err) {
    console.error('Rider status error:', err.message);
    res.status(500).json({ error: 'Could not update status' });
  }
});

// RIDER: broadcast live location
router.post('/orders/:orderNumber/location', requireRiderAuth, async (req, res) => {
  try {
    const { orderNumber } = req.params;
    const { lat, lng } = req.body;
    if (typeof lat !== 'number' || typeof lng !== 'number') {
      return res.status(400).json({ error: 'lat and lng must be numbers' });
    }

    const o = await pool.query(
      `SELECT * FROM orders WHERE order_number = $1 AND rider_id = $2`,
      [orderNumber, req.rider.id]
    );
    if (!o.rows[0]) return res.status(404).json({ error: 'Order not assigned to you' });

    await pool.query(
      `UPDATE orders SET rider_lat = $1, rider_lng = $2, rider_name = $3, updated_at = NOW() WHERE order_number = $4`,
      [lat, lng, req.rider.name, orderNumber]
    );

    const io = getIO();
    if (io) {
      io.to(`order:${orderNumber}`).emit('rider_location', {
        order: orderNumber,
        lat,
        lng,
        riderName: req.rider.name,
        timestamp: Date.now(),
      });
      io.to('admin_room').emit('rider_location_update', { orderNumber, lat, lng, riderName: req.rider.name });
    }

    res.json({ ok: true });
  } catch (err) {
    console.error('Rider location error:', err.message);
    res.status(500).json({ error: 'Could not update location' });
  }
});

module.exports = router;