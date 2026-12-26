const express = require('express');
const { createOrder, signTrackingToken } = require('../services/orderService');
const { requireAdmin } = require('../middleware/requireAdmin');

const router = express.Router();

router.post('/create', requireAdmin, async (req, res) => {
  try {
    const {
      customerPhone,
      pickupAddress,
      deliveryAddress,
      description,
      pickupLat = 13.4785,
      pickupLng = -16.6810,
      deliveryLat = 13.4443,
      deliveryLng = -16.6780,
    } = req.body;

    if (!customerPhone || !pickupAddress || !deliveryAddress) {
      return res.status(400).json({ error: 'Missing required fields' });
    }

    const order = await createOrder({
      customerPhone,
      pickupAddress,
      deliveryAddress,
      description,
      pickupLat,
      pickupLng,
      deliveryLat,
      deliveryLng,
    });

    const sig = signTrackingToken(order.order_number);
    res.json({ orderNumber: order.order_number, sig });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not create order: ' + err.message });
  }
});

module.exports = router;