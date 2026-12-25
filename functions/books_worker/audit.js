'use strict';

const { BooksError } = require('./books');
const { OwnError } = require('./errors');

const RESERVE_MS = 5 * 60 * 1000;

// Reads Books again for everything recorded in the last few days, and reports references that are there twice or missing.
// It changes nothing.
async function audit({ store, books, now, remainingMs, log, days }) {
  const counts = { checked: 0, duplicates: 0, missing: 0, complete: false };
  const since = now() - days * 24 * 60 * 60 * 1000;
  let after = '0';
  for (;;) {
    const page = await store.recorded({ since, after });
    if (!page.length) break;
    for (const entry of page) {
      if (remainingMs() < RESERVE_MS) return counts;
      after = entry.id;
      try {
        const payments = await books.findPayments(entry.paymentIntent);
        let copies = payments.length;
        if (entry.kind === 'refund') {
          copies = 0;
          for (const payment of payments) {
            copies += (await books.listRefunds(payment.id)).filter((refund) => refund.reference === entry.objectId).length;
          }
        }
        counts.checked++;
        if (copies > 1) { counts.duplicates++; log('Recorded more than once in Books', entry.objectId, copies); }
        if (copies === 0) { counts.missing++; log('Recorded here but not found in Books', entry.objectId); }
      } catch (err) {
        if (!(err instanceof BooksError)) throw err;
        log('Audit stopped', entry.objectId, err.reason);
        return counts;
      }
    }
  }
  counts.complete = true;
  return counts;
}

function parseDays(value) {
  const days = Number(value === undefined || value === '' ? 7 : value);
  if (!Number.isInteger(days) || days < 1 || days > 90) throw new OwnError('days must be a whole number from 1 to 90');
  return days;
}

module.exports = { audit, parseDays };
