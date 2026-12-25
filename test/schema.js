'use strict';

// The two tables from the README.
const int = { type: 'int' };
module.exports = {
  StripeBooksEntries: {
    entry_key: { max: 64, unique: true, mandatory: true },
    entry_kind: { max: 20, mandatory: true },
    event_id: { max: 100 },
    object_id: { max: 100, mandatory: true },
    payment_intent: { max: 100, mandatory: true },
    amount_minor: int,
    currency: { max: 3 },
    occurred_at: int,
    customer_id: { max: 30 },
    invoice_id: { max: 30 },
    status: { max: 20, mandatory: true },
    attempts: int,
    next_attempt_at: int,
    received_at: int,
    books_id: { max: 30 },
    note: { max: 60 },
    write_started_at: int
  },
  StripeBooksClaims: {
    claim_key: { max: 50, unique: true, mandatory: true },
    run_id: { max: 36, mandatory: true },
    claimed_at: int
  }
};
