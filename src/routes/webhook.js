const express = require('express');
const { verifyWhatsAppSignature } = require('../middleware/signature');
const { verifyToken } = require('../config/env');
const { handleIncomingMessage } = require('../services/whatsappService');

const router = express.Router();

router.get('/', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && token === verifyToken) {
    return res.status(200).send(challenge);
  }
  res.sendStatus(403);
});

router.post('/', verifyWhatsAppSignature, async (req, res) => {
  res.sendStatus(200);
  setImmediate(async () => {
    try {
      await handleIncomingMessage(req.body);
    } catch (err) {
      console.error('Webhook processing error:', err.message);
    }
  });
});

module.exports = router;