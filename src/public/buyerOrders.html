const express = require('express');
const { z } = require('zod');
const pool = require('../db/pool');
const { signTrackingToken } = require('../services/orderService');

const router = express.Router();

const checkoutSchema = z.object({
  vendorSlug: z.string().min(1),
  customerPhone: z.string().min(5).max(32),
  deliveryAddress: z.string().min(3).max(300),
  deliveryLat: z.number().optional().nullable(),
  deliveryLng: z.number().optional().nullable(),
  notes: z.string().max(500).optional().or(z.literal('')),
  items: z.array(
    z.object({
      productId: z.number().int().positive(),
      quantity: z.number().int().positive().max(100),
    })
  ).min(1),
});

router.post('/web-checkout', async (req, res) => {
  const client = await pool.connect();
  try {
    const parsed = checkoutSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid checkout data', details: parsed.error.issues });
    }

    const {
      vendorSlug,
      customerPhone,
      deliveryAddress,
      deliveryLat,
      deliveryLng,
      notes,
      items,
    } = parsed.data;

    const vRes = await client.query(
      `SELECT * FROM vendors WHERE slug = $1 AND active = TRUE LIMIT 1`,
      [vendorSlug]
    );
    const vendor = vRes.rows[0];
    if (!vendor) return res.status(404).json({ error: 'Vendor not found' });

    const productIds = items.map((i) => i.productId);
    const pRes = await client.query(
      `SELECT * FROM products WHERE vendor_id = $1 AND id = ANY($2::int[])`,
      [vendor.id, productIds]
    );
    const productMap = new Map(pRes.rows.map((p) => [p.id, p]));

    let total = 0;
    const lineItems = [];
    for (const item of items) {
      const prod = productMap.get(item.productId);
      if (!prod || !prod.available) {
        return res.status(400).json({ error: `Product ${item.productId} unavailable` });
      }
      const unitPrice = Number(prod.price);
      total += unitPrice * item.quantity;
      lineItems.push({
        productId: prod.id,
        productName: prod.name,
        unitPrice,
        quantity: item.quantity,
      });
    }

    await client.query('BEGIN');

    const orderNumber = `YEG-${require('crypto').randomBytes(16).toString('hex')}-${Date.now().toString(36)}`;
    await client.query(
      `INSERT INTO orders (
        order_number, customer_phone, pickup_address, delivery_address, description,
        status, vendor_id, order_source, total_amount,
        pickup_lat, pickup_lng, delivery_lat, delivery_lng, created_at
      ) VALUES ($1,$2,$3,$4,$5,'pending',$6,'web',$7,$8,$9,$10,$11,NOW())`,
      [
        orderNumber,
        customerPhone,
        vendor.address || vendor.name,
        deliveryAddress,
        notes || `Web order from ${vendor.name}`,
        vendor.id,
        total,
        vendor.lat,
        vendor.lng,
        deliveryLat ?? null,
        deliveryLng ?? null,
      ]
    );

    for (const li of lineItems) {
      await client.query(
        `INSERT INTO order_items (order_number, product_id, product_name, unit_price, quantity)
         VALUES ($1,$2,$3,$4,$5)`,
        [orderNumber, li.productId, li.productName, li.unitPrice, li.quantity]
      );
    }

    await client.query(
      `INSERT INTO tracking_events (order_number, status, location, note, created_at)
       VALUES ($1,'pending',$2,$3,NOW())`,
      [orderNumber, vendor.address || vendor.name, 'Order placed via web storefront']
    );

    await client.query('COMMIT');

    const sig = signTrackingToken(orderNumber);
    const baseUrl = process.env.BASE_URL || 'https://yegg-backend-production.up.railway.app';
    const trackUrl = `${baseUrl}/track-map.html?order=${orderNumber}&sig=${sig}`;

    res.status(201).json({
      orderNumber,
      sig,
      total,
      trackUrl,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Web checkout error:', err.message);
    res.status(500).json({ error: 'Could not place order' });
  } finally {
    client.release();
  }
});

router.get('/:orderNumber/items', async (req, res) => {
  const { orderNumber } = req.params;
  const result = await pool.query(
    `SELECT product_name, unit_price, quantity FROM order_items WHERE order_number = $1`,
    [orderNumber]
  );
  res.json({ items: result.rows });
});

module.exports = router;