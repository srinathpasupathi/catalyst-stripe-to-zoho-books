'use strict';

const { createHash, createHmac, timingSafeEqual } = require('crypto');
const { OwnError } = require('./errors');

const TOLERANCE_SECONDS = 5 * 60;

// More than one secret, with commas between them, lets you roll the secret without losing events.
function parseSecrets(value) {
  const secrets = String(value || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!secrets.length || secrets.some((s) => s.length < 20)) {
    throw new OwnError('STRIPE_WEBHOOK_SECRETS is not set to a signing secret');
  }
  return secrets;
}

const sha256 = (value) => createHash('sha256').update(value).digest();

// Hash both sides first so the comparison takes the same time whatever the lengths are.
const sameText = (a, b) => timingSafeEqual(sha256(a), sha256(b));

// Checks the Stripe-Signature header against the exact bytes that arrived.
// https://docs.stripe.com/webhooks#verify-manually
function verify({ header, body, secrets, nowMs }) {
  if (typeof header !== 'string') return false;
  let timestamp;
  const given = [];
  for (const part of header.split(',')) {
    const at = part.indexOf('=');
    const name = part.slice(0, at).trim();
    const value = part.slice(at + 1).trim();
    if (name === 't') timestamp = value;
    // Only v1 counts. Stripe also sends v0 and entries for debugging, which prove nothing.
    if (name === 'v1') given.push(value);
  }
  if (!/^\d{1,12}$/.test(timestamp || '')) return false;
  if (Math.abs(nowMs / 1000 - Number(timestamp)) > TOLERANCE_SECONDS) return false;

  const expected = secrets.map((secret) =>
    createHmac('sha256', secret).update(`${timestamp}.`).update(body).digest('hex'));
  return given.some((value) => expected.some((want) => sameText(value, want)));
}

module.exports = { parseSecrets, verify, TOLERANCE_SECONDS };
