'use strict';

const { createHmac } = require('crypto');

// A stand-in for Stripe. The secret is made up and does not have the format of a real one.
const SECRET = 'not-a-real-signing-secret-1';

function signature({ body, secret = SECRET, timestamp = Math.floor(Date.now() / 1000) }) {
  return `t=${timestamp},v1=${createHmac('sha256', secret).update(`${timestamp}.`).update(body).digest('hex')}`;
}

let counter = 0;
const event = (type, object, extra = {}) => ({
  id: `evt_test${++counter}`, object: 'event', type, livemode: false, created: 1798156800, data: { object }, ...extra
});

const paid = (extra = {}, eventExtra) => event('payment_intent.succeeded', {
  id: 'pi_test1', object: 'payment_intent', amount: 1050, amount_received: 1050, currency: 'usd',
  metadata: { books_customer_id: '9030001' }, ...extra
}, eventExtra);

const refund = (type, status, extra = {}) => event(type, {
  id: 're_test1', object: 'refund', amount: 400, currency: 'usd', payment_intent: 'pi_test1', status, ...extra
});

module.exports = { SECRET, signature, event, paid, refund };
