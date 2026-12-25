'use strict';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { startFake } = require('./fake-catalyst');
const schema = require('./schema');
const { SECRET, signature, event, paid, refund } = require('./stripe');
const webhook = require('../functions/stripe_webhook');

const OLD_SECRET = 'not-a-real-signing-secret-0';
let fake, server, url;
let logged;

before(async () => {
  fake = await startFake(schema);
  server = http.createServer((req, res) => {
    Object.assign(req.headers, fake.catalystHeaders);
    webhook(req, res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${server.address().port}/`;
});
after(() => { fake.stop(); server.closeAllConnections(); server.close(); });
beforeEach((t) => {
  fake.tables.StripeBooksEntries = [];
  fake.calls.length = 0;
  fake.before = fake.after = fake.broken = null;
  process.env.STRIPE_WEBHOOK_SECRETS = `${SECRET},${OLD_SECRET}`;
  process.env.STRIPE_MODE = 'test';
  logged = [];
  t.mock.method(console, 'error', (...args) => logged.push(args.join(' ')));
});

async function send(payload, { header, method = 'POST', ...sign } = {}) {
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const res = await fetch(url, {
    method, headers: { 'stripe-signature': header ?? signature({ body, ...sign }) }, body: method === 'GET' ? undefined : body
  });
  return { status: res.status, body: await res.json() };
}
const rows = () => fake.tables.StripeBooksEntries;

test('stores a signed payment before it answers', async () => {
  const answer = await send(paid());
  assert.deepEqual(answer, { status: 200, body: { status: 'stored' } });
  assert.equal(rows().length, 1);
  const [row] = rows();
  assert.equal(row.object_id, 'pi_test1');
  assert.equal(row.amount_minor, '1050');
  assert.equal(row.currency, 'USD');
  assert.equal(row.customer_id, '9030001');
  assert.equal(row.status, 'pending');
  assert.equal(fake.calls[0].headers.authorization, 'Zoho-oauthtoken fake-admin-token');
});

test('checks the signature on the raw bytes, not on the parsed JSON', async () => {
  const body = JSON.stringify(paid(), null, 2) + '\n';
  assert.equal((await send(body)).status, 200);
  assert.equal((await send(body, { header: signature({ body: JSON.stringify(JSON.parse(body)) }) })).status, 400);
});

test('refuses bad signatures without touching the database', async () => {
  const body = JSON.stringify(paid());
  const now = Math.floor(Date.now() / 1000);
  const good = signature({ body });
  for (const header of [
    '', 'nonsense', good.replace('v1=', 'v0='), good.replace(/t=\d+/, `t=${now - 5}`), good.replace(/v1=.*/, 'v1='),
    signature({ body, secret: 'another-made-up-signing-secret' }),
    signature({ body, timestamp: now - 301 }), signature({ body, timestamp: now + 310 })
  ]) assert.equal((await send(body, { header })).body.error, 'invalid_signature', header);
  assert.equal(fake.calls.length, 0);
});

test('accepts any of several signatures and secrets, and ignores entries it does not know', async () => {
  const body = JSON.stringify(paid());
  const [t, v1] = signature({ body, secret: OLD_SECRET }).split(',');
  assert.equal((await send(body, { header: `${t},v1=${'0'.repeat(64)},${v1},v0=abc,payload=12,secret=x` })).status, 200);
});

test('answers 200 to a repeated event and stores it once', async () => {
  const payload = paid();
  await send(payload);
  assert.deepEqual((await send(payload)).body, { status: 'duplicate' });
  assert.equal(rows().length, 1);
});

test('stores one row when Stripe creates two events for the same payment', async () => {
  await send(paid());
  assert.equal((await send(paid())).body.status, 'duplicate');
  assert.equal(rows().length, 1);
});

test('20 deliveries at the same moment store one row', async () => {
  const payload = paid();
  const answers = await Promise.all(Array.from({ length: 20 }, () => send(payload)));
  assert.equal(answers.filter((a) => a.body.status === 'stored').length, 1);
  assert.ok(answers.every((a) => a.status === 200));
  assert.equal(rows().length, 1);
});

test('IDs that differ only in upper and lower case are two payments', async () => {
  await send(paid({ id: 'pi_testA' }));
  assert.equal((await send(paid({ id: 'pi_testa' }))).body.status, 'stored');
  assert.notEqual(rows()[0].entry_key.toLowerCase(), rows()[1].entry_key.toLowerCase());
});

test('a lost reply to the insert is not a failure', async () => {
  let drops = 1;
  fake.after = (call) => (call.path.endsWith('/row') && drops-- > 0 ? 'drop' : null);
  assert.equal((await send(paid())).status, 200);
  assert.equal(rows().length, 1);
});

test('answers 500 when the row could not be stored, so that Stripe sends the event again', async () => {
  fake.before = (call) => (call.path.endsWith('/row') ? 'drop' : null);
  assert.equal((await send(paid())).status, 500);
  fake.before = null;
  assert.equal((await send(paid())).body.status, 'stored');
});

test('stores refunds only when they are final, and success and failure separately', async () => {
  assert.equal((await send(refund('refund.created', 'pending'))).body.reason, 'refund_not_final');
  assert.equal((await send(refund('refund.updated', 'requires_action'))).body.reason, 'refund_not_final');
  assert.equal((await send(refund('refund.updated', 'succeeded'))).body.status, 'stored');
  assert.equal((await send(refund('refund.updated', 'succeeded'))).body.status, 'duplicate'); // for example, new metadata
  assert.equal((await send(refund('refund.failed', 'failed'))).body.status, 'stored');
  assert.deepEqual(rows().map((r) => r.entry_kind), ['refund', 'refund_failed']);
});

test('ignores other events, connected accounts, and refunds without a PaymentIntent', async () => {
  assert.equal((await send(event('customer.created', { id: 'cus_test1' }))).body.reason, 'event_type');
  assert.equal((await send(paid({}, { account: 'acct_test1' }))).body.reason, 'connected_account');
  assert.equal((await send(refund('refund.created', 'succeeded', { payment_intent: null }))).body.reason, 'refund_without_payment_intent');
  assert.equal(rows().length, 0);
});

test('refuses signed events it cannot trust or read', async () => {
  assert.equal((await send(paid({}, { livemode: true }))).body.error, 'wrong_mode');
  assert.equal((await send('{"id":')).body.error, 'bad_json');
  assert.equal((await send('null')).body.error, 'not_a_snapshot_event');
  assert.equal((await send({ id: 'evt_test', object: 'v2.core.event' })).body.error, 'not_a_snapshot_event');
  assert.equal((await send(paid({ amount_received: 10.5 }))).body.error, 'bad_amount');
  assert.equal((await send(paid({ amount_received: 0 }))).body.error, 'bad_amount');
  assert.equal((await send(paid({ id: "pi_x' OR '1" }))).body.error, 'bad_object_id');
  assert.equal(rows().length, 0);
});

test('keeps a wrong Books ID visible instead of dropping it', async () => {
  await send(paid({ metadata: { books_customer_id: '9030001', books_invoice_id: 'INV-7' } }));
  assert.equal(rows()[0].invoice_id, 'invalid');
});

test('refuses other methods, very large bodies, and a missing configuration', async () => {
  assert.equal((await send(paid(), { method: 'GET' })).status, 405);
  assert.equal((await send('x'.repeat(1024 * 1024 + 1))).status, 413);
  process.env.STRIPE_WEBHOOK_SECRETS = 'replace-me';
  assert.equal((await send(paid())).status, 500);
  process.env.STRIPE_WEBHOOK_SECRETS = SECRET;
  process.env.STRIPE_MODE = '';
  assert.equal((await send(paid())).status, 500);
  assert.equal(rows().length, 0);
});

test('logs no tokens when the database is out', async () => {
  fake.before = () => 'drop';
  await send(paid());
  assert.ok(logged.length > 0);
  assert.doesNotMatch(logged.join('\n'), /fake-admin-token|x-zc-|not-a-real/);
});

test('logs only the code when a database reply is broken', async () => {
  fake.broken = () => '{"data":"marker-token';
  assert.equal((await send(paid())).status, 500);
  assert.match(logged.join('\n'), /Request failed code=app\/UNPARSABLE_RESPONSE/);
  assert.doesNotMatch(logged.join('\n'), /marker-token/);
});
