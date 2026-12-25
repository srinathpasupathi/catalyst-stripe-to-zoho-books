'use strict';

const { randomUUID } = require('crypto');
const { BooksError } = require('./books');
const { describe } = require('./errors');
const { dayIn } = require('./settings');

const MINUTE = 60 * 1000;
// A job function can run for 15 minutes. With a longer lease, a second run can never take an entry from a live one.
const LEASE_MS = 20 * MINUTE;
const BATCH = 100;
// Do not start an entry with less time than this left. One entry can need several slow calls to Books.
const RESERVE_MS = 4 * MINUTE;
const MAX_DELAY = 6 * 60 * MINUTE;
// Stripe retries for up to three days, so a payment event can arrive that much later than its refund.
const WAIT_FOR_PAYMENT_MS = 4 * 24 * 60 * MINUTE;

// A write to Books got no clear answer, and the result is not there.
const UNKNOWN = 'write_outcome_unknown';

const done = (booksId, note) => ({ status: 'done', booksId, note });
const review = (note, booksId) => ({ status: 'review', note, booksId });
const wait = (note) => ({ status: 'pending', note });

// 5, 10, 20... minutes, up to 6 hours. Never sooner than 5 minutes: a request that timed out may still be at work in Books.
const backoff = (attempts) => Math.min(5 * MINUTE * 2 ** Math.min(attempts - 1, 10), MAX_DELAY);

// Written down before a call to Books that adds something. If the outcome of that call stays unknown, later attempts only
// look for the result. They never write again on their own.
async function startWrite(entry, { store, now }) {
  await store.updateEntry({ id: entry.id, write_started_at: now() });
  entry.writing = true;
}

async function recordPayment(entry, deps) {
  const { books, settings } = deps;
  if (entry.currency !== settings.currency) return review('other_currency');
  if (!entry.customerId) return review('no_books_customer');
  if (entry.customerId === 'invalid' || entry.invoiceId === 'invalid') return review('bad_books_id');

  // An earlier run may have saved the payment and stopped before it could write that down.
  const found = await books.findPayments(entry.objectId);
  if (found.length > 1) return review('duplicate_in_books');
  if (found.length === 1) {
    const [payment] = found;
    const same = payment.customerId === entry.customerId && payment.amountMinor === entry.amountMinor;
    return same ? done(payment.id) : review('differs_in_books', payment.id);
  }

  if (entry.writeStartedAt) return review(UNKNOWN);

  // Books takes the amount in the currency of the customer and does not ask which one it is.
  if (await books.customerCurrency(entry.customerId) !== settings.currency) return review('customer_currency');
  await startWrite(entry, deps);
  return done(await books.savePayment({
    reference: entry.objectId,
    customerId: entry.customerId,
    invoiceId: entry.invoiceId,
    amountMinor: entry.amountMinor,
    date: dayIn(settings.timeZone, entry.occurredAt)
  }));
}

async function recordRefund(entry, deps) {
  const { books, settings, store, now } = deps;
  if (entry.currency !== settings.currency) return review('other_currency');
  if (await store.findEntry('refund_failed', entry.objectId)) {
    // An earlier attempt may have put the refund into Books.
    return entry.writeStartedAt ? review('refund_failed_after_success') : done(null, 'refund_failed');
  }

  const found = await books.findPayments(entry.paymentIntent);
  if (found.length > 1) return review('duplicate_in_books');
  if (!found.length) {
    // Either the refund came first, or the payment is waiting for a person. Once it is in Books, this goes on by itself.
    return now() - entry.receivedAt < WAIT_FOR_PAYMENT_MS ? wait('waiting_for_payment') : review('payment_not_in_books');
  }

  const [payment] = found;
  const refunds = await books.listRefunds(payment.id);
  const mine = refunds.filter((refund) => refund.reference === entry.objectId);
  if (mine.length > 1) return review('duplicate_in_books', payment.id);
  if (mine.length === 1) return done(mine[0].id);
  if (entry.writeStartedAt) return review(UNKNOWN, payment.id);

  // This Books call can only refund money that is not applied to an invoice.
  const refunded = refunds.reduce((sum, refund) => sum + refund.amountMinor, 0);
  if (payment.amountMinor - payment.appliedMinor - refunded < entry.amountMinor) return review('needs_credit_note', payment.id);

  await startWrite(entry, deps);
  await books.createRefund({
    paymentId: payment.id,
    reference: entry.objectId,
    amountMinor: entry.amountMinor,
    date: dayIn(settings.timeZone, entry.occurredAt)
  });
  return done(null);
}

