const express = require('express');
const crypto = require('crypto');
const { requireAdmin } = require('../middleware/requireAdmin');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { z } = require('zod');
const pool = require('../db/pool');
const { jwtSecret } = require('../config/env');
const { requireVendorAuth } = require('../middleware/auth');
const { toMinor } = require('../utils/money');
const { assertVendorTransition, assertDispatchTransition, StateTransitionError } = require('../domain/orderStateMachine');
const { getIO } = require('../socket');
const { addTrackingEvent } = require('../services/orderService');

const router = express.Router();

function slugify(text) {
  return text
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}

// ---------- Registration / Login ----------
const registerSchema = z.object({
  name: z.string().min(2).max(120),
  phone: z.string().min(6).max(32).optional().or(z.literal('')),
  whatsapp: z.string().min(6).max(32).optional().or(z.literal('')),
  address: z.string().max(300).optional().or(z.literal('')),
  lat: z.number().optional().nullable(),
  lng: z.number().optional().nullable(),
  password: z.string().min(6).max(100),
});

router.post('/register', async (req, res) => {
  try {
    const parsed = registerSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid input', details: parsed.error.issues });
    }

    const { name, phone, whatsapp, address, lat, lng, password } = parsed.data;
    const baseSlug = slugify(name) || 'vendor';

    let slug = baseSlug;
    let suffix = 1;
    while (true) {
      const existing = await pool.query('SELECT id FROM vendors WHERE slug = $1', [slug]);
      if (existing.rows.length === 0) break;
      slug = `${baseSlug}-${suffix++}`;
    }

    const passwordHash = await bcrypt.hash(password, 10);

    const result = await pool.query(
      `INSERT INTO vendors (name, slug, phone, whatsapp, address, lat, lng, password_hash)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       RETURNING id, name, slug, phone, whatsapp, address, lat, lng, active, created_at`,
      [name, slug, phone || null, whatsapp || null, address || null, lat ?? null, lng ?? null, passwordHash]
    );

    const vendor = result.rows[0];
    const token = jwt.sign(
      { role: 'vendor', vendorId: vendor.id, slug: vendor.slug },
      jwtSecret,
      { expiresIn: '7d' }
    );

    res.status(201).json({ vendor, token });
  } catch (err) {
    console.error('Vendor register error:', err.message);
    res.status(500).json({ error: 'Could not register vendor' });
  }
});

const loginSchema = z.object({
  name: z.string().min(2),
  password: z.string().min(1),
});

router.post('/login', async (req, res) => {
  try {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid input' });
    }
    const { name, password } = parsed.data;
    const slugTry = slugify(name);

    const result = await pool.query(
      `SELECT * FROM vendors WHERE LOWER(name) = LOWER($1) OR slug = $2 LIMIT 1`,
      [name, slugTry]
    );

    const vendor = result.rows[0];
    if (!vendor) return res.status(401).json({ error: 'Invalid name or password' });

    const ok = await bcrypt.compare(password, vendor.password_hash);
    if (!ok) return res.status(401).json({ error: 'Invalid name or password' });

    const token = jwt.sign(
      { role: 'vendor', vendorId: vendor.id, slug: vendor.slug },
      jwtSecret,
      { expiresIn: '7d' }
    );

    res.json({
      vendor: {
        id: vendor.id,
        name: vendor.name,
        slug: vendor.slug,
        phone: vendor.phone,
        whatsapp: vendor.whatsapp,
        address: vendor.address,
        lat: vendor.lat,
        lng: vendor.lng,
        is_open: vendor.is_open,
      },
      token,
    });
  } catch (err) {
    console.error('Vendor login error:', err.message);
    res.status(500).json({ error: 'Could not login' });
  }
});

// ---------- Profile ----------
router.get('/me', requireVendorAuth, async (req, res) => {
  const result = await pool.query(
    `SELECT id, name, slug, phone, whatsapp, address, lat, lng, active, is_open, created_at
     FROM vendors WHERE id = $1`,
    [req.vendor.id]
  );
  if (!result.rows[0]) return res.status(404).json({ error: 'Vendor not found' });
  res.json({ vendor: result.rows[0] });
});

const updateVendorSchema = z.object({
  name: z.string().min(2).max(120).optional(),
  phone: z.string().max(32).optional().nullable(),
  whatsapp: z.string().max(32).optional().nullable(),
  address: z.string().max(300).optional().nullable(),
  lat: z.number().optional().nullable(),
  lng: z.number().optional().nullable(),
  is_open: z.boolean().optional(),
});

