// src/routes/cart.js
const express = require('express');
const { z } = require('zod');
const pool = require('../db/pool');
const { optionalCustomerAuth } = require('../middleware/optionalCustomerAuth');
const { toMinor } = require('../utils/money');

const router = express.Router();
router.use(optionalCustomerAuth);

// Find or create a cart for this request's identity.
async function resolveCart(req, res) {
  const { userId, guestToken } = req.customer;

  if (userId) {
    const { rows } = await pool.query(
      'SELECT * FROM carts WHERE user_id = $1 LIMIT 1',
      [userId]
    );
    if (rows[0]) return rows[0];

    if (guestToken) {
      const { rows: guestRows } = await pool.query(
        'SELECT * FROM carts WHERE guest_token = $1 LIMIT 1',
        [guestToken]
      );
      const guestCart = guestRows[0];
      if (guestCart) {
        const { rows: userCartRows } = await pool.query(
          'INSERT INTO carts (user_id) VALUES ($1) RETURNING *',
          [userId]
        );
        const userCart = userCartRows[0];
        await pool.query(
          `INSERT INTO cart_items (cart_id, vendor_id, product_id, quantity, unit_price_minor, currency)
           SELECT $1, vendor_id, product_id, quantity, unit_price_minor, currency
           FROM cart_items WHERE cart_id = $2
           ON CONFLICT (cart_id, product_id) DO UPDATE
             SET quantity = cart_items.quantity + EXCLUDED.quantity`,
          [userCart.id, guestCart.id]
        );
        await pool.query('DELETE FROM carts WHERE id = $1', [guestCart.id]);
        return userCart;
      }
    }

    const { rows: created } = await pool.query(
      'INSERT INTO carts (user_id) VALUES ($1) RETURNING *',
      [userId]
    );
    return created[0];
  }

  const { rows } = await pool.query(
    'SELECT * FROM carts WHERE guest_token = $1 LIMIT 1',
    [guestToken]
  );
  if (rows[0]) return rows[0];

  const { rows: created } = await pool.query(
    'INSERT INTO carts (guest_token) VALUES ($1) RETURNING *',
    [guestToken]
  );
  return created[0];
}

async function loadCartPayload(cartId) {
  const { rows: items } = await pool.query(
    `SELECT ci.id, ci.vendor_id, ci.product_id, ci.quantity, ci.unit_price_minor, ci.currency,
            p.name AS product_name, p.image_url, p.available AS product_available,
            v.name AS vendor_name, v.slug AS vendor_slug
     FROM cart_items ci
     JOIN products p ON p.id = ci.product_id
     JOIN vendors  v ON v.id = ci.vendor_id
     WHERE ci.cart_id = $1
     ORDER BY ci.vendor_id, ci.added_at`,
    [cartId]
  );

  const byVendor = {};
  let subtotalMinor = 0;
  for (const it of items) {
    const line = it.unit_price_minor * it.quantity;
    subtotalMinor += line;
    const vid = it.vendor_id;
    if (!byVendor[vid]) {
      byVendor[vid] = {
        vendor_id: vid,
        vendor_name: it.vendor_name,
        vendor_slug: it.vendor_slug,
        items: [],
        subtotal_minor: 0,
      };
    }
    byVendor[vid].items.push({
      id: it.id,
      product_id: it.product_id,
      product_name: it.product_name,
      image_url: it.image_url,
      product_available: it.product_available,
      quantity: it.quantity,
      unit_price_minor: it.unit_price_minor,
      line_total_minor: line,
      currency: it.currency,
    });
    byVendor[vid].subtotal_minor += line;
  }

  return {
    items: items.map(it => ({
      id: it.id,
      product_id: it.product_id,
      product_name: it.product_name,
      vendor_id: it.vendor_id,
      vendor_name: it.vendor_name,
      quantity: it.quantity,
      unit_price_minor: it.unit_price_minor,
      line_total_minor: it.unit_price_minor * it.quantity,
      currency: it.currency,
    })),
    by_vendor: Object.values(byVendor),
    subtotal_minor: subtotalMinor,
    currency: 'GMD',
  };
}