// A bank can send a refund back days after Stripe reported success.
async function recordFailedRefund(entry, { store }) {
  const refund = await store.findEntry('refund', entry.objectId);
  // If the success event arrives later, recordRefund finds this entry and records nothing.
  if (!refund) return done(null, 'nothing_to_undo');
  if (refund.status === 'pending') return wait('waiting_for_refund');
  if (refund.status === 'done' && refund.note === 'refund_failed') return done(null, 'nothing_to_undo');
  return review('refund_failed_after_success');
}

const RECORD = { payment: recordPayment, refund: recordRefund, refund_failed: recordFailedRefund };

const isDue = (entry, now) => entry && entry.status === 'pending' && entry.nextAttemptAt <= now;

// Takes the next free attempt of an entry, or returns null if there is nothing to do.
async function claim(id, { store, now }) {
  const runId = randomUUID();
  const seen = await store.getEntry(id);
  if (!isDue(seen, now())) return null;
  for (let n = seen.attempts + 1; ; n++) {
    const result = await store.claimAttempt({ id, n, runId, now: now(), leaseMs: LEASE_MS });
    if (result === 'held') return null;
    if (result === 'expired') continue; // that run died before it could write down a result

    // Another run may have finished between the read above and the claim. Look again before calling Books.
    const entry = await store.getEntry(id);
    if (!isDue(entry, now()) || entry.attempts >= n) return null;
    await store.updateEntry({ id, attempts: n, next_attempt_at: now() + LEASE_MS });
    return { ...entry, attempts: n };
  }
}

async function processEntry(deps, id) {
  const { store, now } = deps;
  const entry = await claim(id, deps);
  if (!entry) return { result: 'skipped' };

  let outcome;
  let trouble = null;
  try {
    outcome = await RECORD[entry.kind](entry, deps);
  } catch (err) {
    if (!(err instanceof BooksError)) throw err;
    outcome = err.kind === 'refused' ? review(err.reason) : wait(err.reason);
    trouble = err.kind;
  }
  const { status, note, booksId } = outcome;
  // Books said no to the write of this attempt, so nothing was added.
  const notWritten = entry.writing && (trouble === 'stop' || trouble === 'refused');
  // After a review of an unknown outcome a person has looked in Books, so "pending" then means: write it.
  const clearWrite = status === 'done' || note === UNKNOWN || notWritten;
  // If this write fails, the entry stays claimed. After the lease, a later run looks in Books and does not write again.
  await store.updateEntry({
    id,
    status,
    note: note || 'none',
    ...(booksId ? { books_id: booksId } : {}),
    ...(clearWrite ? { write_started_at: 0 } : {}),
    next_attempt_at: status === 'pending' ? now() + (trouble === 'stop' ? 5 * MINUTE : backoff(entry.attempts)) : 0
  });
  return { result: status, note, trouble, objectId: entry.objectId };
}

async function run(deps) {
  const counts = { done: 0, pending: 0, review: 0, skipped: 0, unclear: 0, errors: 0, stopped: false };
  // One at a time, which keeps the number of Books calls low and two refunds of one payment apart.
  for (const id of await deps.store.dueEntries(deps.now(), BATCH)) {
    if (deps.remainingMs() < RESERVE_MS) break;
    try {
      const { result, note, trouble, objectId } = await processEntry(deps, id);
      counts[result]++;
      if (result === 'review') deps.log('Needs a person', objectId, note);
      if (trouble === 'retry') { counts.unclear++; deps.log('Will look again', objectId, note); }
      if (trouble === 'stop') {
        counts.stopped = true;
        deps.log('Stopped early', note);
        break;
      }
    } catch (err) {
      // One bad row must not stop the rest.
      counts.errors++;
      deps.log('Could not process entry', id, describe(err));
    }
  }
  return counts;
}

module.exports = { run, backoff, LEASE_MS, WAIT_FOR_PAYMENT_MS };
