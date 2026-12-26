// src/services/checkoutService.js
// Shared checkout logic — used by POST /checkout route and WhatsApp flow.
// Runs the whole flow inside one transaction (BEGIN … COMMIT).
//
// performCheckout({ source, userId, guestToken, customerPhone, customerName, items, deliveryAddress, deliveryLat, deliveryLng, deliveryFeeMinor, deliveryZoneId, pickupAddress, pickupLat, pickupLng, notes, idempotencyKey })
//
// items: [{ product_id, quantity }]  — must be an array of cart-like items
// Returns:
//   { order_group, vendor_orders: [...], delivery_otp, subtotal_minor, delivery_fee_minor, total_minor }
// Throws an Error with .status (e.g. 400/404) on business-level failures.

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const pool = require('../db/pool');
const { toMinor } = require('../utils/money');
const { getSetting } = require('./settingsService');
const { signTrackingToken } = require('./orderService');

function genOtp() {
  return String(crypto.randomInt(1000, 10000));
}

function genOrderNumber() {
  return 'YEG-' + crypto.randomBytes(16).toString('hex');
}

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

async function performCheckout(input) {
  const {
    source = 'web',
    userId = null,
    guestToken = null,
    customerPhone = null,
    customerName = null,
    items = [],               // [{ product_id, quantity }]
    deliveryAddress = null,
    deliveryLat = null,
    deliveryLng = null,
    deliveryFeeMinor = 0,
    deliveryZoneId = null,
    pickupAddress = null,
    pickupLat = null,
    pickupLng = null,
    notes = null,
    idempotencyKey = null,
  } = input || {};

  if (!Array.isArray(items) || items.length === 0) {
    throw httpError(400, 'Cart is empty');
  }
  if (!deliveryAddress) {
    throw httpError(400, 'delivery_address required');
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // 1) Lock products + load details (incl. vendor shop info for pickup derivation)
    const productIds = items.map(i => i.product_id);
    const { rows: prodRows } = await client.query(
      `SELECT p.id, p.vendor_id, p.name, p.price, p.price_minor, p.available, p.stock_qty,
              v.active AS v_active, v.commission_bps AS v_bps, v.name AS v_name,
              v.address AS v_address, v.lat AS v_lat, v.lng AS v_lng
       FROM products p
       JOIN vendors v ON v.id = p.vendor_id
       WHERE p.id = ANY($1::int[])
       FOR UPDATE OF p`,
      [productIds]
    );

    const prodMap = new Map(prodRows.map(p => [p.id, p]));

    // 2) Validate + compute per-vendor totals
    const perVendor = new Map();
    for (const it of items) {
      const p = prodMap.get(it.product_id);
      if (!p) throw httpError(404, `Product ${it.product_id} not found`);
      if (!p.v_active) throw httpError(400, `Vendor is not active: ${p.v_name}`);
      if (!p.available) throw httpError(400, `Product unavailable: ${p.name}`);
      if (p.stock_qty < it.quantity) {
        throw httpError(400, `Insufficient stock for ${p.name} (have ${p.stock_qty})`);
      }

      const unitMinor = p.price_minor > 0 ? p.price_minor : toMinor(p.price || 0);
      const lineMinor = unitMinor * it.quantity;

      if (!perVendor.has(p.vendor_id)) {
        perVendor.set(p.vendor_id, {
          vendor_id: p.vendor_id,
          vendor_name: p.v_name,
          vendor_address: p.v_address,
          vendor_lat: p.v_lat,
          vendor_lng: p.v_lng,
          commission_bps: p.v_bps,          // null = use platform default (resolved below)
          subtotal_minor: 0,
          items: [],
        });
      }
      const v = perVendor.get(p.vendor_id);
      v.subtotal_minor += lineMinor;
      v.items.push({ product_id: p.id, product_name: p.name, quantity: it.quantity, unit_minor: unitMinor, line_minor: lineMinor });
    }

    // 3) Compute commission snapshot + subtotal
    const defaultCommissionBps = Number(await getSetting('default_commission_bps', '0')) || 0;
    let subtotalMinor = 0;
    for (const v of perVendor.values()) {
      const effectiveBps = (v.commission_bps === null || v.commission_bps === undefined)
        ? defaultCommissionBps
        : v.commission_bps;
      v.commission_bps = effectiveBps;
      v.commission_minor = Math.round((v.subtotal_minor * effectiveBps) / 10000);
      v.vendor_payout_minor = v.subtotal_minor - v.commission_minor;
      subtotalMinor += v.subtotal_minor;
    }
    const totalMinor = subtotalMinor + (deliveryFeeMinor || 0);

    // 3b) Derive group-level pickup from the vendor(s).
    // Single-vendor cart → use that vendor's shop address/lat/lng.
    // Multi-vendor cart → 'Multi-vendor pickup' (no single destination).
    let groupPickupAddress = pickupAddress || 'Multi-vendor pickup';
    let groupPickupLat = pickupLat ?? null;
    let groupPickupLng = pickupLng ?? null;
    if (!pickupAddress && perVendor.size === 1) {
      const v = Array.from(perVendor.values())[0];
      groupPickupAddress = v.vendor_address || v.vendor_name || 'Shop pickup';
      groupPickupLat = v.vendor_lat ?? null;
      groupPickupLng = v.vendor_lng ?? null;
    }

    // 4) Create order_group
    const groupNumber = 'GRP-' + crypto.randomBytes(12).toString('hex');
    const deliveryOtpPlain = genOtp();
    const deliveryOtpHash = await bcrypt.hash(deliveryOtpPlain, 10);

    const { rows: grpRows } = await client.query(
      `INSERT INTO order_groups (
         order_group_number, customer_user_id, customer_phone, customer_name,
         pickup_address, delivery_address,
         pickup_lat, pickup_lng, delivery_lat, delivery_lng,
         delivery_zone_id, delivery_fee_minor, subtotal_minor, total_minor, currency,
         payment_status, order_status, source,
         idempotency_key, otp_delivery_hash
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'GMD','unpaid','awaiting_vendor',$15,$16,$17)
       RETURNING *`,
      [
        groupNumber, userId || null, customerPhone || guestToken || 'unknown', customerName,
        groupPickupAddress,
        deliveryAddress,
        groupPickupLat, groupPickupLng, deliveryLat ?? null, deliveryLng ?? null,
        deliveryZoneId || null, deliveryFeeMinor || 0, subtotalMinor, totalMinor,
        source, idempotencyKey, deliveryOtpHash,
      ]
    );
    const group = grpRows[0];

    // 5) Create one vendor_order per vendor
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
        [group.id, orderNumber, v.vendor_id, v.subtotal_minor, v.commission_bps, v.commission_minor, v.vendor_payout_minor]
      );
      const vo = voRows[0];

      for (const it of v.items) {
        await client.query(
          `INSERT INTO order_items (
             order_number, product_id, product_name, unit_price, quantity,
             unit_price_minor, line_total_minor, order_group_id, vendor_order_id, vendor_id
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [
            orderNumber, it.product_id, it.product_name,
            it.unit_minor / 100, it.quantity,
            it.unit_minor, it.line_minor,
            group.id, vo.id, v.vendor_id,
          ]
        );

        await client.query(
          `UPDATE products
           SET stock_qty = stock_qty - $1,
               available = CASE WHEN stock_qty - $1 <= 0 THEN FALSE ELSE available END
           WHERE id = $2`,
          [it.quantity, it.product_id]
        );
      }

      // Signed tracking URL — so the buyer can open the track page directly after checkout
      const sig = signTrackingToken(orderNumber);
      const baseUrl = process.env.BASE_URL || 'https://yegg-backend-production.up.railway.app';
      const trackUrl = `${baseUrl}/track-map.html?order=${encodeURIComponent(orderNumber)}&sig=${sig}`;

      createdVendorOrders.push({
        vendor_order_id: vo.id,
        order_number: vo.order_number,
        vendor_id: v.vendor_id,
        vendor_name: v.vendor_name,
        subtotal_minor: v.subtotal_minor,
        commission_minor: v.commission_minor,
        vendor_payout_minor: v.vendor_payout_minor,
        item_count: v.items.length,
        sig,
        trackUrl,
      });
    }

    await client.query('COMMIT');

    return {
      order_group: group,
      vendor_orders: createdVendorOrders,
      delivery_otp: deliveryOtpPlain,
      subtotal_minor: subtotalMinor,
      delivery_fee_minor: deliveryFeeMinor || 0,
      total_minor: totalMinor,
      currency: 'GMD',
    };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

module.exports = { performCheckout, genOtp, genOrderNumber };