router.put('/me', requireVendorAuth, async (req, res) => {
  try {
    const parsed = updateVendorSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid shop details', details: parsed.error.issues });
    }

    const current = await pool.query(`SELECT * FROM vendors WHERE id = $1`, [req.vendor.id]);
    const v = current.rows[0];
    if (!v) return res.status(404).json({ error: 'Vendor not found' });

    const d = parsed.data;
    const newName = d.name ?? v.name;
    let newSlug = v.slug;
    if (d.name && d.name !== v.name) {
      const base = slugify(d.name) || 'vendor';
      newSlug = base;
      let suffix = 1;
      while (true) {
        const ex = await pool.query('SELECT id FROM vendors WHERE slug = $1 AND id <> $2', [newSlug, req.vendor.id]);
        if (ex.rows.length === 0) break;
        newSlug = `${base}-${suffix++}`;
      }
    }

    const result = await pool.query(
      `UPDATE vendors SET
         name = $1,
         slug = $2,
         phone = $3,
         whatsapp = $4,
         address = $5,
         lat = $6,
         lng = $7,
         is_open = $8
       WHERE id = $9
       RETURNING id, name, slug, phone, whatsapp, address, lat, lng, active, is_open, created_at`,
      [
        newName,
        newSlug,
        d.phone !== undefined ? (d.phone || null) : v.phone,
        d.whatsapp !== undefined ? (d.whatsapp || null) : v.whatsapp,
        d.address !== undefined ? (d.address || null) : v.address,
        d.lat !== undefined ? d.lat : v.lat,
        d.lng !== undefined ? d.lng : v.lng,
        d.is_open !== undefined ? d.is_open : v.is_open,
        req.vendor.id,
      ]
    );

    res.json({ vendor: result.rows[0] });
  } catch (err) {
    console.error('Update vendor error:', err.message);
    res.status(500).json({ error: 'Could not update shop details' });
  }
});

// ---------- Products ----------
const productSchema = z.object({
  name: z.string().min(1).max(160),
  description: z.string().max(1000).optional().or(z.literal('')),
  price: z.number().nonnegative(),
  image_url: z.string().max(500000).optional().or(z.literal('')),
  available: z.boolean().optional(),
  stock_qty: z.number().int().min(0).optional(),
});

router.get('/products', requireVendorAuth, async (req, res) => {
  const result = await pool.query(
    `SELECT * FROM products WHERE vendor_id = $1 ORDER BY created_at DESC`,
    [req.vendor.id]
  );
  res.json({ products: result.rows });
});

