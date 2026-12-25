'use strict';

const { createHash } = require('crypto');
const { zcAuth } = require('@zcatalyst/auth');
const { Connections } = require('@zcatalyst/connections');
const { Datastore } = require('@zcatalyst/datastore');
const { OwnError } = require('./errors');

const ENTRIES = 'StripeBooksEntries';
const CLAIMS = 'StripeBooksClaims';
const COLUMNS = 'ROWID, entry_kind, object_id, payment_intent, amount_minor, currency, occurred_at, customer_id, invoice_id, ' +
  'status, attempts, next_attempt_at, received_at, note, write_started_at';
const PAGE = 100;

// Everything that goes into a query passes one of these.
const checked = (pattern, what) => (value) => {
  if (!pattern.test(String(value))) throw new OwnError(`Unexpected ${what}`);
  return String(value);
};
const rowId = checked(/^\d{1,19}$/, 'ROWID');
const int = checked(/^\d{1,16}$/, 'number');

const toEntry = (row) => ({
  id: rowId(row.ROWID),
  kind: row.entry_kind,
  objectId: row.object_id,
  paymentIntent: row.payment_intent,
  amountMinor: Number(row.amount_minor),
  currency: row.currency,
  occurredAt: Number(row.occurred_at),
  customerId: row.customer_id || null,
  invoiceId: row.invoice_id || null,
  status: row.status,
  attempts: Number(row.attempts),
  nextAttemptAt: Number(row.next_attempt_at),
  receivedAt: Number(row.received_at),
  note: row.note || null,
  writeStartedAt: Number(row.write_started_at || 0)
});

module.exports = async function open(context) {
  // Admin scope, because a job has no signed-in user.
  // Always pass the app to the service class, so calls run with the scope you chose.
  const app = await zcAuth.init(context, { scope: 'admin' });
  const db = new Datastore(app);
  const connections = new Connections(app);
  const select = async (table, sql) => (await db.executeZCQLQuery(sql)).map((row) => row[table]);

  const store = {
    async dueEntries(now, limit) {
      const rows = await select(ENTRIES, `SELECT ROWID FROM ${ENTRIES} WHERE status = 'pending' ` +
        `AND next_attempt_at <= ${int(now)} ORDER BY next_attempt_at ASC LIMIT 1, ${int(limit)}`);
      return rows.map((row) => rowId(row.ROWID));
    },

    async getEntry(id) {
      const [row] = await select(ENTRIES, `SELECT ${COLUMNS} FROM ${ENTRIES} WHERE ROWID = ${rowId(id)}`);
      return row && toEntry(row);
    },

    async findEntry(kind, objectId) {
      // The same key as in functions/stripe_webhook/entry.js.
      const key = createHash('sha256').update(`${kind}:${objectId}`).digest('hex');
      const [row] = await select(ENTRIES, `SELECT ${COLUMNS} FROM ${ENTRIES} WHERE entry_key = '${key}'`);
      return row && toEntry(row);
    },

    // Takes attempt number n of an entry. claim_key is unique, so only one run can insert it.
    // A conditional UPDATE is not a lock; use an insert into a unique column.
    async claimAttempt({ id, n, runId, now, leaseMs }) {
      const claimKey = `${rowId(id)}-${int(n)}`;
      try {
        await db.table(CLAIMS).insertRow({ claim_key: claimKey, run_id: runId, claimed_at: now });
        return 'won';
      } catch (err) {
        // Taken, or a real failure? Look at the row to find out.
        const [row] = await select(CLAIMS, `SELECT run_id, claimed_at FROM ${CLAIMS} WHERE claim_key = '${claimKey}'`);
        if (!row) throw err;
        // The insert went through but its reply got lost, and the SDK sent it again.
        if (row.run_id === runId) return 'won';
        return Number(row.claimed_at) + leaseMs > now ? 'held' : 'expired';
      }
    },

    // Only the run that holds the claim calls this.
    updateEntry: ({ id, ...columns }) => db.table(ENTRIES).updateRow({ ROWID: rowId(id), ...columns }),

    // Payments and refunds that were written to Books. The order is by ROWID, which is not the order of arrival.
    async recorded({ since, after }) {
      const rows = await select(ENTRIES, `SELECT ${COLUMNS} FROM ${ENTRIES} WHERE status = 'done' AND note = 'none' ` +
        `AND received_at >= ${int(since)} AND ROWID > ${rowId(after)} ORDER BY ROWID ASC LIMIT 1, ${PAGE}`);
      return rows.map(toEntry);
    }
  };

  // The headers that carry the access token of a Catalyst connection. Ask for them in every run and store them nowhere.
  async function connectionHeaders(name) {
    const { headers } = await connections.getConnectionCredentials(name);
    if (!headers || !Object.keys(headers).length) throw new OwnError('The connection gave no headers');
    return headers;
  }

  return { store, connectionHeaders };
};
