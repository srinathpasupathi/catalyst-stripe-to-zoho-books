'use strict';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { startFake } = require('./fake-catalyst');
const { startBooks } = require('./fake-books');
const schema = require('./schema');
const { paid, refund } = require('./stripe');
const { toEntry } = require('../functions/stripe_webhook/entry');
const { readSettings, dayIn } = require('../functions/books_worker/settings');
const { makeBooks } = require('../functions/books_worker/books');
const { audit } = require('../functions/books_worker/audit');
const { run, backoff, LEASE_MS, WAIT_FOR_PAYMENT_MS } = require('../functions/books_worker/worker');
const open = require('../functions/books_worker/store');
const job = require('../functions/books_worker');

const TOKEN = 'fake-books-token';
const MINUTE = 60 * 1000;
const START = 1798156800000; // 25 December 2026, 00:00 UTC
const ENV = {
  BOOKS_API_URL: 'https://www.zohoapis.com', BOOKS_ORGANIZATION_ID: '10234695', BOOKS_CONNECTION: 'books',
  BOOKS_CURRENCY: 'USD', BOOKS_TIME_ZONE: 'UTC', BOOKS_ACCOUNT_ID: '460001',
  BOOKS_UNIQUE_FIELD_API_NAME: 'cf_stripe_payment_id', BOOKS_UNIQUE_FIELD_LABEL: 'Stripe Payment ID'
};
let fake, books, clock, logged, store;

const realFetch = globalThis.fetch;
// The code only accepts real Zoho addresses, so the tests turn them into the local fake at the last moment.
const toFake = (url, options) => realFetch(String(url).replace('https://www.zohoapis.com', books.origin), options);

before(async () => {
  fake = await startFake(schema);
  books = await startBooks({ token: TOKEN, organizationId: ENV.BOOKS_ORGANIZATION_ID });
  ({ store } = await open({ catalystHeaders: fake.catalystHeaders }));
});
after(() => { fake.stop(); books.stop(); });
beforeEach(() => {
  for (const name of Object.keys(fake.tables)) fake.tables[name] = [];
  Object.assign(fake, { before: null, after: null, broken: null, connectionHeaders: { Authorization: `Zoho-oauthtoken ${TOKEN}` } });
  Object.assign(books, {
    payments: [], refunds: [], contacts: { 9030001: { currency_code: 'USD' }, 9030002: { currency_code: 'EUR' } },
    before: null, after: null, hideFromSearch: false, pageSize: 200
  });
  books.calls.length = 0;
  clock = START;
  logged = [];
});

function deps(env = {}, extra = {}) {
  const settings = readSettings({ ...ENV, ...env });
  return {
    store, settings, now: () => clock, remainingMs: () => 15 * MINUTE, log: (...args) => logged.push(args.join(' ')),
    books: makeBooks({ settings, authHeaders: fake.connectionHeaders, fetch: toFake, sleep: async () => {}, timeoutMs: 300 }),
    ...extra
  };
}
// Puts the row that the webhook would store straight into the fake table.
async function receive(event) {
  const { row } = toEntry(event, { liveMode: false, nowMs: clock });
  const res = await realFetch(`${process.env.X_ZOHO_CATALYST_CONSOLE_URL}/baas/v1/project/1/table/StripeBooksEntries/row`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify([row])
  });
  assert.equal(res.status, 201);
}
const work = (env, extra) => run(deps(env, extra));
const later = (ms) => { clock += ms; };
const entry = (kind = 'payment') => fake.tables.StripeBooksEntries.find((row) => row.entry_kind === kind);

test('records a payment once, with the right amount, date and reference', async () => {
  await receive(paid({ metadata: { books_customer_id: '9030001', books_invoice_id: '9030077' } }));
  assert.equal((await work()).done, 1);
  assert.equal(books.payments.length, 1);
  const [p] = books.payments;
  assert.equal(p.amount, 10.5);
  assert.equal(p.date, '2026-12-25');
  assert.equal(p.reference_number, 'pi_test1');
  assert.equal(p.account_id, '460001');
  assert.deepEqual(p.invoices, [{ invoice_id: '9030077', amount_applied: 10.5 }]);
  assert.deepEqual(p.custom_fields, [{ label: 'Stripe Payment ID', value: 'pi_test1' }]);
  assert.equal(entry().status, 'done');
  assert.equal(entry().books_id, p.payment_id);
  later(60 * MINUTE);
  assert.deepEqual(await work(), { done: 0, pending: 0, review: 0, skipped: 0, unclear: 0, errors: 0, stopped: false });
  assert.equal(books.writes(), 1);
});

