const { createOrder, signTrackingToken } = require('./orderService');
const { whatsappToken, phoneNumberId } = require('../config/env');

const GRAPH_API = `https://graph.facebook.com/v21.0/${phoneNumberId}/messages`;

async function sendText(to, text) {
  await fetch(GRAPH_API, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${whatsappToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to,
      type: 'text',
      text: { body: text },
    }),
  });
}

const pendingOrders = new Map();

async function handleIncomingMessage(payload) {
  const entry = payload.entry?.[0];
  const change = entry?.changes?.[0];
  const message = change?.value?.messages?.[0];
  if (!message || message.type !== 'text') return;

  const from = message.from;
  const text = message.text.body.trim();

  if (text.toLowerCase() === 'order' || text.toLowerCase() === 'deliver') {
    pendingOrders.set(from, { step: 'pickup', data: {} });
    await sendText(from, 'Please send the pickup address.');
    return;
  }

  const pending = pendingOrders.get(from);
  if (!pending) {
    await sendText(from, 'Send "order" to start a new delivery order.');
    return;
  }

  if (pending.step === 'pickup') {
    pending.data.pickupAddress = text;
    pending.step = 'delivery';
    await sendText(from, 'Please send the delivery address.');
  } else if (pending.step === 'delivery') {
    pending.data.deliveryAddress = text;
    pending.step = 'description';
    await sendText(from, 'Please describe the item to be delivered.');
  } else if (pending.step === 'description') {
    pending.data.description = text;
    pending.step = 'confirm';
    await sendText(
      from,
      `Confirm order:\nPickup: ${pending.data.pickupAddress}\nDelivery: ${pending.data.deliveryAddress}\nItem: ${pending.data.description}\n\nReply "yes" to confirm, "no" to cancel.`
    );
  } else if (pending.step === 'confirm') {
    if (text.toLowerCase() === 'yes') {
      const order = await createOrder({ customerPhone: from, ...pending.data });
      const sig = signTrackingToken(order.order_number);
      const trackUrl = `https://your-domain.up.railway.app/track/${order.order_number}?sig=${sig}`;
      await sendText(from, `Order created: ${order.order_number}\nTrack here: ${trackUrl}`);
      pendingOrders.delete(from);
    } else if (text.toLowerCase() === 'no') {
      pendingOrders.delete(from);
      await sendText(from, 'Order cancelled.');
    } else {
      await sendText(from, 'Reply "yes" or "no".');
    }
  }
}

module.exports = { handleIncomingMessage, sendText };