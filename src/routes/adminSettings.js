// src/routes/adminSettings.js
const express = require('express');
const { requireAdmin } = require('../middleware/requireAdmin');
const { getAllSettings, setSetting, setSettingsBulk } = require('../services/settingsService');

const router = express.Router();

router.get('/', requireAdmin, async (req, res) => {
  try {
    res.json({ settings: await getAllSettings() });
  } catch (err) {
    console.error('Get settings error:', err.message);
    res.status(500).json({ error: 'Could not load settings' });
  }
});

router.put('/:key', requireAdmin, async (req, res) => {
  try {
    const { value } = req.body;
    if (value === undefined) return res.status(400).json({ error: 'value required' });
    const result = await setSetting(req.params.key, value, req.user && req.user.sub);
    res.json(result);
  } catch (err) {
    if (err.status === 400) return res.status(400).json({ error: err.message });
    console.error('Set setting error:', err.message);
    res.status(500).json({ error: 'Could not save setting' });
  }
});

router.post('/bulk', requireAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    if (typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({ error: 'Body must be { key: value, ... }' });
    }
    const results = await setSettingsBulk(body, req.user && req.user.sub);
    res.json({ updated: results });
  } catch (err) {
    if (err.status === 400) return res.status(400).json({ error: err.message });
    console.error('Bulk settings error:', err.message);
    res.status(500).json({ error: 'Could not save settings' });
  }
});

module.exports = router;