// src/domain/orderStateMachine.js
//
// Central state machine for Phase B.
// Every status mutation goes through assertTransition(); invalid jumps throw
// StateTransitionError which the route layer maps to HTTP 409.

class StateTransitionError extends Error {
  constructor(message, { from, to, flow } = {}) {
    super(message);
    this.name = 'StateTransitionError';
    this.status = 409;
    this.from = from;
    this.to = to;
    this.flow = flow;
  }
}

const ORDER_STATUS_TRANSITIONS = {
  awaiting_vendor:  ['awaiting_payment', 'in_progress', 'cancelled'],
  awaiting_payment: ['awaiting_vendor', 'cancelled'],
  in_progress:      ['completed', 'cancelled'],
  completed:        [],
  cancelled:        [],
};

const VENDOR_STATUS_TRANSITIONS = {
  awaiting_vendor:  ['accepted', 'rejected', 'cancelled'],
  accepted:         ['preparing', 'cancelled'],
  preparing:        ['ready_for_pickup', 'cancelled'],
  ready_for_pickup: ['fulfilled', 'cancelled'],
  fulfilled:        [],
  rejected:         [],
  cancelled:        [],
};

// Cancellation is allowed from every active dispatch state.
// 'cancelled' is terminal — no outbound transitions.
const DISPATCH_STATUS_TRANSITIONS = {
  unassigned:       ['assigned', 'cancelled'],
  assigned:         ['accepted', 'rejected', 'unassigned', 'cancelled'],
  accepted:         ['picked_up', 'rejected', 'unassigned', 'cancelled'],
  rejected:         ['unassigned', 'cancelled'],
  picked_up:        ['in_transit', 'cancelled'],
  in_transit:       ['out_for_delivery', 'cancelled'],
  out_for_delivery: ['delivered', 'cancelled'],
  delivered:        [],
  cancelled:        [],
};

const LEGACY_ORDER_STATUS_TRANSITIONS = {
  pending:          ['picked_up', 'cancelled'],
  picked_up:        ['in_transit'],
  in_transit:       ['out_for_delivery'],
  out_for_delivery: ['delivered'],
  delivered:        [],
  cancelled:        [],
};

function assertTransition(flowMap, current, next, flowLabel) {
  const allowed = flowMap[current];
  if (!allowed) {
    throw new StateTransitionError(
      `Unknown current state '${current}' (flow=${flowLabel})`,
      { from: current, to: next, flow: flowLabel }
    );
  }
  if (!allowed.includes(next)) {
    throw new StateTransitionError(
      `Illegal transition '${current}' -> '${next}' (flow=${flowLabel})`,
      { from: current, to: next, flow: flowLabel }
    );
  }
}

function assertOrderTransition(current, next) {
  assertTransition(ORDER_STATUS_TRANSITIONS, current, next, 'order');
}
function assertVendorTransition(current, next) {
  assertTransition(VENDOR_STATUS_TRANSITIONS, current, next, 'vendor');
}
function assertDispatchTransition(current, next) {
  assertTransition(DISPATCH_STATUS_TRANSITIONS, current, next, 'dispatch');
}
function assertLegacyOrderTransition(current, next) {
  assertTransition(LEGACY_ORDER_STATUS_TRANSITIONS, current, next, 'legacy_order');
}
function canTransition(flowMap, current, next) {
  return Array.isArray(flowMap[current]) && flowMap[current].includes(next);
}

module.exports = {
  StateTransitionError,
  ORDER_STATUS_TRANSITIONS,
  VENDOR_STATUS_TRANSITIONS,
  DISPATCH_STATUS_TRANSITIONS,
  LEGACY_ORDER_STATUS_TRANSITIONS,
  assertOrderTransition,
  assertVendorTransition,
  assertDispatchTransition,
  assertLegacyOrderTransition,
  canTransition,
};