router.post('/products', requireVendorAuth, async (req, res) => {
  try {
    const parsed = productSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid product', details: parsed.error.issues });
    }

    const { name, description, price, image_url, available, stock_qty } = parsed.data;
    const priceMinor = toMinor(price);

    const result = await pool.query(
      `INSERT INTO products (vendor_id, name, description, price, price_minor, image_url, available, stock_qty)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [req.vendor.id, name, description || null, price, priceMinor, image_url || null, available ?? true, stock_qty ?? 0]
    );
    res.status(201).json({ product: result.rows[0] });
  } catch (err) {
    console.error('Add product error:', err.message);
    res.status(500).json({ error: 'Could not add product' });
  }
});

router.put('/products/:id', requireVendorAuth, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!id) return res.status(400).json({ error: 'Invalid id' });

    const parsed = productSchema.partial().safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid product', details: parsed.error.issues });
    }

    const current = await pool.query(
      `SELECT * FROM products WHERE id = $1 AND vendor_id = $2`,
      [id, req.vendor.id]
    );
    if (!current.rows[0]) return res.status(404).json({ error: 'Product not found' });

    const p = current.rows[0];
    const d = parsed.data;

    const newPrice = d.price ?? p.price;
    const newPriceMinor = d.price !== undefined ? toMinor(d.price) : p.price_minor;

    const result = await pool.query(
      `UPDATE products SET
         name = $1,
         description = $2,
         price = $3,
         price_minor = $4,
         image_url = $5,
         available = $6,
         stock_qty = $7
       WHERE id = $8 AND vendor_id = $9
       RETURNING *`,
      [
        d.name ?? p.name,
        d.description !== undefined ? (d.description || null) : p.description,
        newPrice,
        newPriceMinor,
        d.image_url !== undefined ? (d.image_url || null) : p.image_url,
        d.available ?? p.available,
        d.stock_qty !== undefined ? d.stock_qty : p.stock_qty,
        id,
        req.vendor.id,
      ]
    );

    res.json({ product: result.rows[0] });
  } catch (err) {
    console.error('Update product error:', err.message);
    res.status(500).json({ error: 'Could not update product' });
  }
});

router.delete('/products/:id', requireVendorAuth, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!id) return res.status(400).json({ error: 'Invalid id' });
    const result = await pool.query(
      `DELETE FROM products WHERE id = $1 AND vendor_id = $2 RETURNING id`,
      [id, req.vendor.id]
    );
    if (!result.rows[0]) return res.status(404).json({ error: 'Product not found' });
    res.json({ ok: true });
  } catch (err) {
    console.error('Delete product error:', err.message);
    res.status(500).json({ error: 'Could not delete product' });
  }
});

// ============================================================
// Phase B5 — Vendor fulfillment (new vendor_orders model)
// Declared BEFORE legacy GET /orders (Option A ordering).
// ============================================================

// GET /vendor/orders/list — vendor-scoped new-model orders
router.get('/orders/list', requireVendorAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT vo.id, vo.order_number, vo.order_group_id, vo.vendor_status, vo.dispatch_status,
              vo.assignment_status, vo.rider_id, vo.rider_name, vo.rider_phone,
              vo.rider_lat, vo.rider_lng, vo.subtotal_minor, vo.commission_bps_snapshot,
              vo.commission_minor, vo.vendor_payout_minor, vo.currency,
              vo.created_at, vo.updated_at,
              vo.cancellation_reason, vo.cancellation_code, vo.cancelled_by, vo.cancelled_at,
              og.order_group_number, og.customer_phone, og.delivery_address,
              og.delivery_lat, og.delivery_lng, og.order_status AS group_status,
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
       WHERE vo.vendor_id = $1
       ORDER BY vo.created_at DESC
       LIMIT 100`,
      [req.vendor.id]
    );
    res.json({ orders: rows });
  } catch (err) {
    console.error('Vendor orders list error:', err.message);
    res.status(500).json({ error: 'Could not load orders' });
  }
});

// POST /vendor/orders/:orderNumber/accept
//   awaiting_vendor -> accepted
//   Generates pickup OTP (4-digit), stores bcrypt hash, returns plaintext ONCE.
//   Idempotent: a second accept returns 200 with pickup_otp: null (not 409).
router.post('/orders/:orderNumber/accept', requireVendorAuth, async (req, res) => {
  try {
    const { orderNumber } = req.params;
    const { rows } = await pool.query(
      `SELECT * FROM vendor_orders WHERE order_number = $1 AND vendor_id = $2`,
      [orderNumber, req.vendor.id]
    );
    const vo = rows[0];
    if (!vo) return res.status(404).json({ error: 'Order not found for your shop' });

    // Idempotent accept — safe retry
    if (vo.vendor_status === 'accepted') {
      return res.json({
        ok: true,
        vendor_status: 'accepted',
        pickup_otp: null,
        note: 'Already accepted. Pickup OTP was issued on the first accept.',
      });
    }

    try {
      assertVendorTransition(vo.vendor_status, 'accepted');
    } catch (e) {
      if (e instanceof StateTransitionError) {
        return res.status(409).json({ error: e.message, from: e.from, to: e.to });
      }
      throw e;
    }

    let pickupOtpPlain = null;
    let pickupOtpHash = vo.otp_pickup_hash;
    if (!pickupOtpHash) {
      pickupOtpPlain = String(crypto.randomInt(1000, 10000));
      pickupOtpHash = await bcrypt.hash(pickupOtpPlain, 10);
    }

    await pool.query(
      `UPDATE vendor_orders
       SET vendor_status = 'accepted', otp_pickup_hash = $1
       WHERE id = $2`,
      [pickupOtpHash, vo.id]
    );
    await pool.query(
      `UPDATE order_groups
       SET order_status = 'in_progress'
       WHERE id = $1 AND order_status IN ('awaiting_vendor','awaiting_payment')`,
      [vo.order_group_id]
    );

    res.json({
      ok: true,
      vendor_status: 'accepted',
      pickup_otp: pickupOtpPlain,
      note: pickupOtpPlain
        ? 'Show this 4-digit code to the rider at pickup. It is shown only once.'
        : 'Already accepted. Pickup OTP was issued on the first accept.',
    });
  } catch (err) {
    console.error('Vendor accept error:', err.message);
    res.status(500).json({ error: 'Could not accept order' });
  }
});

