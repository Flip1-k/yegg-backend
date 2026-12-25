// src/services/whatsappService.js
const twilio = require('twilio');
const {
  twilioAccountSid,
  twilioAuthToken,
  twilioWhatsAppFrom,
  baseUrl,
} = require('../config/env');
const pool = require('../db/pool');
const { performCheckout } = require('./checkoutService');
const { signTrackingToken } = require('./orderService');

const client = twilio(twilioAccountSid, twilioAuthToken);

const TWILIO_CONTENT_ENABLED = (process.env.TWILIO_CONTENT_ENABLED || 'false') === 'true';
const TWILIO_MESSAGING_SERVICE_SID = process.env.TWILIO_MESSAGING_SERVICE_SID || null;
const SANDBOX_JOIN_CODE = process.env.WHATSAPP_SANDBOX_JOIN_CODE || '';

const ITEMS_PER_PAGE = 9;
const SESSION_IDLE_TTL_MIN = 30;

// ============================================================
// Twilio send helpers
// ============================================================
function formatTo(to) {
  return to.startsWith('whatsapp:') ? to : `whatsapp:${to}`;
}

async function sendText(to, body) {
  try {
    await client.messages.create({
      from: twilioWhatsAppFrom,
      to: formatTo(to),
      body,
    });
  } catch (e) {
    console.error('Twilio sendText error:', e.message);
  }
}

async function sendListPicker(to, { header, body, rows, footer }) {
  if (!TWILIO_CONTENT_ENABLED) {
    return sendListPickerAsText(to, { header, body, rows, footer });
  }
  try {
    const contentSid = process.env.TWILIO_CONTENT_SID_LIST || null;
    if (!contentSid || !TWILIO_MESSAGING_SERVICE_SID) {
      return sendListPickerAsText(to, { header, body, rows, footer });
    }
    await client.messages.create({
      messagingServiceSid: TWILIO_MESSAGING_SERVICE_SID,
      to: formatTo(to),
      contentSid,
      contentVariables: JSON.stringify({ 1: header || '', 2: body || '' }),
    });
  } catch (e) {
    console.error('Content API list-picker error, falling back to text:', e.message);
    return sendListPickerAsText(to, { header, body, rows, footer });
  }
}

async function sendListPickerAsText(to, { header, body, rows, footer }) {
  const lines = [];
  if (header) lines.push(`*${header}*`);
  if (body) lines.push(body);
  lines.push('');
  rows.forEach((r, i) => {
    lines.push(`${i + 1}. ${r.title}${r.description ? ' — ' + r.description : ''}`);
  });
  if (footer) lines.push('', footer);
  await sendText(to, lines.join('\n'));
}

// ============================================================
// Session helpers (Postgres)
// ============================================================
async function getSession(phone) {
  const { rows } = await pool.query('SELECT * FROM whatsapp_sessions WHERE phone = $1', [phone]);
  return rows[0] || null;
}

async function saveSession(phone, state, context, messageSid) {
  const ctx = context ? JSON.stringify(context) : '{}';
  await pool.query(
    `INSERT INTO whatsapp_sessions (phone, state, context, last_message_at, last_message_sid)
     VALUES ($1, $2, $3::jsonb, NOW(), $4)
     ON CONFLICT (phone) DO UPDATE SET
       state = EXCLUDED.state,
       context = EXCLUDED.context,
       last_message_at = NOW(),
       last_message_sid = EXCLUDED.last_message_sid`,
    [phone, state, ctx, messageSid || null]
  );
}

async function clearSession(phone) {
  await pool.query('DELETE FROM whatsapp_sessions WHERE phone = $1', [phone]);
}

async function isIn24hWindow(phone) {
  const s = await getSession(phone);
  if (!s || !s.last_message_at) return false;
  const last = new Date(s.last_message_at).getTime();
  return Date.now() - last < 24 * 60 * 60 * 1000;
}

// ============================================================
// MessageSid dedup
// ============================================================
async function claimMessageSid(messageSid, phone) {
  if (!messageSid) return true;
  const { rowCount } = await pool.query(
    `INSERT INTO twilio_message_events (message_sid, direction, phone, status)
     VALUES ($1, 'inbound', $2, 'received')
     ON CONFLICT (message_sid) DO NOTHING`,
    [messageSid, phone || null]
  );
  return rowCount > 0;
}

async function markProcessed(messageSid) {
  if (!messageSid) return;
  await pool.query(
    'UPDATE twilio_message_events SET processed_at = NOW() WHERE message_sid = $1',
    [messageSid]
  );
}

// ============================================================
// Cart / context helpers
// ============================================================
function newContext() {
  return { cart: [], vendor_slug: null, vendor_id: null, vendor_name: null, pending_qty_product: null };
}

