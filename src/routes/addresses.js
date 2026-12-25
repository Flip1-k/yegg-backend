// src/routes/addresses.js
const express = require('express');
const { z } = require('zod');
const pool = require('../db/pool');
const { requireAuth } = require('../middleware/requireAuth');

const router = express.Router();
router.use(requireAuth('customer'));

const addressSchema = z.object({
  label: z.string().max(60).optional().nullable(),
  full_address: z.string().min(2).max(500),
  lat: z.number().nullable().optional(),
  lng: z.number().nullable().optional(),
  phone: z.string().max(32).optional().nullable(),
  is_default: z.boolean().optional(),
});

function shape(row) {
  return {
    id: row.id,
    label: row.label,
    full_address: row.full_address,
    lat: row.lat,
    lng: row.lng,
    phone: row.phone,
    is_default: row.is_default,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

// GET /addresses — list my addresses
router.get('/', async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT * FROM customer_addresses WHERE user_id = $1
       ORDER BY is_default DESC, created_at DESC`,
      [req.user.sub]
    );
    res.json({ addresses: rows.map(shape) });
  } catch (err) { next(err); }
});

// POST /addresses — create
router.post('/', async (req, res, next) => {
  try {
    const parsed = addressSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid body', details: parsed.error.flatten() });
    }
    const { label, full_address, lat, lng, phone, is_default } = parsed.data;

    // If this is the first address or is_default is true, unset any existing default in the same tx
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (is_default) {
        await client.query(
          'UPDATE customer_addresses SET is_default = FALSE WHERE user_id = $1',
          [req.user.sub]
        );
      }
      const { rows: cntRows } = await client.query(
        'SELECT COUNT(*)::int AS n FROM customer_addresses WHERE user_id = $1',
        [req.user.sub]
      );
      const forceDefault = is_default || cntRows[0].n === 0;

      const { rows } = await client.query(
        `INSERT INTO customer_addresses (user_id, label, full_address, lat, lng, phone, is_default)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [req.user.sub, label || null, full_address, lat ?? null, lng ?? null, phone || null, forceDefault]
      );
      await client.query('COMMIT');
      res.status(201).json({ address: shape(rows[0]) });
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  } catch (err) { next(err); }
});

// PATCH /addresses/:id
router.patch('/:id', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid id' });

    const parsed = addressSchema.partial().safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid body', details: parsed.error.flatten() });
    }

    const { rows: owned } = await pool.query(
      'SELECT * FROM customer_addresses WHERE id = $1 AND user_id = $2',
      [id, req.user.sub]
    );
    if (!owned[0]) return res.status(404).json({ error: 'Address not found' });

    const { label, full_address, lat, lng, phone, is_default } = parsed.data;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (is_default) {
        await client.query(
          'UPDATE customer_addresses SET is_default = FALSE WHERE user_id = $1 AND id <> $2',
          [req.user.sub, id]
        );
      }
      const { rows } = await client.query(
        `UPDATE customer_addresses SET
           label        = COALESCE($1, label),
           full_address = COALESCE($2, full_address),
           lat          = COALESCE($3, lat),
           lng          = COALESCE($4, lng),
           phone        = COALESCE($5, phone),
           is_default   = COALESCE($6, is_default)
         WHERE id = $7 AND user_id = $8
         RETURNING *`,
        [
          label ?? null, full_address ?? null, lat ?? null, lng ?? null, phone ?? null,
          is_default === undefined ? null : is_default,
          id, req.user.sub,
        ]
      );
      await client.query('COMMIT');
      res.json({ address: shape(rows[0]) });
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  } catch (err) { next(err); }
});

// DELETE /addresses/:id
router.delete('/:id', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid id' });

    const { rows: owned } = await pool.query(
      'SELECT * FROM customer_addresses WHERE id = $1 AND user_id = $2',
      [id, req.user.sub]
    );
    if (!owned[0]) return res.status(404).json({ error: 'Address not found' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const wasDefault = owned[0].is_default;
      await client.query('DELETE FROM customer_addresses WHERE id = $1 AND user_id = $2', [id, req.user.sub]);
      if (wasDefault) {
        // Promote most recent remaining address to default
        await client.query(
          `UPDATE customer_addresses SET is_default = TRUE
           WHERE id = (SELECT id FROM customer_addresses WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1)`,
          [req.user.sub]
        );
      }
      await client.query('COMMIT');
      res.json({ ok: true });
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  } catch (err) { next(err); }
});

module.exports = router;