test('20 runs at the same moment write to Books once', async () => {
  for (let round = 0; round < 3; round++) {
    await receive(paid({ id: `pi_race${round}` }));
    const before = books.writes();
    // Hold every reader until all of them have seen the entry as free.
    let readers = 0;
    let openGate;
    const gate = new Promise((resolve) => { openGate = resolve; });
    fake.after = async (call) => {
      if (!call.raw.includes('entry_kind') || readers >= 20) return;
      if (++readers === 20) openGate();
      await gate;
    };
    const results = await Promise.all(Array.from({ length: 20 }, () => work()));
    fake.after = null;
    assert.equal(readers, 20);
    assert.equal(results.reduce((sum, r) => sum + r.done, 0), 1);
    assert.equal(results.reduce((sum, r) => sum + r.skipped, 0), 19);
    assert.equal(books.writes() - before, 1);
  }
});

test('the fake does not treat a conditional UPDATE as a lock', async () => {
  await receive(paid());
  const update = () => realFetch(`${process.env.X_ZOHO_CATALYST_CONSOLE_URL}/baas/v1/project/1/query`, {
    method: 'POST',
    body: JSON.stringify({ query: "UPDATE StripeBooksEntries SET status = 'done' WHERE entry_kind = 'payment' AND status = 'pending'" })
  }).then((res) => res.json());
  const winners = (await Promise.all(Array.from({ length: 20 }, update))).filter((r) => r.data.length === 1);
  assert.ok(winners.length > 1);
});

test('a crash after the Books call and before the Data Store write does not record twice', async () => {
  await receive(paid());
  // Every write to the entry after the Books call fails.
  fake.before = (call) => (call.method === 'PATCH' && books.writes() > 0 ? 'drop' : null);
  assert.equal((await work()).errors, 1);
  assert.equal(entry().status, 'pending');
  assert.equal(books.payments.length, 1);
  fake.before = null;

  later(LEASE_MS - 1);
  assert.equal((await work()).done, 0); // still held by the first run
  later(2);
  assert.equal((await work()).done, 1);
  assert.equal(books.payments.length, 1);
  assert.equal(books.writes(), 1);
  assert.equal(entry().books_id, books.payments[0].payment_id);
});

test('the same crash goes to a person when the Books search does not show the payment', async () => {
  await receive(paid());
  fake.before = (call) => (call.method === 'PATCH' && books.writes() > 0 ? 'drop' : null);
  await work();
  fake.before = null;
  books.hideFromSearch = true;
  later(LEASE_MS + 1);
  assert.equal((await work()).review, 1);
  assert.equal(entry().note, 'write_outcome_unknown');
  assert.equal(books.writes(), 1);
});

test('a write whose outcome stays unknown goes to a person and is never sent again', async () => {
  for (const fault of ['drop', [500, { code: 1000 }], [408, {}], [200, '<html>'], [200, { code: 0 }]]) {
    // The call is lost or fails on the way, so Books has nothing.
    fake.tables.StripeBooksEntries = [];
    fake.tables.StripeBooksClaims = [];
    Object.assign(books, { payments: [], refunds: [], before: (call) => (call.method === 'GET' ? null : fault) });
    books.calls.length = 0;
    await receive(paid());
    assert.equal((await work()).unclear, 1);
    books.before = () => [429, {}]; // a run that cannot even look must not forget that a write was started
    later(5 * MINUTE);
    assert.equal((await work()).stopped, true);
    books.before = null;
    later(6 * 60 * MINUTE);
    assert.equal((await work()).review, 1);
    assert.equal(entry().note, 'write_outcome_unknown');
    assert.equal(books.writes(), 1);

    Object.assign(entry(), { status: 'pending', next_attempt_at: '0' }); // a person looked in Books and found nothing
    assert.equal((await work()).done, 1);
    assert.equal(books.payments.length, 1);

    if (Array.isArray(fault) && fault[1].code === 0) continue; // for a refund, code 0 means that Books took it
    books.before = (call) => (call.method === 'POST' ? fault : null);
    await receive(refund('refund.created', 'succeeded'));
    const writes = books.writes();
    assert.equal((await work()).unclear, 1);
    books.before = null;
    later(6 * 60 * MINUTE);
    assert.equal((await work()).review, 1);
    assert.equal(entry('refund').note, 'write_outcome_unknown');
    assert.equal(books.writes() - writes, 1);
    assert.equal(books.refunds.length, 0);
  }
});