// POST /vendor/orders/:orderNumber/reject
//   awaiting_vendor -> rejected   (restores stock)
//   Now also captures a cancellation reason (code + optional text),
//   propagates dispatch_status='cancelled', frees the rider, and writes
//   cancellation audit fields to both vendor_orders and order_groups.
const rejectReasonCodes = ['out_of_stock', 'shop_closed', 'item_unavailable', 'customer_request', 'other'];
const REASON_LABELS = {
  out_of_stock: 'Out of stock',
  shop_closed: 'Shop closed',
  item_unavailable: 'Item unavailable',
  customer_request: 'Customer requested',
  other: 'Other',
};

const rejectSchema = z.object({
  reason_code: z.enum(rejectReasonCodes).optional().nullable(),
  reason_text: z.string().max(500).optional().nullable(),
});

router.post('/orders/:orderNumber/reject', requireVendorAuth, async (req, res) => {
  const client = await pool.connect();
  try {
    const { orderNumber } = req.params;
    const parsed = rejectSchema.safeParse(req.body || {});
    if (!parsed.success) {
      await client.release();
      return res.status(400).json({ error: 'Invalid reason payload', details: parsed.error.issues });
    }
    const { reason_code, reason_text } = parsed.data;

    const label = reason_code ? (REASON_LABELS[reason_code] || reason_code) : 'Vendor cancelled';
    const combined = reason_text
      ? `${label} — ${reason_text}`
      : label;

    await client.query('BEGIN');

    const { rows } = await client.query(
      `SELECT * FROM vendor_orders WHERE order_number = $1 AND vendor_id = $2 FOR UPDATE`,
      [orderNumber, req.vendor.id]
    );
    const vo = rows[0];
    if (!vo) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Order not found' }); }

    try {
      assertVendorTransition(vo.vendor_status, 'rejected');
    } catch (e) {
      await client.query('ROLLBACK');
      if (e instanceof StateTransitionError) {
        return res.status(409).json({ error: e.message, from: e.from, to: e.to });
      }
      throw e;
    }

    // Restore stock
    const { rows: items } = await client.query(
      'SELECT product_id, quantity FROM order_items WHERE vendor_order_id = $1',
      [vo.id]
    );
    for (const it of items) {
      await client.query(
        `UPDATE products
         SET stock_qty = stock_qty + $1,
             available = CASE WHEN stock_qty + $1 > 0 THEN TRUE ELSE available END
         WHERE id = $2`,
        [it.quantity, it.product_id]
      );
    }

    // Update vendor_order: rejected + dispatch cancelled + reason fields
    // Note: dispatch_status may be 'unassigned' or 'assigned' (if a rider was
    // pre-assigned before the vendor acted). The state machine allows
    // 'cancelled' from all active states.
    const newDispatch = (vo.dispatch_status === 'assigned') ? 'cancelled' : 'cancelled';
    try {
      assertDispatchTransition(vo.dispatch_status, newDispatch);
    } catch (e) {
      // If dispatch already terminal, keep its value (shouldn't happen here)
      if (e instanceof StateTransitionError) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: e.message, from: e.from, to: e.to });
      }
      throw e;
    }

    await client.query(
      `UPDATE vendor_orders
       SET vendor_status = 'rejected',
           dispatch_status = $1,
           cancellation_code = $2,
           cancellation_reason = $3,
           cancelled_by = 'vendor',
           cancelled_at = NOW()
       WHERE id = $4`,
      [newDispatch, reason_code || null, combined, vo.id]
    );

    // Free the rider if one was assigned
    if (vo.rider_id) {
      const { rowCount: otherActive } = await client.query(
        `SELECT 1 FROM vendor_orders
         WHERE rider_id = $1
           AND dispatch_status IN ('assigned','accepted','picked_up','in_transit','out_for_delivery')
           AND id <> $2
         LIMIT 1`,
        [vo.rider_id, vo.id]
      );
      const { rowCount: otherLegacy } = await client.query(
        `SELECT 1 FROM orders
         WHERE rider_id = $1
           AND status NOT IN ('delivered','cancelled')
           AND order_number <> $2
         LIMIT 1`,
        [vo.rider_id, orderNumber]
      );
      if (otherActive === 0 && otherLegacy === 0) {
        await client.query(`UPDATE riders SET is_available = TRUE WHERE id = $1`, [vo.rider_id]);
      }
      // Clear the rider link on this order
      await client.query(
        `UPDATE vendor_orders SET rider_id = NULL, rider_name = NULL, rider_phone = NULL WHERE id = $1`,
        [vo.id]
      );
    }

    // Also clear mirror on legacy orders table (if this order also lives there)
    await client.query(
      `UPDATE orders
       SET status = 'cancelled', updated_at = NOW()
       WHERE order_number = $1`,
      [orderNumber]
    ).catch(() => {});

    // If no active siblings remain in the order_group → cancel the group
    const { rows: active } = await client.query(
      `SELECT COUNT(*)::int AS n FROM vendor_orders
       WHERE order_group_id = $1
         AND vendor_status NOT IN ('rejected', 'cancelled', 'fulfilled')`,
      [vo.order_group_id]
    );
    if (active[0].n === 0) {
      await client.query(
        `UPDATE order_groups
         SET order_status = 'cancelled',
             cancellation_code = $1,
             cancellation_reason = $2,
             cancelled_by = 'vendor',
             cancelled_at = NOW()
         WHERE id = $3`,
        [reason_code || null, combined, vo.order_group_id]
      );
    }

    await client.query('COMMIT');

    // Audit trail
    try {
      await addTrackingEvent(
        orderNumber,
        'cancelled',
        '',
        `Vendor cancelled — ${combined}`
      );
    } catch (e) {
      console.error('Vendor reject: addTrackingEvent failed', orderNumber, e.message);
    }

    // Notify admin + order room
    const io = getIO();
    if (io) {
      io.to('admin_room').emit('dispatch_update', {
        orderNumber,
        status: 'cancelled',
        reason: 'vendor_reject',
        cancellation_reason: combined,
      });
      io.to(`order:${orderNumber}`).emit('order_status', {
        order: orderNumber,
        status: 'cancelled',
        reason: 'vendor_reject',
        cancellation_reason: combined,
      });
      if (vo.rider_id) {
        io.to('admin_room').emit('rider_availability', {
          riderId: vo.rider_id,
          name: vo.rider_name || '',
          isAvailable: true,
        });
      }
    }

    res.json({
      ok: true,
      vendor_status: 'rejected',
      dispatch_status: newDispatch,
      stock_restored: items.length,
      cancellation_reason: combined,
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Vendor reject error:', err.message);
    res.status(500).json({ error: 'Could not reject order' });
  } finally {
    client.release();
  }
});