function parseNumberChoice(text) {
  const n = parseInt(String(text).trim(), 10);
  if (!Number.isFinite(n)) return null;
  return n;
}

// ============================================================
// Vendor / product listing
// ============================================================
async function listVendors(page = 0) {
  const offset = page * ITEMS_PER_PAGE;
  const { rows } = await pool.query(
    `SELECT id, name, slug, address FROM vendors WHERE active = TRUE ORDER BY name ASC LIMIT $1 OFFSET $2`,
    [ITEMS_PER_PAGE + 1, offset]
  );
  const hasMore = rows.length > ITEMS_PER_PAGE;
  const page_rows = rows.slice(0, ITEMS_PER_PAGE);
  return { vendors: page_rows, page, hasMore };
}

async function listProducts(vendorId, page = 0) {
  const offset = page * ITEMS_PER_PAGE;
  const { rows } = await pool.query(
    `SELECT id, name, price, price_minor, stock_qty FROM products
     WHERE vendor_id = $1 AND available = TRUE ORDER BY name ASC LIMIT $2 OFFSET $3`,
    [vendorId, ITEMS_PER_PAGE + 1, offset]
  );
  const hasMore = rows.length > ITEMS_PER_PAGE;
  return { products: rows.slice(0, ITEMS_PER_PAGE), page, hasMore };
}

// ============================================================
// Flow steps
// ============================================================
async function showMainMenu(phone) {
  const welcome = SANDBOX_JOIN_CODE
    ? `Welcome to Yegg Delivery 🛵\nReply with a number:\n1. 🛒 Start a new order\n2. 📦 Track last order\n3. 🧺 View cart\n4. ❓ Help`
    : `Welcome to Yegg Delivery 🛵\nReply with a number:\n1. 🛒 Start a new order\n2. 📦 Track last order\n3. 🧺 View cart\n4. ❓ Help`;
  await sendText(phone, welcome);
  await saveSession(phone, 'main_menu', newContext());
}

async function showVendorList(phone, page = 0) {
  const { vendors, page: p, hasMore } = await listVendors(page);
  if (!vendors.length) {
    await sendText(phone, 'No shops available right now.');
    await showMainMenu(phone);
    return;
  }
  const rows = vendors.map(v => ({ title: v.name, description: v.address || '' }));
  if (hasMore) rows.push({ title: 'Next page', description: '' });
  await sendListPicker(phone, {
    header: 'Shops',
    body: 'Pick a shop (reply with a number):',
    rows,
    footer: 'Reply 0 to cancel.',
  });
  await saveSession(phone, 'vendor_list', { ...newContext(), page: p, vendor_list: vendors });
}

async function showProductList(phone, vendor, page = 0) {
  const { products, page: p, hasMore } = await listProducts(vendor.id, page);
  if (!products.length) {
    await sendText(phone, `${vendor.name} has no products available right now.`);
    await showVendorList(phone, 0);
    return;
  }
  const rows = products.map(pr => ({
    title: pr.name,
    description: `${(pr.price_minor / 100).toFixed(2)} GMD`,
  }));
  if (hasMore) rows.push({ title: 'Next page', description: '' });
  await sendListPicker(phone, {
    header: vendor.name,
    body: 'Pick a product (reply with a number):',
    rows,
    footer: 'Reply 0 to go back, or "cart" to view cart.',
  });
  await saveSession(phone, 'product_list', {
    cart: [],
    vendor_id: vendor.id,
    vendor_name: vendor.name,
    vendor_slug: vendor.slug,
    products,
    page: p,
    pending_qty_product: null,
  });
}

async function showCart(phone, ctx) {
  if (!ctx.cart || ctx.cart.length === 0) {
    await sendText(phone, '🛒 Your cart is empty. Reply "order" to start a new order.');
    return;
  }
  const lines = ['🧺 *Your cart*'];
  let subtotal = 0;
  ctx.cart.forEach((c, i) => {
    subtotal += c.unit_minor * c.quantity;
    lines.push(`${i + 1}. ${c.name} x ${c.quantity} = ${(c.unit_minor * c.quantity / 100).toFixed(2)} GMD`);
  });
  lines.push('', `Subtotal: ${(subtotal / 100).toFixed(2)} GMD`);
  lines.push('', 'Reply:\n"checkout" to proceed\n"clear" to empty cart\n"order" to keep shopping');
  await sendText(phone, lines.join('\n'));
}

