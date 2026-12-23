const twilio = require('twilio');
const {
  twilioAccountSid,
  twilioAuthToken,
  twilioWhatsAppFrom,
  baseUrl,
} = require('../config/env');
const { createOrder, signTrackingToken } = require('./orderService');

const client = twilio(twilioAccountSid, twilioAuthToken);

async function sendText(to, body) {
  // Twilio requires "whatsapp:" prefix
  const toFormatted = to.startsWith('whatsapp:') ? to : `whatsapp:${to}`;
  await client.messages.create({
    from: twilioWhatsAppFrom,
    to: toFormatted,
    body,
  });
}

const pendingOrders = new Map(); // Use Redis in multi-instance prod

async function handleTwilioMessage(reqBody) {
  const from = reqBody.From; // e.g. "whatsapp:+2201234567"
  const text = (reqBody.Body || '').trim();

  if (!from || !text) return null;

  const cleanPhone = from.replace('whatsapp:', '');
  let replyText = '';

  if (text.toLowerCase() === 'order' || text.toLowerCase() === 'deliver') {
    pendingOrders.set(cleanPhone, { step: 'pickup', data: {} });
    replyText = 'Please send the pickup address.';
    await sendText(cleanPhone, replyText);
    return null;
  }

  const pending = pendingOrders.get(cleanPhone);
  if (!pending) {
    replyText = 'Send "order" to start a new delivery order.';
    await sendText(cleanPhone, replyText);
    return null;
  }

  if (pending.step === 'pickup') {
    pending.data.pickupAddress = text;
    pending.step = 'delivery';
    replyText = 'Please send the delivery address.';
    await sendText(cleanPhone, replyText);
  } else if (pending.step === 'delivery') {
    pending.data.deliveryAddress = text;
    pending.step = 'description';
    replyText = 'Please describe the item to be delivered.';
    await sendText(cleanPhone, replyText);
  } else if (pending.step === 'description') {
    pending.data.description = text;
    pending.step = 'confirm';
    replyText = `Confirm order:\nPickup: ${pending.data.pickupAddress}\nDelivery: ${pending.data.deliveryAddress}\nItem: ${pending.data.description}\n\nReply "yes" to confirm, "no" to cancel.`;
    await sendText(cleanPhone, replyText);
  } else if (pending.step === 'confirm') {
    if (text.toLowerCase() === 'yes') {
      const order = await createOrder({
        customerPhone: cleanPhone,
        ...pending.data,
      });
      const sig = signTrackingToken(order.order_number);
      const trackUrl = `${baseUrl}/track-map.html?order=${order.order_number}&sig=${sig}`;
      const riderUrl = `${baseUrl}/rider.html?order=${order.order_number}&sig=${sig}`;

      await sendText(
        cleanPhone,
        `Order created: ${order.order_number}\n\nLive tracking map: ${trackUrl}`
      );
      pendingOrders.delete(cleanPhone);
    } else if (text.toLowerCase() === 'no') {
      pendingOrders.delete(cleanPhone);
      await sendText(cleanPhone, 'Order cancelled.');
    } else {
      await sendText(cleanPhone, 'Reply "yes" or "no".');
    }
  }

  return null;
}

module.exports = { handleTwilioMessage, sendText };