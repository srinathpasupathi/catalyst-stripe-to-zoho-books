'use strict';

// Sends one signed, made-up payment event to your function, without Stripe:
//   STRIPE_SECRET=... node test/send.js YOUR_FUNCTION_URL [BOOKS_CUSTOMER_ID]
// Use it only while the function and the worker point at a Books test organization.
const { paid, signature } = require('./stripe');

const [url, customer] = process.argv.slice(2);
if (!url || !process.env.STRIPE_SECRET) {
  console.error('Usage: STRIPE_SECRET=... node test/send.js YOUR_FUNCTION_URL [BOOKS_CUSTOMER_ID]');
  process.exit(1);
}
const now = Date.now();
const body = JSON.stringify(paid(
  { id: `pi_sample${now}`, metadata: customer ? { books_customer_id: customer } : {} },
  { id: `evt_sample${now}`, created: Math.floor(now / 1000) }
));

(async () => {
  for (const label of ['First delivery', 'Same event again']) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'stripe-signature': signature({ body, secret: process.env.STRIPE_SECRET }) },
      body
    });
    console.log(`${label}: ${res.status} ${await res.text()}`);
  }
})();
