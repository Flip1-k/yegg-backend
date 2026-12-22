const express = require('express');
const { createOrder, signTrackingToken } = require('../services/orderService');
const pool = require('../db/pool');

const router = express.Router();

router.post('/create', async (req, res) => {
  try {
    const { customerPhone, pickupAddress, deliveryAddress, description } = req.body;
    if (!customerPhone || !pickupAddress || !deliveryAddress) {
      return res.status(400).json({ error: 'Missing required fields' });
    }
    const order = await createOrder({ customerPhone, pickupAddress, deliveryAddress, description });
    const sig = signTrackingToken(order.order_number);

    await pool.query(
      `INSERT INTO tracking_events (order_number, status, location, note) VALUES ($1,$2,$3,$4)`,
      [order.order_number, 'pending', pickupAddress, 'Order received']
    );
    await pool.query(
      `INSERT INTO tracking_events (order_number, status, location, note) VALUES ($1,$2,$3,$4)`,
      [order.order_number, 'picked_up', pickupAddress, 'Rider picked up the item']
    );

    res.json({ orderNumber: order.order_number, sig });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not create order (is DATABASE_URL reachable?)' });
  }
});

module.exports = router;