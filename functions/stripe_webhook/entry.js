'use strict';

const { createHash } = require('crypto');

const STRIPE_ID = /^[A-Za-z]+_[A-Za-z0-9_]{1,90}$/;
const BOOKS_ID = /^\d{1,30}$/;

class BadEvent extends Error {}

function need(ok, what) {
  if (!ok) throw new BadEvent(what);
}

// One key for each thing that has to happen once. Two different Stripe events about the same payment get the same key.
// It is a hash because Stripe IDs are case-sensitive, and = in ZCQL is not.
const entryKey = (kind, objectId) => createHash('sha256').update(`${kind}:${objectId}`).digest('hex');

// Turns a Stripe event into the row to store, or { ignored: 'why' } if there is nothing to record.
function toEntry(event, { liveMode, nowMs }) {
  need(event && event.object === 'event', 'not_a_snapshot_event');
  need(typeof event.id === 'string' && STRIPE_ID.test(event.id), 'bad_event_id');
  // The secret for the other mode is configured here. Fail loudly instead of putting test payments into the books.
  need(event.livemode === liveMode, 'wrong_mode');
  if (event.account) return { ignored: 'connected_account' };

  const object = event.data && event.data.object;
  need(object && typeof object === 'object', 'no_object');

  let kind;
  let amount;
  let paymentId;
  if (event.type === 'payment_intent.succeeded') {
    kind = 'payment';
    amount = object.amount_received;
    paymentId = object.id;
  } else if (['refund.created', 'refund.updated', 'refund.failed'].includes(event.type)) {
    if (object.status === 'succeeded') kind = 'refund';
    else if (object.status === 'failed' || object.status === 'canceled') kind = 'refund_failed';
    else return { ignored: 'refund_not_final' }; // Stripe sends refund.updated when that changes
    amount = object.amount;
    paymentId = object.payment_intent;
    if (!paymentId) return { ignored: 'refund_without_payment_intent' };
  } else {
    return { ignored: 'event_type' };
  }

  need(typeof object.id === 'string' && STRIPE_ID.test(object.id), 'bad_object_id');
  need(typeof paymentId === 'string' && STRIPE_ID.test(paymentId), 'bad_payment_intent');
  need(Number.isSafeInteger(amount) && amount > 0, 'bad_amount');
  need(typeof object.currency === 'string' && /^[a-z]{3}$/.test(object.currency), 'bad_currency');
  need(Number.isSafeInteger(event.created) && event.created > 0, 'bad_created');

  const row = {
    entry_key: entryKey(kind, object.id),
    entry_kind: kind,
    event_id: event.id,
    object_id: object.id,
    payment_intent: paymentId,
    amount_minor: amount,
    currency: object.currency.toUpperCase(),
    occurred_at: event.created * 1000,
    status: 'pending',
    attempts: 0,
    next_attempt_at: nowMs,
    received_at: nowMs
  };
  if (kind === 'payment') {
    // Anything that is not a Books ID is stored as "invalid", so the worker puts the payment up for review.
    const booksId = (value) => (BOOKS_ID.test(value) ? value : 'invalid');
    const { books_customer_id: customer, books_invoice_id: invoice } = object.metadata || {};
    if (customer) row.customer_id = booksId(customer);
    if (invoice) row.invoice_id = booksId(invoice);
  }
  return { row };
}

module.exports = { toEntry, entryKey, BadEvent };