// GET /cart
router.get('/', async (req, res, next) => {
  try {
    const cart = await resolveCart(req, res);
    const payload = await loadCartPayload(cart.id);
    res.json({ cart_id: cart.id, ...payload });
  } catch (err) { next(err); }
});

const addSchema = z.object({
  product_id: z.number().int().positive(),
  quantity: z.number().int().positive().max(999).default(1),
});

// POST /cart/items
router.post('/items', async (req, res, next) => {
  try {
    const parsed = addSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid body', details: parsed.error.flatten() });
    }
    const { product_id, quantity } = parsed.data;

    const { rows: prodRows } = await pool.query(
      `SELECT p.id, p.vendor_id, p.price, p.price_minor, p.available, v.active AS vendor_active
       FROM products p JOIN vendors v ON v.id = p.vendor_id
       WHERE p.id = $1`,
      [product_id]
    );
    const prod = prodRows[0];
    if (!prod) return res.status(404).json({ error: 'Product not found' });
    if (!prod.vendor_active) return res.status(400).json({ error: 'Vendor is not active' });
    if (!prod.available) return res.status(400).json({ error: 'Product is unavailable' });

    let unitMinor = prod.price_minor;
    if (!unitMinor || unitMinor === 0) {
      unitMinor = toMinor(prod.price || 0);
    }

    const cart = await resolveCart(req, res);

    await pool.query(
      `INSERT INTO cart_items (cart_id, vendor_id, product_id, quantity, unit_price_minor, currency)
       VALUES ($1, $2, $3, $4, $5, 'GMD')
       ON CONFLICT (cart_id, product_id) DO UPDATE
         SET quantity = cart_items.quantity + EXCLUDED.quantity`,
      [cart.id, prod.vendor_id, product_id, quantity, unitMinor]
    );

    const payload = await loadCartPayload(cart.id);
    res.json({ cart_id: cart.id, ...payload });
  } catch (err) { next(err); }
});

const patchSchema = z.object({
  quantity: z.number().int().min(0).max(999),
});

// PATCH /cart/items/:id
router.patch('/items/:id', async (req, res, next) => {
  try {
    const parsed = patchSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid body', details: parsed.error.flatten() });
    }
    const { quantity } = parsed.data;
    const itemId = Number(req.params.id);
    if (!Number.isInteger(itemId)) return res.status(400).json({ error: 'Invalid item id' });

    const cart = await resolveCart(req, res);

    const { rows: owned } = await pool.query(
      'SELECT id FROM cart_items WHERE id = $1 AND cart_id = $2',
      [itemId, cart.id]
    );
    if (!owned[0]) return res.status(404).json({ error: 'Cart item not found' });

    if (quantity === 0) {
      await pool.query('DELETE FROM cart_items WHERE id = $1', [itemId]);
    } else {
      await pool.query('UPDATE cart_items SET quantity = $1 WHERE id = $2', [quantity, itemId]);
    }

    const payload = await loadCartPayload(cart.id);
    res.json({ cart_id: cart.id, ...payload });
  } catch (err) { next(err); }
});

// DELETE /cart/items/:id
router.delete('/items/:id', async (req, res, next) => {
  try {
    const itemId = Number(req.params.id);
    if (!Number.isInteger(itemId)) return res.status(400).json({ error: 'Invalid item id' });

    const cart = await resolveCart(req, res);
    const { rowCount } = await pool.query(
      'DELETE FROM cart_items WHERE id = $1 AND cart_id = $2',
      [itemId, cart.id]
    );
    if (!rowCount) return res.status(404).json({ error: 'Cart item not found' });

    const payload = await loadCartPayload(cart.id);
    res.json({ cart_id: cart.id, ...payload });
  } catch (err) { next(err); }
});

// DELETE /cart
router.delete('/', async (req, res, next) => {
  try {
    const cart = await resolveCart(req, res);
    await pool.query('DELETE FROM cart_items WHERE cart_id = $1', [cart.id]);
    const payload = await loadCartPayload(cart.id);
    res.json({ cart_id: cart.id, ...payload });
  } catch (err) { next(err); }
});

module.exports = router;