// POST /vendor/orders/:orderNumber/preparing   accepted -> preparing
router.post('/orders/:orderNumber/preparing', requireVendorAuth, async (req, res) => {
  try {
    const { orderNumber } = req.params;
    const { rows } = await pool.query(
      'SELECT * FROM vendor_orders WHERE order_number = $1 AND vendor_id = $2',
      [orderNumber, req.vendor.id]
    );
    const vo = rows[0];
    if (!vo) return res.status(404).json({ error: 'Order not found' });

    if (vo.vendor_status === 'preparing') {
      return res.json({ ok: true, vendor_status: 'preparing' });
    }

    try {
      assertVendorTransition(vo.vendor_status, 'preparing');
    } catch (e) {
      if (e instanceof StateTransitionError) return res.status(409).json({ error: e.message, from: e.from, to: e.to });
      throw e;
    }
    await pool.query(`UPDATE vendor_orders SET vendor_status='preparing' WHERE id=$1`, [vo.id]);
    res.json({ ok: true, vendor_status: 'preparing' });
  } catch (err) {
    console.error('Vendor preparing error:', err.message);
    res.status(500).json({ error: 'Could not mark preparing' });
  }
});

// POST /vendor/orders/:orderNumber/ready   preparing -> ready_for_pickup
router.post('/orders/:orderNumber/ready', requireVendorAuth, async (req, res) => {
  try {
    const { orderNumber } = req.params;
    const { rows } = await pool.query(
      'SELECT * FROM vendor_orders WHERE order_number = $1 AND vendor_id = $2',
      [orderNumber, req.vendor.id]
    );
    const vo = rows[0];
    if (!vo) return res.status(404).json({ error: 'Order not found' });

    if (vo.vendor_status === 'ready_for_pickup') {
      return res.json({ ok: true, vendor_status: 'ready_for_pickup' });
    }

    try {
      assertVendorTransition(vo.vendor_status, 'ready_for_pickup');
    } catch (e) {
      if (e instanceof StateTransitionError) return res.status(409).json({ error: e.message, from: e.from, to: e.to });
      throw e;
    }
    await pool.query(`UPDATE vendor_orders SET vendor_status='ready_for_pickup' WHERE id=$1`, [vo.id]);
    res.json({ ok: true, vendor_status: 'ready_for_pickup' });
  } catch (err) {
    console.error('Vendor ready error:', err.message);
    res.status(500).json({ error: 'Could not mark ready' });
  }
});