// ============================================================
// Confirm + checkout
// ============================================================
async function showConfirm(phone, ctx) {
  if (!ctx.cart || !ctx.cart.length) {
    await sendText(phone, 'Your cart is empty.');
    await showMainMenu(phone);
    return;
  }
  const lines = ['📦 *Confirm order*'];
  let subtotal = 0;
  ctx.cart.forEach(c => {
    subtotal += c.unit_minor * c.quantity;
    lines.push(`• ${c.name} x ${c.quantity} = ${(c.unit_minor * c.quantity / 100).toFixed(2)} GMD`);
  });
  lines.push('', `Subtotal: ${(subtotal / 100).toFixed(2)} GMD`);
  lines.push('', `Delivery: ${ctx.delivery_address || '—'}`);
  lines.push('');
  lines.push('Reply "yes" to place order, "no" to cancel.');
  await sendText(phone, lines.join('\n'));
}

async function doCheckout(phone, ctx) {
  try {
    const result = await performCheckout({
      source: 'whatsapp',
      customerPhone: phone,
      items: ctx.cart.map(c => ({ product_id: c.product_id, quantity: c.quantity })),
      deliveryAddress: ctx.delivery_address || 'WhatsApp address',
      deliveryFeeMinor: 0,
    });

    const firstVendorOrder = result.vendor_orders[0];
    const sig = signTrackingToken(firstVendorOrder.order_number);
    const trackUrl = `${baseUrl}/track-map.html?order=${encodeURIComponent(firstVendorOrder.order_number)}&sig=${sig}`;

    const lines = [
      `✅ Order placed!`,
      ``,
      `Order #: ${firstVendorOrder.order_number}`,
      `Total: ${(result.total_minor / 100).toFixed(2)} GMD`,
      ``,
      `🔑 Delivery OTP: *${result.delivery_otp}*`,
      `Give this code to the rider when your order arrives.`,
      ``,
      `📍 Track live: ${trackUrl}`,
    ];
    if (result.vendor_orders.length > 1) {
      lines.push(``, `(${result.vendor_orders.length} vendors in this order — each vendor's items ship separately.)`);
    }
    await sendText(phone, lines.join('\n'));

    await saveSession(phone, 'main_menu', newContext());
  } catch (e) {
    console.error('WhatsApp checkout error:', e.message);
    await sendText(phone, `❌ Could not place order: ${e.message}`);
    await showMainMenu(phone);
  }
}

// ============================================================
// Track last order
// ============================================================
async function trackLastOrder(phone) {
  const { rows } = await pool.query(
    `SELECT og.order_group_number, og.order_status, vo.order_number, vo.vendor_status, vo.dispatch_status, vo.created_at
     FROM order_groups og
     JOIN vendor_orders vo ON vo.order_group_id = og.id
     WHERE og.customer_phone = $1
     ORDER BY og.created_at DESC
     LIMIT 1`,
    [phone]
  );
  if (!rows[0]) {
    await sendText(phone, 'No orders yet. Reply "order" to start a new one.');
    return;
  }
  const o = rows[0];
  const lines = [
    `📦 *Your latest order*`,
    ``,
    `Order #: ${o.order_number}`,
    `Status: ${o.order_status} / ${o.vendor_status} / ${o.dispatch_status}`,
    `Placed: ${new Date(o.created_at).toLocaleString()}`,
  ];
  await sendText(phone, lines.join('\n'));
}

