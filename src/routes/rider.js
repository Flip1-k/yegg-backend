const express = require('express');
const { z } = require('zod');
const {
  verifyTrackingToken,
  updateRiderLocation,
  addTrackingEvent,
  getOrderByNumber,
} = require('../services/orderService');
const { getIO } = require('../socket');

const router = express.Router();

const tokenSchema = z.object({
  order: z.string(),
  sig: z.string().length(32),
});

// POST /rider/location
router.post('/location', async (req, res) => {
  const parsed = tokenSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Invalid payload' });

  const { order, sig, lat, lng, riderName } = req.body;
  if (!verifyTrackingToken(order, sig)) {
    return res.status(403).json({ error: 'Invalid signature' });
  }
  if (typeof lat !== 'number' || typeof lng !== 'number') {
    return res.status(400).json({ error: 'lat and lng must be numbers' });
  }

  await updateRiderLocation(order, lat, lng, riderName || 'Yegg Rider');

  const io = getIO();
  if (io) {
    io.to(`order:${order}`).emit('rider_location', {
      order,
      lat,
      lng,
      riderName: riderName || 'Yegg Rider',
      timestamp: Date.now(),
    });
  }

  res.json({ ok: true });
});

// POST /rider/status
router.post('/status', async (req, res) => {
  const { order, sig, status, location, note } = req.body;
  if (!order || !sig || !status) return res.status(400).json({ error: 'Missing fields' });
  if (!verifyTrackingToken(order, sig)) return res.status(403).json({ error: 'Invalid signature' });

  await addTrackingEvent(order, status, location || '', note || '');
  const updatedOrder = await getOrderByNumber(order);

  const io = getIO();
  if (io) {
    io.to(`order:${order}`).emit('order_status', {
      order,
      status: updatedOrder.status,
    });
  }

  res.json({ ok: true, status: updatedOrder.status });
});

module.exports = router;