test('a write that Books turned away is tried again by itself', async () => {
  await receive(paid());
  books.before = (call) => (call.method === 'PUT' ? [429, {}] : null);
  assert.equal((await work()).stopped, true);
  books.before = null;
  later(5 * MINUTE);
  assert.equal((await work()).done, 1);
  assert.equal(books.payments.length, 1);
});

test('a refund that fails while its own write is unclear goes to a person', async () => {
  await receive(paid());
  await work();
  await receive(refund('refund.created', 'succeeded'));
  books.after = (call) => (call.method === 'POST' ? 'drop' : null);
  await work();
  books.after = null;
  await receive(refund('refund.failed', 'failed'));
  later(6 * 60 * MINUTE);
  await work();
  later(6 * 60 * MINUTE);
  await work();
  assert.equal(entry('refund').note, 'refund_failed_after_success');
  assert.equal(entry('refund_failed').note, 'refund_failed_after_success');
  assert.equal(books.refunds.length, 1);
});

test('a run that died right after its claim blocks the entry only until the lease ends', async () => {
  await receive(paid());
  await store.claimAttempt({ id: entry().ROWID, n: 1, runId: 'dead', now: clock, leaseMs: LEASE_MS });
  assert.equal((await work()).skipped, 1);
  later(LEASE_MS + 1);
  assert.equal((await work()).done, 1);
  assert.equal(entry().attempts, '2');
});

test('a run with an old copy of the entry does not repeat work that is finished', async () => {
  await receive(paid());
  const old = await store.getEntry(entry().ROWID);
  await work();
  later(LEASE_MS + 1);
  let reads = 0;
  const slow = { ...store, dueEntries: async () => [old.id], getEntry: (id) => (reads++ ? store.getEntry(id) : old) };
  books.calls.length = 0;
  assert.equal((await work({}, { store: slow })).skipped, 1);
  assert.equal(books.calls.length, 0);
});

test('a claim whose reply got lost still counts as won', async () => {
  await receive(paid());
  let drops = 1;
  fake.after = (call) => (call.path === '/table/StripeBooksClaims/row' && drops-- > 0 ? 'drop' : null);
  assert.equal((await work()).done, 1);
  assert.equal(fake.tables.StripeBooksClaims.length, 1);
});

test('a lost answer from Books is looked up later, not sent again at once', async () => {
  await receive(paid());
  books.after = (call) => (call.method === 'PUT' ? 'drop' : null);
  const counts = await work();
  assert.equal(counts.unclear, 1);
  assert.equal(entry().note, 'books_no_answer');
  books.after = null;
  await work();
  assert.equal(books.writes(), 1);
  later(5 * MINUTE);
  assert.equal((await work()).done, 1);
  assert.equal(books.payments.length, 1);
  assert.equal(books.writes(), 1);
});

test('retries server errors and stops the run on 401 and 429', async () => {
  await receive(paid());
  await receive(paid({ id: 'pi_test2' }));
  books.before = () => [500, { code: 1000 }];
  assert.equal((await work()).unclear, 2);
  for (const status of [401, 429]) {
    later(6 * 60 * MINUTE);
    books.calls.length = 0;
    books.before = () => [status, { code: 57 }];
    assert.equal((await work()).stopped, true);
    assert.equal(books.calls.length, 1);
  }
  books.before = null;
  later(6 * 60 * MINUTE);
  assert.equal((await work()).done, 2);
});

test('an answer that is not understood never counts as "not in Books yet"', async () => {
  await receive(paid());
  for (const body of [{ code: 0 }, '<html>', { code: 0, customer_payments: Array(11).fill({ payment_id: '1' }) }]) {
    books.before = () => [200, body];
    assert.equal((await work()).unclear, 1);
    later(6 * 60 * MINUTE);
  }
  assert.equal(books.writes(), 0);
});

