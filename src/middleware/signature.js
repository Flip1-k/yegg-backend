const crypto = require('crypto');
const { appSecret } = require('../config/env');

function verifyWhatsAppSignature(req, res, next) {
  const signature = req.get('X-Hub-Signature-256');
  if (!signature) return res.sendStatus(403);

  const expected =
    'sha256=' +
    crypto.createHmac('sha256', appSecret).update(req.rawBody).digest('hex');

  const a = Buffer.from(signature);
  const b = Buffer.from(expected);

  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.sendStatus(403);
  }

  next();
}

module.exports = { verifyWhatsAppSignature };