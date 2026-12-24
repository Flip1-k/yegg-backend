const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { z } = require('zod');
const pool = require('../db/pool');
const { jwtSecret } = require('../config/env');
const { requireVendorAuth } = require('../middleware/auth');

const router = express.Router();

function slugify(text) {
  return text
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}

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
    let baseSlug = slugify(name) || 'vendor';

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
      },
      token,
    });
  } catch (err) {
    console.error('Vendor login error:', err.message);
    res.status(500).json({ error: 'Could not login' });
  }
});

router.get('/me', requireVendorAuth, async (req, res) => {
  const result = await pool.query(
    `SELECT id, name, slug, phone, whatsapp, address, lat, lng, active, created_at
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
         lng = $7
       WHERE id = $8
       RETURNING id, name, slug, phone, whatsapp, address, lat, lng, active, created_at`,
      [
        newName,
        newSlug,
        d.phone !== undefined ? (d.phone || null) : v.phone,
        d.whatsapp !== undefined ? (d.whatsapp || null) : v.whatsapp,
        d.address !== undefined ? (d.address || null) : v.address,
        d.lat !== undefined ? d.lat : v.lat,
        d.lng !== undefined ? d.lng : v.lng,
        req.vendor.id,
      ]
    );

    res.json({ vendor: result.rows[0] });
  } catch (err) {
    console.error('Update vendor error:', err.message);
    res.status(500).json({ error: 'Could not update shop details' });
  }
});

const productSchema = z.object({
  name: z.string().min(1).max(160),
  description: z.string().max(1000).optional().or(z.literal('')),
  price: z.number().nonnegative(),
  image_url: z.string().max(500000).optional().or(z.literal('')),
  available: z.boolean().optional(),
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

    const { name, description, price, image_url, available } = parsed.data;
    const result = await pool.query(
      `INSERT INTO products (vendor_id, name, description, price, image_url, available)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [req.vendor.id, name, description || null, price, image_url || null, available ?? true]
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

    const result = await pool.query(
      `UPDATE products SET
         name = $1,
         description = $2,
         price = $3,
         image_url = $4,
         available = $5
       WHERE id = $6 AND vendor_id = $7
       RETURNING *`,
      [
        d.name ?? p.name,
        d.description !== undefined ? (d.description || null) : p.description,
        d.price ?? p.price,
        d.image_url !== undefined ? (d.image_url || null) : p.image_url,
        d.available ?? p.available,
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

router.get('/public/list', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, name, slug, phone, whatsapp, address, lat, lng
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
      `SELECT id, name, slug, phone, whatsapp, address, lat, lng
       FROM vendors WHERE slug = $1 AND active = TRUE LIMIT 1`,
      [slug]
    );
    const vendor = vRes.rows[0];
    if (!vendor) return res.status(404).json({ error: 'Shop not found' });

    const pRes = await pool.query(
      `SELECT id, name, description, price, image_url, available
       FROM products WHERE vendor_id = $1 AND available = TRUE ORDER BY created_at DESC`,
      [vendor.id]
    );

    res.json({ vendor, products: pRes.rows });
  } catch (err) {
    console.error('Public shop error:', err.message);
    res.status(500).json({ error: 'Could not load shop' });
  }
});

module.exports = router;