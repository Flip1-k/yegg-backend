require('dotenv').config();

const required = [
  'WHATSAPP_TOKEN',
  'PHONE_NUMBER_ID',
  'APP_SECRET',
  'VERIFY_TOKEN',
  'DATABASE_URL',
  'TRACKING_SECRET',
];

required.forEach((key) => {
  if (!process.env[key]) {
    throw new Error(`Missing required env: ${key}`);
  }
});

module.exports = {
  whatsappToken: process.env.WHATSAPP_TOKEN,
  phoneNumberId: process.env.PHONE_NUMBER_ID,
  appSecret: process.env.APP_SECRET,
  verifyToken: process.env.VERIFY_TOKEN,
  databaseUrl: process.env.DATABASE_URL,
  trackingSecret: process.env.TRACKING_SECRET,
  port: parseInt(process.env.PORT || '3000', 10),
};