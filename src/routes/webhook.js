const express = require('express');
const { verifyTwilioSignature } = require('../middleware/signature');
const { handleTwilioMessage } = require('../services/whatsappService');

const router = express.Router();

router.get('/', (req, res) => {
  res.status(200).json({ status: 'Yegg Twilio webhook alive' });
});

router.post('/', verifyTwilioSignature, async (req, res) => {
  // Twilio requires a fast 200 response; process asynchronously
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