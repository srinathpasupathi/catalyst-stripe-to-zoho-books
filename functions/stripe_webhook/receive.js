'use strict';

const { parseSecrets, verify } = require('./verify');
const { BadEvent, toEntry } = require('./entry');
const { OwnError } = require('./errors');

const answer = (status, body) => ({ status, body });

function parseMode(value) {
  if (value !== 'live' && value !== 'test') throw new OwnError('STRIPE_MODE must be live or test');
  return value === 'live';
}

// store is a function, so the database is only opened after the sender has proved who it is.
async function receive({ method, headers, body, env, store, nowMs, log }) {
  if (method !== 'POST') return answer(405, { error: 'method_not_allowed' });
  const secrets = parseSecrets(env.STRIPE_WEBHOOK_SECRETS);
  const liveMode = parseMode(env.STRIPE_MODE);
  if (!verify({ header: headers['stripe-signature'], body, secrets, nowMs })) {
    return answer(400, { error: 'invalid_signature' });
  }

  let entry;
  try {
    entry = toEntry(JSON.parse(body.toString('utf8')), { liveMode, nowMs });
  } catch (err) {
    if (!(err instanceof BadEvent) && !(err instanceof SyntaxError)) throw err;
    const error = err instanceof BadEvent ? err.message : 'bad_json';
    log('Refused a signed event', error);
    return answer(400, { error });
  }
  if (entry.ignored) return answer(200, { status: 'ignored', reason: entry.ignored });

  const db = await store();
  try {
    await db.insertEntry(entry.row);
  } catch (err) {
    // The insert fails for a repeated event, but also for an outage. Only call it a duplicate if the row is really there.
    // If it is not, the error goes up, Stripe gets a 500, and it sends the event again.
    if (!(await db.entryExists(entry.row.entry_key))) throw err;
    return answer(200, { status: 'duplicate' });
  }
  return answer(200, { status: 'stored' });
}

module.exports = { receive };
