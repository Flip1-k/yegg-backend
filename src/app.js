const express = require('express');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const path = require('path');
const webhookRoutes = require('./routes/webhook');
const trackRoutes = require('./routes/track');
const adminTestRoutes = require('./routes/adminTest');
const riderRoutes = require('./routes/rider');
const riderAuthRoutes = require('./routes/riderAuth');
const vendorRoutes = require('./routes/vendor');
const buyerOrderRoutes = require('./routes/buyerOrders');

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

app.set('trust proxy', 1);

app.use(express.static(path.join(__dirname, 'public')));

app.get('/', (req, res) => {
  res.redirect('/store.html');
});

app.use('/admin-test', adminTestRoutes);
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