// ============================================================
// Main entry point — called by webhook.js
// ============================================================
async function handleTwilioMessage(reqBody) {
  const from = reqBody.From;
  const messageSid = reqBody.MessageSid;
  const text = (reqBody.Body || '').trim();

  if (!from) return;

  const phone = from.replace('whatsapp:', '');

  // MessageSid dedup
  const isNew = await claimMessageSid(messageSid, phone);
  if (!isNew) {
    console.log(`[whatsapp] duplicate MessageSid ${messageSid} for ${phone} — skipped`);
    return;
  }

  try {
    let session = await getSession(phone);
    const state = session?.state || 'idle';
    const ctx = session?.context || newContext();

    // Reset shortcuts
    if (/^(menu|help|start)$/i.test(text)) {
      await showMainMenu(phone);
      return;
    }
    if (/^cancel$/i.test(text)) {
      await sendText(phone, 'Cancelled. Reply "menu" to start again.');
      await clearSession(phone);
      return;
    }

    // Stale session reset
    if (session?.last_message_at) {
      const age = Date.now() - new Date(session.last_message_at).getTime();
      if (age > SESSION_IDLE_TTL_MIN * 60 * 1000) {
        await clearSession(phone);
        session = null;
      }
    }

    if (state === 'idle' || !session) {
      await showMainMenu(phone);
      return;
    }

    if (state === 'main_menu') {
      const n = parseNumberChoice(text);
      if (n === 1) return showVendorList(phone, 0);
      if (n === 2) {
        await trackLastOrder(phone);
        return showMainMenu(phone);
      }
      if (n === 3) {
        await showCart(phone, ctx);
        return saveSession(phone, 'main_menu', ctx, messageSid);
      }
      if (n === 4) {
        await sendText(phone, 'Yegg Delivery 🛵\n\nCommands:\n• order — start a new order\n• cart — view your cart\n• track — track your last order\n• menu — show this menu\n• cancel — reset');
        return saveSession(phone, 'main_menu', ctx, messageSid);
      }
      await sendText(phone, 'Reply with 1–4.');
      return;
    }

    if (state === 'vendor_list') {
      const n = parseNumberChoice(text);
      if (n === 0) return showMainMenu(phone);
      const vendors = ctx.vendor_list || [];
      const idx = (n || 0) - 1;
      if (idx >= 0 && idx < vendors.length) {
        return showProductList(phone, vendors[idx], 0);
      }
      await sendText(phone, 'Reply with a number from the list, or 0 to cancel.');
      return;
    }

    if (state === 'product_list') {
      // FIX 1: checkout shortcut
      if (/^checkout$/i.test(text)) {
        await saveSession(phone, 'awaiting_address', ctx, messageSid);
        await sendText(phone, 'Please send your delivery address (or type "cancel" to abort).');
        return;
      }
      if (/^clear$/i.test(text)) {
        const cleared = { ...ctx, cart: [] };
        await sendText(phone, '🧺 Cart cleared. Reply "order" to keep shopping.');
        await saveSession(phone, 'product_list', cleared, messageSid);
        return;
      }
      if (/^cart$/i.test(text)) {
        await showCart(phone, ctx);
        return saveSession(phone, 'product_list', ctx, messageSid);
      }
      const n = parseNumberChoice(text);
      if (n === 0) return showVendorList(phone, 0);
      const products = ctx.products || [];
      const idx = (n || 0) - 1;
      if (idx >= 0 && idx < products.length) {
        const p = products[idx];
        await saveSession(phone, 'product_qty', {
          ...ctx,
          pending_qty_product: p,
        }, messageSid);
        await sendText(phone, `How many *${p.name}*? Reply with a number (1–99).`);
        return;
      }
      await sendText(phone, 'Reply with a product number, "cart", "checkout", or 0 to go back.');
      return;
    }

    if (state === 'product_qty') {
      // FIX 2: checkout shortcut
      if (/^checkout$/i.test(text)) {
        await saveSession(phone, 'awaiting_address', ctx, messageSid);
        await sendText(phone, 'Please send your delivery address (or type "cancel" to abort).');
        return;
      }
      if (/^cart$/i.test(text)) {
        await showCart(phone, ctx);
        return saveSession(phone, 'product_list', ctx, messageSid);
      }
      const n = parseNumberChoice(text);
      if (!n || n < 1 || n > 99) {
        await sendText(phone, 'Please reply with a number 1–99.');
        return;
      }
      const p = ctx.pending_qty_product;
      if (!p) {
        await showMainMenu(phone);
        return;
      }
      const newCart = [...(ctx.cart || [])];
      const existing = newCart.find(c => c.product_id === p.id);
      if (existing) existing.quantity += n;
      else newCart.push({
        product_id: p.id,
        name: p.name,
        unit_minor: p.price_minor > 0 ? p.price_minor : Math.round((p.price || 0) * 100),
        quantity: n,
      });
      const updated = { ...ctx, cart: newCart, pending_qty_product: null };
      await showCart(phone, updated);
      await saveSession(phone, 'product_list', updated, messageSid);
      return;
    }

    if (state === 'awaiting_address') {
      const addr = text.trim();
      if (addr.length < 3) {
        await sendText(phone, 'Please send a valid delivery address.');
        return;
      }
      const updated = { ...ctx, delivery_address: addr };
      await showConfirm(phone, updated);
      await saveSession(phone, 'confirm', updated, messageSid);
      return;
    }

    if (state === 'confirm') {
      const yes = /^(yes|y|confirm|ok)$/i.test(text);
      const no = /^(no|n|cancel)$/i.test(text);
      if (yes) {
        await doCheckout(phone, ctx);
        return;
      }
      if (no) {
        await sendText(phone, 'Order cancelled.');
        return showMainMenu(phone);
      }
      await sendText(phone, 'Reply "yes" to confirm or "no" to cancel.');
      return;
    }

    // Fallback
    await showMainMenu(phone);
  } catch (e) {
    console.error('whatsapp handleTwilioMessage error:', e.message);
    await sendText(phone, 'Something went wrong. Reply "menu" to start over.');
  } finally {
    await markProcessed(messageSid).catch(() => {});
  }
}

module.exports = { handleTwilioMessage, sendText, isIn24hWindow };