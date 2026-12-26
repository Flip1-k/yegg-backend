// src/services/timeoutWorker.js
// Phase D: Vendor fulfillment timeout worker.
// Every 60s, scans vendor_orders still in 'awaiting_vendor' past the timeout
// window and auto-cancels them: restores stock, sets vendor_status='cancelled',
// writes a tracking_event, emits admin socket, and cancels the order_group if
// no active siblings remain.
//
// Idempotent: the status re-check (WHERE vendor_status = 'awaiting_vendor' in
// the UPDATE, guarded by a FOR UPDATE SELECT inside a transaction) ensures a
// re-run or a mid-flight restart never double-cancels or double-restores stock.

const pool = require('../db/pool');
const { getIO } = require('../socket');
const { addTrackingEvent } = require('./orderService');
const { assertVendorTransition, StateTransitionError } = require('../domain/orderStateMachine');

const INTERVAL_MS = 60 * 1000;
const TIMEOUT_MIN = Number(process.env.VENDOR_ACCEPT_TIMEOUT_MIN) || 10;

let timer = null;
let running = false;

async function cancelOne(vo) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Re-read inside the transaction with FOR UPDATE — a concurrent accept or
    // a parallel worker tick will see the row locked and resolve to a no-op.
    const { rows } = await client.query(
      `SELECT * FROM vendor_orders WHERE id = $1 FOR UPDATE`,
      [vo.id]
    );
    const fresh = rows[0];
    if (!fresh) { await client.query('ROLLBACK'); return { skipped: true, reason: 'gone' }; }
    if (fresh.vendor_status !== 'awaiting_vendor') {
      await client.query('ROLLBACK');
      return { skipped: true, reason: `status=${fresh.vendor_status}` };
    }

    // State-machine check (awaiting_vendor -> cancelled is valid per VENDOR_STATUS_TRANSITIONS)
    try {
      assertVendorTransition(fresh.vendor_status, 'cancelled');
    } catch (e) {
      await client.query('ROLLBACK');
      if (e instanceof StateTransitionError) return { skipped: true, reason: e.message };
      throw e;
    }

    // Restore stock (same shape as vendor reject handler)
    const { rows: items } = await client.query(
      'SELECT product_id, quantity FROM order_items WHERE vendor_order_id = $1',
      [fresh.id]
    );
    for (const it of items) {
      await client.query(
        `UPDATE products
         SET stock_qty = stock_qty + $1,
             available = CASE WHEN stock_qty + $1 > 0 THEN TRUE ELSE available END
         WHERE id = $2`,
        [it.quantity, it.product_id]
      );
    }

       // Propagate to dispatch_status too (state machine allows cancelled from all active states)
    await client.query(
      `UPDATE vendor_orders
       SET vendor_status = 'cancelled',
           dispatch_status = 'cancelled',
           cancellation_code = 'vendor_timeout',
           cancellation_reason = 'Vendor did not respond within 10 minutes',
           cancelled_by = 'system',
           cancelled_at = NOW()
       WHERE id = $1`,
      [fresh.id]
    );

    // Free the rider if they were assigned to this timed-out order
    // (only if they have no other active deliveries).
    if (fresh.rider_id) {
      const { rowCount: otherActive } = await client.query(
        `SELECT 1 FROM vendor_orders
         WHERE rider_id = $1
           AND dispatch_status IN ('assigned','accepted','picked_up','in_transit','out_for_delivery')
           AND id <> $2
         LIMIT 1`,
        [fresh.rider_id, fresh.id]
      );
      const { rowCount: otherLegacy } = await client.query(
        `SELECT 1 FROM orders
         WHERE rider_id = $1
           AND status NOT IN ('delivered','cancelled')
           AND order_number <> $2
         LIMIT 1`,
        [fresh.rider_id, fresh.order_number]
      );
      if (otherActive === 0 && otherLegacy === 0) {
        await client.query(`UPDATE riders SET is_available = TRUE WHERE id = $1`, [fresh.rider_id]);
      }
    }

    // Cancel the order_group only if no active siblings remain
    const { rows: active } = await client.query(
      `SELECT COUNT(*)::int AS n FROM vendor_orders
       WHERE order_group_id = $1
         AND vendor_status NOT IN ('rejected', 'cancelled', 'fulfilled')`,
      [fresh.order_group_id]
    );
        if (active[0].n === 0) {
      await client.query(
        `UPDATE order_groups
         SET order_status = 'cancelled',
             cancellation_code = 'vendor_timeout',
             cancellation_reason = 'Vendor did not respond within 10 minutes',
             cancelled_by = 'system',
             cancelled_at = NOW()
         WHERE id = $1`,
        [fresh.order_group_id]
      );
    }

    await client.query('COMMIT');

    // Timeline audit trail (tracking_events FK dropped in migration 005)
    try {
      await addTrackingEvent(
        fresh.order_number,
        'cancelled',
        '',
        `Auto-cancelled: vendor did not accept within ${TIMEOUT_MIN} min`
      );
    } catch (e) {
      console.error('Timeout worker: addTrackingEvent failed', fresh.order_number, e.message);
    }

    // Notify admin + order room + (if a rider was freed) rider availability
    const io = getIO();
    if (io) {
      io.to('admin_room').emit('dispatch_update', {
        orderNumber: fresh.order_number,
        status: 'cancelled',
        reason: 'vendor_timeout',
      });
      io.to(`order:${fresh.order_number}`).emit('order_status', {
        order: fresh.order_number,
        status: 'cancelled',
        reason: 'vendor_timeout',
      });
      if (fresh.rider_id) {
        io.to('admin_room').emit('rider_availability', {
          riderId: fresh.rider_id,
          name: fresh.rider_name || '',
          isAvailable: true,
        });
      }
    }

    return { cancelled: true, orderNumber: fresh.order_number, stockRestored: items.length };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Timeout worker: cancelOne error for vo', vo.id, err.message);
    return { error: err.message };
  } finally {
    client.release();
  }
}

async function tick() {
  if (running) return; // guard against overlapping ticks if the DB is slow
  running = true;
  try {
    const { rows } = await pool.query(
      `SELECT id, order_number, order_group_id, vendor_id, created_at
       FROM vendor_orders
       WHERE vendor_status = 'awaiting_vendor'
         AND created_at < NOW() - ($1::int * INTERVAL '1 minute')
       ORDER BY created_at ASC
       LIMIT 25`,
      [TIMEOUT_MIN]
    );
    if (!rows.length) return;

    console.log(`Timeout worker: ${rows.length} order(s) past ${TIMEOUT_MIN}-min window`);
    for (const vo of rows) {
      const r = await cancelOne(vo);
      if (r.cancelled) console.log('Timeout worker: cancelled', r.orderNumber, 'stockRestored=', r.stockRestored);
      else if (r.skipped) console.log('Timeout worker: skipped', vo.order_number, r.reason);
      else if (r.error) console.error('Timeout worker: error', vo.order_number, r.error);
    }
  } catch (err) {
    console.error('Timeout worker tick error:', err.message);
  } finally {
    running = false;
  }
}

function startTimeoutWorker() {
  if (timer) return; // already started
  console.log(`Timeout worker: started (interval=${INTERVAL_MS}ms, timeout=${TIMEOUT_MIN}min)`);
  timer = setInterval(tick, INTERVAL_MS);
  // Run once soon after boot so we don't wait a full interval on cold start
  setTimeout(tick, 10 * 1000);
}

function stopTimeoutWorker() {
  if (timer) { clearInterval(timer); timer = null; }
}

module.exports = { startTimeoutWorker, stopTimeoutWorker, tick };