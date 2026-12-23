const express = require('express');
const { z } = require('zod');
const {
  verifyTrackingToken,
  getOrderByNumber,
  getTrackingEvents,
} = require('../services/orderService');

const router = express.Router();

const trackQuerySchema = z.object({
  sig: z.string().length(32),
});

router.get('/:orderNumber', async (req, res) => {
  const { orderNumber } = req.params;
  const parsed = trackQuerySchema.safeParse(req.query);

  if (!parsed.success) {
    return res.status(400).json({ error: 'Invalid tracking link' });
  }

  if (!verifyTrackingToken(orderNumber, parsed.data.sig)) {
    return res.status(403).json({ error: 'Invalid tracking signature' });
  }

  const order = await getOrderByNumber(orderNumber);
  if (!order) {
    return res.status(404).json({ error: 'Order not found' });
  }

  const events = await getTrackingEvents(orderNumber);

  res.json({
    orderNumber: order.order_number,
    status: order.status,
    pickupAddress: order.pickup_address,
    deliveryAddress: order.delivery_address,
    pickupLat: order.pickup_lat,
    pickupLng: order.pickup_lng,
    deliveryLat: order.delivery_lat,
    deliveryLng: order.delivery_lng,
    riderLat: order.rider_lat,
    riderLng: order.rider_lng,
    riderName: order.rider_name,
    riderPhone: order.rider_phone,
    createdAt: order.created_at,
    events: events.map((e) => ({
      status: e.status,
      location: e.location,
      note: e.note,
      time: e.created_at,
    })),
  });
});

module.exports = router;