// ---------- Legacy orders endpoint (kept for backward compat) ----------
router.get('/orders', requireVendorAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT order_number, status, customer_phone, delivery_address, rider_name,
              rider_lat, rider_lng, total_amount, created_at
       FROM orders
       WHERE vendor_id = $1
       ORDER BY created_at DESC
       LIMIT 25`,
      [req.vendor.id]
    );
    res.json({ orders: result.rows });
  } catch (err) {
    console.error('Vendor orders error:', err.message);
    res.status(500).json({ error: 'Could not load orders' });
  }
});

// ---------- Public ----------
router.get('/public/list', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, name, slug, phone, whatsapp, address, lat, lng, is_open
       FROM vendors WHERE active = TRUE ORDER BY created_at DESC`
    );
    res.json({ vendors: result.rows });
  } catch (err) {
    console.error('Public vendor list error:', err.message);
    res.status(500).json({ error: 'Could not load vendors' });
  }
});

router.get('/public/:slug', async (req, res) => {
  try {
    const { slug } = req.params;
    const vRes = await pool.query(
      `SELECT id, name, slug, phone, whatsapp, address, lat, lng, is_open
       FROM vendors WHERE slug = $1 AND active = TRUE LIMIT 1`,
      [slug]
    );
    const vendor = vRes.rows[0];
    if (!vendor) return res.status(404).json({ error: 'Shop not found' });

    const pRes = await pool.query(
      `SELECT id, name, description, price, price_minor, image_url, available, stock_qty
       FROM products WHERE vendor_id = $1 AND available = TRUE ORDER BY created_at DESC`,
      [vendor.id]
    );

    res.json({ vendor, products: pRes.rows });
  } catch (err) {
    console.error('Public shop error:', err.message);
    res.status(500).json({ error: 'Could not load shop' });
  }
});

// ============================================================
// Phase E prep — Admin: commission settings support
// ============================================================

// GET /vendor/admin/list — admin: list vendors with commission_bps (for the settings UI)
router.get('/admin/list', requireAdmin, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, name, slug, phone, active, is_open, commission_bps
       FROM vendors ORDER BY name ASC`
    );
    res.json({ vendors: rows });
  } catch (err) {
    console.error('Admin vendor list error:', err.message);
    res.status(500).json({ error: 'Could not load vendors' });
  }
});

// PUT /vendor/admin/:vendorId/commission — admin sets per-vendor commission override.
// body: { commission_bps: number (0..10000) | null }   (null = use platform default)
router.put('/admin/:vendorId/commission', requireAdmin, async (req, res) => {
  try {
    const vendorId = Number(req.params.vendorId);
    if (!Number.isInteger(vendorId)) return res.status(400).json({ error: 'Invalid vendorId' });

    const { commission_bps } = req.body;
    let val;
    if (commission_bps === null || commission_bps === undefined) {
      val = null; // reset to platform default
    } else if (Number.isInteger(commission_bps) && commission_bps >= 0 && commission_bps <= 10000) {
      val = commission_bps;
    } else {
      return res.status(400).json({ error: 'commission_bps must be integer 0..10000, or null' });
    }

    const { rows } = await pool.query(
      `UPDATE vendors SET commission_bps = $1 WHERE id = $2
       RETURNING id, name, slug, commission_bps`,
      [val, vendorId]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Vendor not found' });
    res.json({ vendor: rows[0] });
  } catch (err) {
    console.error('Admin set vendor commission error:', err.message);
    res.status(500).json({ error: 'Could not set commission' });
  }
});

module.exports = router;