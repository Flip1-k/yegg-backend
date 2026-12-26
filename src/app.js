const express = require('express');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const path = require('path');
const webhookRoutes = require('./routes/webhook');
const trackRoutes = require('./routes/track');
const adminTestRoutes = require('./routes/adminTest');
const adminSettingsRoutes = require('./routes/adminSettings');
const riderRoutes = require('./routes/rider');
const riderAuthRoutes = require('./routes/riderAuth');
const vendorRoutes = require('./routes/vendor');
const buyerOrderRoutes = require('./routes/buyerOrders');
const authRoutes = require('./routes/auth');
const cartRoutes = require('./routes/cart');
const addressRoutes = require('./routes/addresses');
const checkoutRoutes = require('./routes/checkout');
const pool = require('./db/pool');

const app = express();

app.use(helmet({
  contentSecurityPolicy: false,
}));

app.use(express.urlencoded({ extended: false }));
app.use(
  express.json({
    limit: '2mb',
    verify: (req, res, buf) => {
      req.rawBody = buf;
    },
  })
);

app.use(
  rateLimit({
    windowMs: 60_000,
    limit: 120,
    standardHeaders: 'draft-7',
  })
);

// Stricter limiter for auth endpoints (brute-force protection)
const authLimiter = rateLimit({
  windowMs: 60_000,
  limit: 10,
  standardHeaders: 'draft-7',
  message: { error: 'Too many auth attempts, try again in a minute' },
});

app.set('trust proxy', 1);

app.get('/health', (req, res) => {
  res.json({ ok: true, service: 'yegg-backend', ts: new Date().toISOString() });
});

app.get('/ready', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    return res.json({ ok: true, db: 'up' });
  } catch (e) {
    return res.status(503).json({ ok: false, db: 'down' });
  }
});

app.use(express.static(path.join(__dirname, 'public')));

app.get('/', (req, res) => {
  res.redirect('/store.html');
});

app.use('/auth', authLimiter, authRoutes);
app.use('/cart', cartRoutes);
app.use('/addresses', addressRoutes);
app.use('/checkout', checkoutRoutes);
app.use('/admin-test', adminTestRoutes);
app.use('/admin/settings', adminSettingsRoutes);
app.use('/vendor', vendorRoutes);
app.use('/orders', buyerOrderRoutes);
app.use('/rider-auth', riderAuthRoutes);
app.use('/webhook', webhookRoutes);
app.use('/track', trackRoutes);
app.use('/rider', riderRoutes);

app.use((err, req, res, next) => {
  console.error('Internal error:', err.message);
  res.status(500).json({ error: 'Internal server error' });
});

module.exports = app;