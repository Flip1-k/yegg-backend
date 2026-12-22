const express = require('express');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const path = require('path');
const webhookRoutes = require('./routes/webhook');
const trackRoutes = require('./routes/track');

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

// Serve static UI files
app.use(express.static(path.join(__dirname, 'public')));

// Local test route — only in non-production
if (process.env.NODE_ENV !== 'production') {
  const adminTestRoutes = require('./routes/adminTest');
  app.use('/admin-test', adminTestRoutes);
}

app.use('/webhook', webhookRoutes);
app.use('/track', trackRoutes);

app.use((err, req, res, next) => {
  console.error('Internal error:', err.message);
  res.status(500).json({ error: 'Internal server error' });
});

module.exports = app;