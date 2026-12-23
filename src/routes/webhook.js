const express = require('express');
const { verifyTwilioSignature } = require('../middleware/signature');
const { handleTwilioMessage } = require('../services/whatsappService');

const router = express.Router();

// Optional GET for testing
router.get('/', (req, res) => {
  res.status(200).json({ status: 'Yegg Twilio webhook alive' });
});

// Twilio sends form-encoded POST requests
router.post('/', verifyTwilioSignature, async (req, res) => {
  // Respond quickly with empty TwiML
  res.type('text/xml').send('<Response></Response>');

  setImmediate(async () => {
    try {
      await handleTwilioMessage(req.body);
    } catch (err) {
      console.error('Twilio webhook error:', err.message);
    }
  });
});

module.exports = router;