test('puts payments up for review when a person has to decide', async () => {
  const cases = [
    [{ metadata: {} }, 'no_books_customer'],
    [{ metadata: { books_customer_id: 'Ann' } }, 'bad_books_id'],
    [{ metadata: { books_customer_id: '9030001', books_invoice_id: 'INV-1' } }, 'bad_books_id'],
    [{ currency: 'eur' }, 'other_currency'],
    [{ metadata: { books_customer_id: '9030002' } }, 'customer_currency'],
    [{ metadata: { books_customer_id: '9039999' } }, 'books_refused_404_1002']
  ];
  for (const [i, [extra]] of cases.entries()) await receive(paid({ id: `pi_case${i}`, ...extra }));
  assert.equal((await work()).review, cases.length);
  assert.deepEqual(fake.tables.StripeBooksEntries.map((row) => row.note), cases.map(([, note]) => note));
  assert.equal(books.payments.length, 0);
  assert.doesNotMatch(logged.join('\n'), /Example Person|fake-books-token/);
});

test('does not adopt a payment in Books that is different or there twice', async () => {
  const existing = { reference_number: 'pi_test1', customer_id: '9030001', amount: 99, invoices: [] };
  books.payments.push({ payment_id: '1', ...existing });
  await receive(paid());
  await work();
  assert.equal(entry().note, 'differs_in_books');
  books.payments.push({ payment_id: '2', ...existing });
  Object.assign(entry(), { status: 'pending', next_attempt_at: '0' }); // as a person does in the console
  await work();
  assert.equal(entry().note, 'duplicate_in_books');
  assert.equal(books.writes(), 0);
});

test('IDs that differ only in upper and lower case are different payments and refunds', async () => {
  await receive(paid({ id: 'pi_AbC', amount_received: 1000 }));
  await receive(paid({ id: 'pi_aBc', amount_received: 2000 }));
  assert.equal((await work()).done, 2);
  assert.deepEqual(books.payments.map((p) => [p.reference_number, p.amount]).sort(), [['pi_AbC', 10], ['pi_aBc', 20]]);
  assert.equal((await store.findEntry('payment', 'pi_aBc')).objectId, 'pi_aBc');
  assert.equal(await store.findEntry('payment', 'pi_abc'), undefined);

  await receive(refund('refund.created', 'succeeded', { id: 're_AbC', payment_intent: 'pi_aBc', amount: 100 }));
  await receive(refund('refund.failed', 'failed', { id: 're_aBc', payment_intent: 'pi_aBc', amount: 100 }));
  await work();
  assert.equal(books.refunds.length, 1); // the failure of the other refund does not stop this one
  assert.equal(books.refunds[0].reference_number, 're_AbC');
  assert.equal(books.refunds[0].payment_id, books.payments.find((p) => p.reference_number === 'pi_aBc').payment_id);
});

test('compares references exactly', async () => {
  books.payments.push({ payment_id: '1', reference_number: 'PI_TEST1', customer_id: '9030001', amount: 10.5, invoices: [] });
  books.payments.push({ payment_id: '2', reference_number: 'pi_test12', customer_id: '9030001', amount: 10.5, invoices: [] });
  await receive(paid());
  assert.equal((await work()).done, 1);
  assert.equal(books.payments.length, 3);
});

test('a refund that arrives before its payment waits for it', async () => {
  await receive(refund('refund.created', 'succeeded'));
  assert.equal((await work()).pending, 1);
  assert.equal(entry('refund').note, 'waiting_for_payment');
  await receive(paid());
  later(5 * MINUTE);
  await work();
  later(10 * MINUTE);
  await work();
  assert.equal(books.refunds.length, 1);
  assert.equal(books.refunds[0].amount, 4);
  assert.equal(books.refunds[0].reference_number, 're_test1');
  assert.equal(books.refunds[0].from_account_id, '460001');
  assert.equal(entry('refund').status, 'done');
});

test('a refund whose payment never arrives ends up in review', async () => {
  await receive(refund('refund.created', 'succeeded'));
  await work();
  later(WAIT_FOR_PAYMENT_MS);
  await work();
  assert.equal(entry('refund').note, 'payment_not_in_books');
});

