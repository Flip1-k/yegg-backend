require('dotenv').config();

const required = [
  'TWILIO_ACCOUNT_SID',
  'TWILIO_AUTH_TOKEN',
  'TWILIO_WHATSAPP_FROM',
  'DATABASE_URL',
  'TRACKING_SECRET',
  'JWT_SECRET',
];

required.forEach((key) => {
  if (!process.env[key]) {
    throw new Error(`Missing required env: ${key}`);
  }
});

module.exports = {
  twilioAccountSid: process.env.TWILIO_ACCOUNT_SID,
  twilioAuthToken: process.env.TWILIO_AUTH_TOKEN,
  twilioWhatsAppFrom: process.env.TWILIO_WHATSAPP_FROM,
  verifyToken: process.env.VERIFY_TOKEN || 'test_verify',
  databaseUrl: process.env.DATABASE_URL,
  trackingSecret: process.env.TRACKING_SECRET,
  jwtSecret: process.env.JWT_SECRET,
  baseUrl: process.env.BASE_URL || 'https://yegg-backend-production.up.railway.app',
  port: parseInt(process.env.PORT || '3000', 10),
};