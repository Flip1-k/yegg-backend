const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { z } = require('zod');
const pool = require('../db/pool');
const { jwtSecret } = require('../config/env');
const { requireRiderAuth } = require('../middleware/riderAuth');
const { requireAdmin } = require('../middleware/requireAdmin');
const { addTrackingEvent } = require('../services/orderService');
const { getIO } = require('../socket');
const { normalizePhone } = require('../services/authService');
const { assertDispatchTransition, StateTransitionError } = require('../domain/orderStateMachine');

const router = express.Router();

// ADMIN: create rider
const createRiderSchema = z.object({
  name: z.string().min(2).max(120),
  phone: z.string().min(6).max(32),
  pin: z.string().min(4).max(10),
  number_plate: z.string().max(32).optional().nullable(),
  license_number: z.string().max(64).optional().nullable(),
  license_expiry: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable(),
  license_image_url: z.string().max(2000).optional().nullable(),
  vehicle_type: z.string().max(32).optional().nullable(),
  address: z.string().max(500).optional().nullable(),
  notes: z.string().max(1000).optional().nullable(),
});

router.post('/admin/create', requireAdmin, async (req, res) => {
  try {
    const parsed = createRiderSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Invalid rider data', details: parsed.error.issues });

    const {
      name, phone, pin,
      number_plate, license_number, license_expiry, license_image_url,
      vehicle_type, address, notes,
    } = parsed.data;
    const pinHash = await bcrypt.hash(pin, 10);
    const e164 = normalizePhone(phone);

    const u = await pool.query(
      `INSERT INTO users (role, full_name, phone, password_hash)
       VALUES ('rider', $1, $2, $3)
       ON CONFLICT (phone) DO UPDATE SET password_hash = EXCLUDED.password_hash
       RETURNING id`,
      [name, e164, pinHash]
    );
    const userId = u.rows[0].id;

    const result = await pool.query(
      `INSERT INTO riders (
         name, phone, pin_hash, user_id,
         number_plate, license_number, license_expiry, license_image_url,
         vehicle_type, address, notes
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       RETURNING id, name, phone, active, is_available, created_at,
                 number_plate, license_number, license_expiry, license_image_url,
                 vehicle_type, address, notes`,
      [
        name, phone, pinHash, userId,
        number_plate || null, license_number || null, license_expiry || null, license_image_url || null,
        vehicle_type || null, address || null, notes || null,
      ]
    );

    res.status(201).json({ rider: result.rows[0] });
  } catch (err) {
    if (err.code === '23505') return res.status(400).json({ error: 'Phone already registered for a rider' });
    console.error('Create rider error:', err.message);
    res.status(500).json({ error: 'Could not create rider' });
  }
});

// ADMIN: list riders
router.get('/admin/list', requireAdmin, async (req, res) => {
  const result = await pool.query(
    `SELECT id, name, phone, active, is_available, created_at,
            number_plate, license_number, license_expiry, license_image_url,
            vehicle_type, address, notes
     FROM riders ORDER BY created_at DESC`
  );
  res.json({ riders: result.rows });
});

// ADMIN: edit rider
const editRiderSchema = z.object({
  name: z.string().min(2).max(120).optional(),
  phone: z.string().min(6).max(32).optional(),
  number_plate: z.string().max(32).optional().nullable(),
  license_number: z.string().max(64).optional().nullable(),
  license_expiry: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable().or(z.literal('')),
  license_image_url: z.string().max(2000).optional().nullable(),
  vehicle_type: z.string().max(32).optional().nullable(),
  address: z.string().max(500).optional().nullable(),
  notes: z.string().max(1000).optional().nullable(),
  active: z.boolean().optional(),
});