test('a crash after the refund call does not record the refund twice', async () => {
  await receive(paid());
  await work();
  await receive(refund('refund.created', 'succeeded'));
  fake.before = (call) => (call.method === 'PATCH' && books.refunds.length ? 'drop' : null);
  assert.equal((await work()).errors, 1);
  fake.before = null;
  books.pageSize = 1;
  books.refunds.push({ payment_refund_id: '77', payment_id: books.payments[0].payment_id, reference_number: 're_other', amount: 1 });
  books.refunds.reverse(); // ours is on the second page
  later(LEASE_MS + 1);
  assert.equal((await work()).done, 1);
  assert.equal(books.refunds.length, 2);
});

test('records several partial refunds, and never more than is left', async () => {
  await receive(paid());
  await work();
  await receive(refund('refund.created', 'succeeded', { id: 're_a', amount: 600 }));
  await receive(refund('refund.created', 'succeeded', { id: 're_b', amount: 450 }));
  await receive(refund('refund.created', 'succeeded', { id: 're_c', amount: 1 }));
  assert.deepEqual([(await work()).done, books.refunds.length], [2, 2]);
  assert.equal(fake.tables.StripeBooksEntries.find((row) => row.object_id === 're_c').note, 'needs_credit_note');
});

test('a refund of money that is applied to an invoice goes to a person', async () => {
  await receive(paid({ metadata: { books_customer_id: '9030001', books_invoice_id: '9030077' } }));
  await work();
  await receive(refund('refund.created', 'succeeded'));
  await work();
  assert.equal(entry('refund').note, 'needs_credit_note');
  assert.equal(books.refunds.length, 0);
});

test('a refund that fails after it was recorded goes to a person', async () => {
  await receive(paid());
  await receive(refund('refund.created', 'succeeded'));
  await work();
  later(10 * MINUTE);
  await work();
  assert.equal(books.refunds.length, 1);
  await receive(refund('refund.failed', 'failed'));
  await work();
  assert.equal(entry('refund_failed').note, 'refund_failed_after_success');
});

test('a success event that arrives after the failure records nothing', async () => {
  await receive(paid());
  await receive(refund('refund.failed', 'failed'));
  await work();
  assert.equal(entry('refund_failed').note, 'nothing_to_undo');
  await receive(refund('refund.updated', 'succeeded'));
  await work();
  assert.equal(entry('refund').note, 'refund_failed');
  assert.equal(books.refunds.length, 0);
});

test('starts nothing when the function is almost out of time', async () => {
  await receive(paid());
  await work({}, { remainingMs: () => 3 * MINUTE });
  assert.equal(books.calls.length, 0);
  assert.equal(entry().attempts, '0');
});

test('sends zero-decimal currencies unchanged and uses the day of the organization', async () => {
  books.contacts[9030001].currency_code = 'JPY';
  await receive(paid({ currency: 'jpy', amount_received: 1050 }));
  await work({ BOOKS_CURRENCY: 'JPY', BOOKS_TIME_ZONE: 'America/New_York' });
  assert.equal(books.payments[0].amount, 1050);
  assert.equal(books.payments[0].date, '2026-12-24');
  assert.equal(dayIn('Asia/Kolkata', START - 1), '2026-12-25');
});

test('refuses settings that could send the token or the money to the wrong place', () => {
  for (const [name, value] of [
    ['BOOKS_API_URL', 'https://www.zohoapis.com.example.org'], ['BOOKS_API_URL', 'http://www.zohoapis.com'],
    ['BOOKS_ORGANIZATION_ID', 'replace-me'], ['BOOKS_CONNECTION', 'replace-me'], ['BOOKS_ACCOUNT_ID', ''],
    ['BOOKS_CURRENCY', 'usd'], ['BOOKS_CURRENCY', 'KWD'], ['BOOKS_TIME_ZONE', 'Mars/Base'], ['BOOKS_UNIQUE_FIELD_API_NAME', 'stripe']
  ]) assert.throws(() => readSettings({ ...ENV, [name]: value }), undefined, `${name}=${value}`);
});

test('waits longer after each try, between 5 minutes and 6 hours', () => {
  assert.deepEqual([1, 2, 3, 50].map(backoff), [5, 10, 20, 360].map((m) => m * MINUTE));
});

