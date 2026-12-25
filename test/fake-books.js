'use strict';

// A small local copy of the Zoho Books calls this repo makes, written from the public API reference:
// https://www.zoho.com/books/api/v3/customer-payments/ . It is a model of the documentation, not of the real service.
const http = require('http');

async function startBooks({ token, organizationId }) {
  const books = { payments: [], refunds: [], contacts: {}, calls: [], before: null, after: null, hideFromSearch: false, pageSize: 200 };
  let nextId = 9030000000001;
  const refuse = (status, code) => [status, { code, message: 'Refused by the fake for Example Person' }];

  function answer(method, url, headers, body) {
    if (headers.authorization !== `Zoho-oauthtoken ${token}`) return refuse(401, 57);
    if (url.searchParams.get('organization_id') !== organizationId) return refuse(400, 6041);
    const path = url.pathname.replace('/books/v3', '');

    if (path === '/customerpayments' && method === 'GET') {
      const reference = url.searchParams.get('reference_number');
      // Finds more than asked for, so the code has to compare the references itself.
      const list = books.hideFromSearch ? []
        : books.payments.filter((p) => p.reference_number.toLowerCase().startsWith(reference.toLowerCase()));
      return [200, { code: 0, customer_payments: list.map((p) => ({ payment_id: p.payment_id, amount: p.amount })), page_context: null }];
    }
    if (path === '/customerpayments' && method === 'PUT') {
      if (headers['x-upsert'] !== 'true' || headers['x-unique-identifier-key'] !== 'cf_stripe_payment_id') return refuse(400, 4);
      if (!books.contacts[body.customer_id]) return refuse(404, 1002);
      const unique = headers['x-unique-identifier-value'];
      let payment = books.payments.find((p) => p.unique === unique);
      if (!payment) books.payments.push(payment = { payment_id: String(nextId++) });
      Object.assign(payment, body, { unique });
      return [200, { code: 0, payment }];
    }
    const contact = /^\/contacts\/(\d+)$/.exec(path);
    if (contact) return books.contacts[contact[1]] ? [200, { code: 0, contact: books.contacts[contact[1]] }] : refuse(404, 1002);

    const [, id, refunds] = /^\/customerpayments\/(\d+)(\/refunds)?$/.exec(path) || [];
    const payment = books.payments.find((p) => p.payment_id === id);
    if (!payment) return refuse(404, 1002);
    const own = books.refunds.filter((r) => r.payment_id === id);
    if (!refunds) return [200, { code: 0, payment }];
    if (method === 'GET') {
      const page = Number(url.searchParams.get('page'));
      return [200, {
        code: 0,
        payment_refunds: own.slice((page - 1) * books.pageSize, page * books.pageSize)
          .map(({ amount, ...r }) => ({ ...r, amount_fcy: amount })),
        page_context: { page, has_more_page: own.length > page * books.pageSize }
      }];
    }
    books.refunds.push({ payment_refund_id: String(nextId++), payment_id: id, ...body });
    return [200, { code: 0, payment_refunds: [books.refunds.at(-1)] }];
  }

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString();
    const url = new URL(req.url, 'http://localhost');
    const call = { method: req.method, path: url.pathname.replace('/books/v3', ''), headers: req.headers, body: raw && JSON.parse(raw) };
    books.calls.push(call);
    // A test can return [status, body] or 'drop' here. before runs ahead of the work, after runs when it is done.
    const early = books.before && books.before(call);
    if (early === 'drop') return req.socket.destroy();
    let result = early || answer(req.method, url, req.headers, call.body);
    const late = books.after && books.after(call);
    if (late === 'drop') return req.socket.destroy();
    if (late) result = late;
    res.writeHead(result[0], { 'content-type': 'application/json' });
    res.end(typeof result[1] === 'string' ? result[1] : JSON.stringify(result[1]));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  books.origin = `http://127.0.0.1:${server.address().port}`;
  books.stop = () => { server.closeAllConnections(); server.close(); };
  books.writes = () => books.calls.filter((c) => c.method !== 'GET').length;
  return books;
}

module.exports = { startBooks };