router.put('/admin/:riderId', requireAdmin, async (req, res) => {
  try {
    const riderId = Number(req.params.riderId);
    if (!Number.isInteger(riderId)) return res.status(400).json({ error: 'Invalid riderId' });

    const parsed = editRiderSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Invalid rider data', details: parsed.error.issues });

    const current = await pool.query(`SELECT * FROM riders WHERE id = $1`, [riderId]);
    const r = current.rows[0];
    if (!r) return res.status(404).json({ error: 'Rider not found' });

    const d = parsed.data;

    // If phone is changing, check for collision + normalize
    let newPhone = r.phone;
    if (d.phone && d.phone !== r.phone) {
      const e164 = normalizePhone(d.phone);
      const clash = await pool.query(
        `SELECT id FROM riders WHERE phone = $1 AND id <> $2`,
        [d.phone, riderId]
      );
      if (clash.rowCount > 0) return res.status(409).json({ error: 'Phone already registered for another rider' });
      newPhone = d.phone;
    }

    const nullableStr = (val, fallback) => (val === undefined ? fallback : (val === '' ? null : val));
    const nullableDate = (val, fallback) => {
      if (val === undefined) return fallback;
      if (val === '' || val === null) return null;
      return val;
    };

    const result = await pool.query(
      `UPDATE riders SET
         name = $1,
         phone = $2,
         number_plate = $3,
         license_number = $4,
         license_expiry = $5,
         license_image_url = $6,
         vehicle_type = $7,
         address = $8,
         notes = $9,
         active = $10
       WHERE id = $11
       RETURNING id, name, phone, active, is_available, created_at,
                 number_plate, license_number, license_expiry, license_image_url,
                 vehicle_type, address, notes`,
      [
        d.name ?? r.name,
        newPhone,
        nullableStr(d.number_plate, r.number_plate),
        nullableStr(d.license_number, r.license_number),
        nullableDate(d.license_expiry, r.license_expiry),
        nullableStr(d.license_image_url, r.license_image_url),
        nullableStr(d.vehicle_type, r.vehicle_type),
        nullableStr(d.address, r.address),
        nullableStr(d.notes, r.notes),
        d.active === undefined ? r.active : d.active,
        riderId,
      ]
    );

    res.json({ rider: result.rows[0] });
  } catch (err) {
    console.error('Edit rider error:', err.message);
    res.status(500).json({ error: 'Could not update rider' });
  }
});

