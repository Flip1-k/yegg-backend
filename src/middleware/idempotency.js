// src/middleware/idempotency.js
const crypto = require('crypto');
const pool = require('../db/pool');

const TTL_HOURS = 24;

function hashBody(body) {
  return crypto.createHash('sha256').update(JSON.stringify(body || {})).digest('hex');
}

function idempotency(scope = 'checkout') {
  return async function (req, res, next) {
    const key = req.get('Idempotency-Key') || (req.body && req.body.idempotency_key);
    if (!key || typeof key !== 'string' || key.length < 8 || key.length > 128) {
      return next();
    }

    const reqHash = hashBody(req.body);
    const client = await pool.connect();
    let claimed = false;

    try {
      const { rows: existing } = await client.query(
        'SELECT * FROM idempotency_keys WHERE key = $1',
        [key]
      );

      if (existing[0]) {
        const row = existing[0];
        if (row.scope !== scope) {
          client.release();
          return res.status(409).json({ error: 'Idempotency-Key used in different scope' });
        }
        if (row.status === 'in_progress') {
          client.release();
          return res.status(409).json({ error: 'Request with this Idempotency-Key is in progress' });
        }
        if (new Date(row.expires_at) < new Date()) {
          await client.query('DELETE FROM idempotency_keys WHERE key = $1', [key]);
        } else {
          client.release();
          res.set('Idempotent-Replayed', 'true');
          return res.status(200).json(row.response_json);
        }
      }

      await client.query(
        `INSERT INTO idempotency_keys (key, scope, request_hash, status, expires_at)
         VALUES ($1, $2, $3, 'in_progress', NOW() + ($4 || ' hours')::interval)`,
        [key, scope, reqHash, String(TTL_HOURS)]
      );
      claimed = true;
      client.release();
    } catch (e) {
      client.release();
      return next(e);
    }

    const originalJson = res.json.bind(res);
    res.json = (body) => {
      const status = res.statusCode;
      (async () => {
        try {
          if (status >= 200 && status < 300) {
            await pool.query(
              `UPDATE idempotency_keys SET status='completed', response_json=$1 WHERE key=$2`,
              [body, key]
            );
          } else if (claimed) {
            await pool.query('DELETE FROM idempotency_keys WHERE key=$1', [key]);
          }
        } catch (err) {
          console.error('idempotency store error:', err.message);
        }
      })();
      return originalJson(body);
    };

    try {
      next();
    } catch (e) {
      if (claimed) {
        pool.query('DELETE FROM idempotency_keys WHERE key=$1', [key]).catch(() => {});
      }
      throw e;
    }
  };
}

module.exports = { idempotency };