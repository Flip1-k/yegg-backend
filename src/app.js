const express = require('express');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const path = require('path');
const webhookRoutes = require('./routes/webhook');
const trackRoutes = require('./routes/track');
const adminTestRoutes = require('./routes/adminTest');

const app = express();

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      objectSrc: ["'none'"],
      frameAncestors: ["'none'"],
    },
  },
}));

app.use(
  express.json({
    limit: '100kb',
    verify: (req, res, buf) => {
      req.rawBody = buf;
    },
  })
);

app.use(
  rateLimit({
    windowMs: 60_000,
    limit: 100,
    standardHeaders: 'draft-7',
  })
);

app.set('trust proxy', 1);

// Serve static UI files from src/public
app.use(express.static(path.join(__dirname, 'public')));

// Redirect root to the tracking UI
app.get('/', (req, res) => {
  res.redirect('/track-ui.html');
});

// API & test routes
app.use('/admin-test', adminTestRoutes);
app.use('/webhook', webhookRoutes);
app.use('/track', trackRoutes);

app.use((err, req, res, next) => {
  console.error('Internal error:', err.message);
  res.status(500).json({ error: 'Internal server error' });
});

module.exports = app;