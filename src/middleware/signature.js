const twilio = require('twilio');
const { twilioAuthToken } = require('../config/env');

function verifyTwilioSignature(req, res, next) {
  // In local dev without real Twilio, allow test bypass if header is missing and NODE_ENV !== 'production'
  const signature = req.get('X-Twilio-Signature');
  if (!signature) {
    if (process.env.NODE_ENV !== 'production') return next();
    return res.sendStatus(403);
  }

  // Construct full URL Twilio called
  const protocol = req.protocol;
  const host = req.get('host');
  const fullUrl = `${protocol}://${host}${req.originalUrl}`;

  const isValid = twilio.validateRequest(
    twilioAuthToken,
    signature,
    fullUrl,
    req.body
  );

  if (!isValid) {
    return res.sendStatus(403);
  }

  next();
}

module.exports = { verifyTwilioSignature };