test('the audit finds what is in Books twice or not at all', async () => {
  for (const id of ['pi_ok', 'pi_twice', 'pi_gone']) await receive(paid({ id }));
  await work();
  await receive(refund('refund.created', 'succeeded', { payment_intent: 'pi_ok' }));
  await work();
  const run1 = await audit({ ...deps(), days: 7 });
  assert.deepEqual(run1, { checked: 4, duplicates: 0, missing: 0, complete: true });

  books.payments.push({ ...books.payments.find((p) => p.reference_number === 'pi_twice'), payment_id: '55' });
  books.payments = books.payments.filter((p) => p.reference_number !== 'pi_gone');
  books.refunds.push({ ...books.refunds[0], payment_refund_id: '56' });
  const writes = books.writes();
  assert.deepEqual(await audit({ ...deps(), days: 7 }), { checked: 4, duplicates: 2, missing: 1, complete: true });
  assert.match(logged.join('\n'), /more than once in Books pi_twice 2/);
  assert.match(logged.join('\n'), /more than once in Books re_test1 2/);
  assert.match(logged.join('\n'), /not found in Books pi_gone/);
  assert.equal(books.writes(), writes);
});

// The whole job function, with the real SDK packages against the fakes.
async function runJob(t, { params = {}, env = {} } = {}) {
  t.mock.method(globalThis, 'fetch', toFake);
  const out = [];
  for (const name of ['log', 'error']) t.mock.method(console, name, (...args) => out.push(args.join(' ')));
  Object.assign(process.env, ENV, env);
  let result;
  await job({ getAllJobParams: () => params }, {
    catalystHeaders: fake.catalystHeaders,
    getRemainingExecutionTimeMs: () => 899500,
    closeWithSuccess: () => { result = 'success'; },
    closeWithFailure: () => { result = 'failure'; }
  });
  return { result, out: out.join('\n') };
}

test('the job reads the connection, records the payment and ends as a success', async (t) => {
  clock = Date.now() - 1000;
  await receive(paid());
  const { result, out } = await runJob(t);
  assert.equal(result, 'success', out);
  assert.equal(books.payments.length, 1);
  assert.doesNotMatch(out, new RegExp(TOKEN));
  assert.equal((await runJob(t, { params: { task: 'audit' } })).result, 'success');
});

test('the job ends as a failure when something needs attention, and logs no token', async (t) => {
  clock = Date.now() - 1000;
  await receive(paid({ metadata: {} }));
  const review = await runJob(t);
  assert.equal(review.result, 'failure');
  assert.match(review.out, /Needs a person pi_test1 no_books_customer/);

  assert.equal((await runJob(t, { env: { BOOKS_API_URL: 'https://example.org' } })).result, 'failure');
  await receive(paid({ id: 'pi_test2' }));
  fake.connectionHeaders = null;
  const broken = await runJob(t);
  assert.equal(broken.result, 'failure');
  assert.equal(entry().attempts, '1');
  assert.equal(fake.tables.StripeBooksEntries[1].attempts, '0'); // no attempt was used up
  assert.doesNotMatch(broken.out, /fake-admin-token|x-zc-/);
});

test('a broken reply from the connection does not put the token into the logs', async (t) => {
  clock = Date.now() - 1000;
  await receive(paid());
  fake.broken = (call) => (call.path.startsWith('/connection-details') ? '{"data":{"headers":{"Authorization":"marker-token-1"' : null);
  const connection = await runJob(t);
  assert.equal(connection.result, 'failure');
  assert.match(connection.out, /Job failed code=app\/UNPARSABLE_RESPONSE/);
  assert.doesNotMatch(connection.out, /marker-token/);
  assert.equal(books.calls.length, 0);

  // The same for a broken reply in the middle of a run.
  fake.broken = (call) => (call.path === '/table/StripeBooksClaims/row' || call.raw.includes('claim_key') ? '{"data":"marker-token-2' : null);
  const row = await runJob(t);
  assert.equal(row.result, 'failure');
  assert.match(row.out, /Could not process entry \d+ code=app\/UNPARSABLE_RESPONSE/);
  assert.doesNotMatch(row.out, /marker-token/);
  assert.equal(books.writes(), 0);
});

test('settings errors still say what is wrong', async (t) => {
  assert.match((await runJob(t, { env: { BOOKS_CURRENCY: 'usd' } })).out, /BOOKS_CURRENCY is missing or not valid/);
  assert.match((await runJob(t, { env: { BOOKS_TIME_ZONE: 'Mars/Base' } })).out, /BOOKS_TIME_ZONE is not a known time zone/);
});