// ADMIN: assign order to rider
router.post('/admin/assign', requireAdmin, async (req, res) => {
  try {
    const { orderNumber, riderId } = req.body;
    if (!orderNumber || !riderId) return res.status(400).json({ error: 'orderNumber and riderId required' });

    const r = await pool.query(`SELECT id, name FROM riders WHERE id = $1 AND active = TRUE`, [riderId]);
    const rider = r.rows[0];
    if (!rider) return res.status(404).json({ error: 'Rider not found or inactive' });

    const o = await pool.query(`SELECT * FROM orders WHERE order_number = $1`, [orderNumber]);
    const order = o.rows[0];

    // Also check vendor_orders (new model)
    const voRes = await pool.query(`SELECT * FROM vendor_orders WHERE order_number = $1`, [orderNumber]);
    const vo = voRes.rows[0];

    if (!order && !vo) return res.status(404).json({ error: 'Order not found' });

    // Busy guard - block assignment if rider has any other active delivery.
    // Check both new-model vendor_orders and legacy orders.
    const busyNew = await pool.query(
      `SELECT 1 FROM vendor_orders
       WHERE rider_id = $1
         AND dispatch_status IN ('assigned','accepted','picked_up','in_transit','out_for_delivery')
         AND order_number <> $2
       LIMIT 1`,
      [riderId, orderNumber]
    );
    const busyLegacy = await pool.query(
      `SELECT 1 FROM orders
       WHERE rider_id = $1
         AND status NOT IN ('delivered', 'cancelled')
         AND order_number <> $2
       LIMIT 1`,
      [riderId, orderNumber]
    );
    if (busyNew.rowCount > 0 || busyLegacy.rowCount > 0) {
      return res.status(409).json({ error: `${rider.name} is currently busy on another delivery` });
    }

    // Mirror legacy orders update (if present)
    if (order) {
      await pool.query(
        `UPDATE orders
         SET rider_id = $1, rider_name = $2, assignment_status = 'assigned', updated_at = NOW()
         WHERE order_number = $3`,
        [rider.id, rider.name, orderNumber]
      );
    }

    // Write tracking event unconditionally - tracking_events FK to orders dropped (migration 005)
    await addTrackingEvent(
      orderNumber,
      (order && order.status) || 'pending',
      (order && order.pickup_address) || '',
      `Assigned to rider ${rider.name}`
    );

      // Mirror vendor_orders (if present)
if (vo) {
  if (['cancelled', 'rejected', 'fulfilled'].includes(vo.vendor_status)) {
    return res.status(409).json({ error: `Cannot assign - order is ${vo.vendor_status}` });
  }
  try {
    assertDispatchTransition(vo.dispatch_status, 'assigned');
  } catch (e) {
    if (e instanceof StateTransitionError) {
      return res.status(409).json({ error: e.message, from: e.from, to: e.to });
    }
    throw e;
  }
  await pool.query(
    `UPDATE vendor_orders
     SET rider_id = $1, rider_name = $2, assignment_status = 'assigned', dispatch_status = 'assigned'
     WHERE id = $3`,
    [rider.id, rider.name, vo.id]
  );
}

    // Mark rider busy (not available for new assignments until delivery / reject / cancel)
    await pool.query(`UPDATE riders SET is_available = FALSE WHERE id = $1`, [rider.id]);

    const io = getIO();
    if (io) {
      io.to(`order:${orderNumber}`).emit('order_status', { order: orderNumber, status: (order && order.status) || 'pending' });
      io.to('admin_room').emit('dispatch_update', {
        orderNumber,
        status: (order && order.status) || 'pending',
        riderName: rider.name,
        assignmentStatus: 'assigned',
      });
      io.to('admin_room').emit('rider_availability', {
        riderId: rider.id,
        name: rider.name,
        isAvailable: false,
      });
      io.to(`rider:${rider.id}`).emit('new_assignment', {
        orderNumber,
        pickupAddress: (order && order.pickup_address) || null,
        deliveryAddress: (order && order.delivery_address) || null,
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

// RIDER: get my assigned orders (unions legacy orders + vendor_orders)
router.get('/orders', requireRiderAuth, async (req, res) => {
  try {
    const { rows: legacy } = await pool.query(
      `SELECT o.order_number, o.status, o.assignment_status, o.customer_phone,
              o.pickup_address, o.delivery_address, o.description, o.total_amount,
              o.pickup_lat, o.pickup_lng, o.delivery_lat, o.delivery_lng,
              o.rider_lat, o.rider_lng, o.created_at,
              '[]'::json AS items
       FROM orders o
       WHERE o.rider_id = $1
       ORDER BY o.created_at DESC`,
      [req.rider.id]
    );

        const { rows: newModel } = await pool.query(
      `SELECT vo.order_number,
              vo.dispatch_status AS status,
              vo.assignment_status,
              vo.vendor_status,
              vo.cancellation_reason,
              vo.cancellation_code,
              vo.cancelled_by,
              vo.cancelled_at,
              og.customer_phone,
              og.customer_name,
              og.pickup_address,
              og.delivery_address,
              '' AS description,
              (og.total_minor / 100.0) AS total_amount,
              og.pickup_lat, og.pickup_lng, og.delivery_lat, og.delivery_lng,
              vo.rider_lat, vo.rider_lng,
              vo.created_at,
              v.name AS vendor_name,
              v.address AS vendor_address,
              v.lat AS vendor_lat,
              v.lng AS vendor_lng,
              COALESCE(
                (SELECT json_agg(json_build_object(
                   'name', oi.product_name,
                   'quantity', oi.quantity,
                   'unit_price_minor', oi.unit_price_minor,
                   'line_total_minor', oi.line_total_minor
                 ))
                 FROM order_items oi
                 WHERE oi.vendor_order_id = vo.id),
                '[]'::json
              ) AS items
       FROM vendor_orders vo
       JOIN order_groups og ON og.id = vo.order_group_id
       JOIN vendors v ON v.id = vo.vendor_id
       WHERE vo.rider_id = $1
       ORDER BY vo.created_at DESC`,
      [req.rider.id]
    );

    // De-dupe: prefer the new-model row when the same order_number appears in both
    const seen = new Set(newModel.map(r => r.order_number));
    const combined = [...newModel, ...legacy.filter(r => !seen.has(r.order_number))];

    res.json({ orders: combined });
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

    const voRes = await pool.query(
      `SELECT * FROM vendor_orders WHERE order_number = $1 AND rider_id = $2`,
      [orderNumber, req.rider.id]
    );
    const vo = voRes.rows[0];

    if (!order && !vo) return res.status(404).json({ error: 'Order not found or not assigned to you' });

       if (decision === 'accepted') {
      if (vo && ['cancelled', 'rejected', 'fulfilled'].includes(vo.vendor_status)) {
        return res.status(409).json({ error: `Order was ${vo.vendor_status} - cannot accept` });
      }
      if (order) {
        await pool.query(
          `UPDATE orders SET assignment_status = 'accepted', updated_at = NOW() WHERE order_number = $1`,
          [orderNumber]
        );
      }
      // Tracking event unconditional - works for new-model-only orders too
      await addTrackingEvent(
        orderNumber,
        (order && order.status) || 'pending',
        (order && order.pickup_address) || '',
        `${req.rider.name} accepted delivery`
      );
      if (vo) {
        try {
          assertDispatchTransition(vo.dispatch_status, 'accepted');
        } catch (e) {
          if (e instanceof StateTransitionError) return res.status(409).json({ error: e.message, from: e.from, to: e.to });
          throw e;
        }
        await pool.query(
          `UPDATE vendor_orders SET assignment_status = 'accepted', dispatch_status = 'accepted' WHERE id = $1`,
          [vo.id]
        );
      }
    } else {
      if (order) {
        await pool.query(
          `UPDATE orders SET rider_id = NULL, rider_name = NULL, assignment_status = 'rejected', updated_at = NOW() WHERE order_number = $1`,
          [orderNumber]
        );
      }
      // Tracking event unconditional - works for new-model-only orders too
      await addTrackingEvent(
        orderNumber,
        (order && order.status) || 'pending',
        (order && order.pickup_address) || '',
        `${req.rider.name} rejected delivery - needs reassignment`
      );
      if (vo) {
        try {
          assertDispatchTransition(vo.dispatch_status, 'rejected');
        } catch (e) {
          if (e instanceof StateTransitionError) return res.status(409).json({ error: e.message, from: e.from, to: e.to });
          throw e;
        }
        await pool.query(
          `UPDATE vendor_orders SET rider_id = NULL, rider_name = NULL, assignment_status = 'rejected', dispatch_status = 'rejected' WHERE id = $1`,
          [vo.id]
        );
      }
      // Free the rider - they gave the job back
      await pool.query(`UPDATE riders SET is_available = TRUE WHERE id = $1`, [req.rider.id]);
    }

    const io = getIO();
    if (io) {
      io.to('admin_room').emit('assignment_decision', {
        orderNumber,
        riderName: req.rider.name,
        riderId: req.rider.id,
        decision,
      });
      io.to(`order:${orderNumber}`).emit('order_status', { order: orderNumber, status: (order && order.status) || 'pending' });
      if (decision === 'rejected') {
        io.to('admin_room').emit('rider_availability', {
          riderId: req.rider.id,
          name: req.rider.name,
          isAvailable: true,
        });
      }
    }

    res.json({ ok: true, decision });
  } catch (err) {
    console.error('Assignment decision error:', err.message);
    res.status(500).json({ error: 'Could not update assignment' });
  }
});

// RIDER: update delivery status (state-machine enforced)
const statusSchema = z.object({
  status: z.enum(['picked_up', 'in_transit', 'out_for_delivery', 'delivered']),
  note: z.string().max(300).optional().or(z.literal('')),
});

router.post('/orders/:orderNumber/status', requireRiderAuth, async (req, res) => {
  try {
    const { orderNumber } = req.params;
    const parsed = statusSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Invalid status' });

    const { status, note } = parsed.data;

    const voRes = await pool.query(
      `SELECT * FROM vendor_orders WHERE order_number = $1 AND rider_id = $2`,
      [orderNumber, req.rider.id]
    );
    const vo = voRes.rows[0];

    const o = await pool.query(
      `SELECT * FROM orders WHERE order_number = $1 AND rider_id = $2`,
      [orderNumber, req.rider.id]
    );
    const order = o.rows[0];

    if (!vo && !order) return res.status(404).json({ error: 'Order not found or not assigned to you' });

    // Enforce state machine on new-model row
    if (vo) {
      try {
        assertDispatchTransition(vo.dispatch_status, status);
      } catch (e) {
        if (e instanceof StateTransitionError) {
          return res.status(409).json({ error: e.message, from: e.from, to: e.to });
        }
        throw e;
      }
      await pool.query(
        `UPDATE vendor_orders
         SET dispatch_status = $1,
             vendor_status = CASE WHEN $1 = 'delivered' THEN 'fulfilled' ELSE vendor_status END
         WHERE id = $2`,
        [status, vo.id]
      );
      if (status === 'delivered') {
        await pool.query(
          `UPDATE order_groups SET order_status = 'completed' WHERE id = $1`,
          [vo.order_group_id]
        );
      } else {
        await pool.query(
          `UPDATE order_groups
           SET order_status = 'in_progress'
           WHERE id = $1 AND order_status IN ('awaiting_vendor','awaiting_payment')`,
          [vo.order_group_id]
        );
      }
    }

    // Mirror onto legacy orders row if present
    if (order) {
      await pool.query(
        `UPDATE orders SET status = $1, updated_at = NOW() WHERE order_number = $2`,
        [status, orderNumber]
      );
    }

    // Tracking event unconditional - works for new-model-only orders too
    await addTrackingEvent(
      orderNumber,
      status,
      (order && order.delivery_address) || '',
      note || `Status updated to ${status}`
    );

    // On delivery: free the rider if they have no other active deliveries.
    if (status === 'delivered') {
      const active = await pool.query(
        `SELECT 1 FROM vendor_orders
         WHERE rider_id = $1
           AND dispatch_status IN ('assigned','accepted','picked_up','in_transit','out_for_delivery')
           AND order_number <> $2
         LIMIT 1`,
        [req.rider.id, orderNumber]
      );
      const activeLegacy = await pool.query(
        `SELECT 1 FROM orders
         WHERE rider_id = $1
           AND status NOT IN ('delivered','cancelled')
           AND order_number <> $2
         LIMIT 1`,
        [req.rider.id, orderNumber]
      );
      if (active.rowCount === 0 && activeLegacy.rowCount === 0) {
        await pool.query(`UPDATE riders SET is_available = TRUE WHERE id = $1`, [req.rider.id]);
      }
    }

    const io = getIO();
    if (io) {
      io.to(`order:${orderNumber}`).emit('order_status', { order: orderNumber, status });
      io.to('admin_room').emit('dispatch_update', { orderNumber, status, riderName: req.rider.name });
      if (status === 'delivered') {
        io.to('admin_room').emit('rider_availability', {
          riderId: req.rider.id,
          name: req.rider.name,
          isAvailable: true,
        });
      }
    }

    res.json({ ok: true, status });
  } catch (err) {
    console.error('Rider status error:', err.message);
    res.status(500).json({ error: 'Could not update status' });
  }
});

// RIDER: verify pickup OTP (vendor reads 4-digit code aloud at pickup)
const otpSchema = z.object({
  otp: z.string().regex(/^\d{4}$/),
});

router.post('/orders/:orderNumber/pickup-otp', requireRiderAuth, async (req, res) => {
  try {
    const parsed = otpSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'OTP must be 4 digits' });
    const { otp } = parsed.data;
    const { orderNumber } = req.params;

    const { rows: voRows } = await pool.query(
      `SELECT * FROM vendor_orders WHERE order_number = $1 AND rider_id = $2`,
      [orderNumber, req.rider.id]
    );
    const vo = voRows[0];
    if (!vo) return res.status(404).json({ error: 'Order not assigned to you' });
    if (!vo.otp_pickup_hash) return res.status(409).json({ error: 'No pickup OTP set yet - vendor must accept first' });

    const ok = await bcrypt.compare(otp, vo.otp_pickup_hash);
    if (!ok) return res.status(403).json({ error: 'Incorrect pickup OTP' });

    try {
      assertDispatchTransition(vo.dispatch_status, 'picked_up');
    } catch (e) {
      if (e instanceof StateTransitionError) {
        return res.status(409).json({ error: e.message, from: e.from, to: e.to });
      }
      throw e;
    }

    await pool.query(
      `UPDATE vendor_orders SET dispatch_status = 'picked_up' WHERE id = $1`,
      [vo.id]
    );
    await pool.query(
      `UPDATE orders SET status = 'picked_up', updated_at = NOW() WHERE order_number = $1`,
      [orderNumber]
    );
    await addTrackingEvent(orderNumber, 'picked_up', '', 'Pickup OTP verified - rider collected order');

    const io = getIO();
    if (io) {
      io.to(`order:${orderNumber}`).emit('order_status', { order: orderNumber, status: 'picked_up' });
      io.to('admin_room').emit('dispatch_update', { orderNumber, status: 'picked_up', riderName: req.rider.name });
    }

    res.json({ ok: true, dispatch_status: 'picked_up' });
  } catch (err) {
    console.error('pickup OTP error:', err.message);
    res.status(500).json({ error: 'Could not verify pickup OTP' });
  }
});

// RIDER: verify delivery OTP (customer gives 4-digit code at drop-off)
const deliveryOtpSchema = z.object({
  otp: z.string().regex(/^\d{4}$/),
});

router.post('/orders/:orderNumber/delivery-otp', requireRiderAuth, async (req, res) => {
  try {
    const parsed = deliveryOtpSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'OTP must be 4 digits' });
    const { otp } = parsed.data;
    const { orderNumber } = req.params;

    const { rows: voRows } = await pool.query(
      `SELECT vo.*, og.otp_delivery_hash, og.order_status
       FROM vendor_orders vo
       JOIN order_groups og ON og.id = vo.order_group_id
       WHERE vo.order_number = $1 AND vo.rider_id = $2`,
      [orderNumber, req.rider.id]
    );
    const vo = voRows[0];
    if (!vo) return res.status(404).json({ error: 'Order not assigned to you' });
    if (!vo.otp_delivery_hash) return res.status(409).json({ error: 'No delivery OTP on file for this order' });

    const ok = await bcrypt.compare(otp, vo.otp_delivery_hash);
    if (!ok) return res.status(403).json({ error: 'Incorrect delivery OTP' });

    try {
      assertDispatchTransition(vo.dispatch_status, 'delivered');
    } catch (e) {
      if (e instanceof StateTransitionError) {
        return res.status(409).json({ error: e.message, from: e.from, to: e.to });
      }
      throw e;
    }

    await pool.query(
      `UPDATE vendor_orders SET dispatch_status = 'delivered', vendor_status = 'fulfilled' WHERE id = $1`,
      [vo.id]
    );
    await pool.query(
      `UPDATE order_groups SET order_status = 'completed' WHERE id = $1`,
      [vo.order_group_id]
    );
    await pool.query(
      `UPDATE orders SET status = 'delivered', updated_at = NOW() WHERE order_number = $1`,
      [orderNumber]
    );
    await addTrackingEvent(orderNumber, 'delivered', '', 'Delivery OTP verified - order delivered');

    // Free the rider if no other active deliveries
    const active = await pool.query(
      `SELECT 1 FROM vendor_orders
       WHERE rider_id = $1
         AND dispatch_status IN ('assigned','accepted','picked_up','in_transit','out_for_delivery')
         AND order_number <> $2
       LIMIT 1`,
      [req.rider.id, orderNumber]
    );
    const activeLegacy = await pool.query(
      `SELECT 1 FROM orders
       WHERE rider_id = $1
         AND status NOT IN ('delivered','cancelled')
         AND order_number <> $2
       LIMIT 1`,
      [req.rider.id, orderNumber]
    );
    if (active.rowCount === 0 && activeLegacy.rowCount === 0) {
      await pool.query(`UPDATE riders SET is_available = TRUE WHERE id = $1`, [req.rider.id]);
    }

    const io = getIO();
    if (io) {
      io.to(`order:${orderNumber}`).emit('order_status', { order: orderNumber, status: 'delivered' });
      io.to('admin_room').emit('dispatch_update', { orderNumber, status: 'delivered', riderName: req.rider.name });
      io.to('admin_room').emit('rider_availability', {
        riderId: req.rider.id, name: req.rider.name, isAvailable: true,
      });
    }

    res.json({ ok: true, dispatch_status: 'delivered' });
  } catch (err) {
    console.error('Delivery OTP error:', err.message);
    res.status(500).json({ error: 'Could not verify delivery OTP' });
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
    const voRes = await pool.query(
      `SELECT * FROM vendor_orders WHERE order_number = $1 AND rider_id = $2`,
      [orderNumber, req.rider.id]
    );
    if (!o.rows[0] && !voRes.rows[0]) return res.status(404).json({ error: 'Order not assigned to you' });

    await pool.query(
      `UPDATE orders SET rider_lat = $1, rider_lng = $2, rider_name = $3, updated_at = NOW() WHERE order_number = $4`,
      [lat, lng, req.rider.name, orderNumber]
    );
    await pool.query(
      `UPDATE vendor_orders SET rider_lat = $1, rider_lng = $2, rider_name = $3 WHERE order_number = $4`,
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