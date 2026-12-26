const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 5,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,
  // Explicit UTF-8 client encoding so em-dashes, arrows, and any multi-byte
  // characters round-trip correctly regardless of server defaults.
  options: '-c client_encoding=UTF8',
});

module.exports = pool;