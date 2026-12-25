'use strict';

// Books allows 100 requests a minute for each organization: https://www.zoho.com/books/api/v3/introduction/
const MIN_GAP_MS = 700;
const TIMEOUT_MS = 30 * 1000;
const MAX_MATCHES = 10;
const MAX_REFUND_PAGES = 10;

// kind says what the worker does next:
//   retry   the result is unknown or the problem may pass. Look again later.
//   stop    every other call would fail as well. End this run.
//   refused Books said no to this one. A person has to look.
class BooksError extends Error {
  constructor(kind, reason) {
    super(reason);
    this.kind = kind;
    this.reason = reason;
  }
}

// authHeaders are the headers from the Catalyst connection. All Books calls of this repo are in this file.
function makeBooks({ settings, authHeaders, fetch = globalThis.fetch, sleep, now = Date.now, timeoutMs = TIMEOUT_MS }) {
  let nextCallAt = 0;

  async function call(method, path, { query = {}, body, headers = {} } = {}) {
    const wait = nextCallAt - now();
    if (wait > 0) await sleep(wait);
    nextCallAt = now() + MIN_GAP_MS;

    const url = new URL(`${settings.apiUrl}/books/v3${path}`);
    for (const [name, value] of Object.entries({ organization_id: settings.organizationId, ...query })) {
      url.searchParams.set(name, value);
    }
    let status;
    let text;
    try {
      const res = await fetch(url, {
        method,
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
        headers: { ...authHeaders, ...headers, ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body && JSON.stringify(body)
      });
      status = res.status;
      text = await res.text();
    } catch {
      // Books may have done the work even though no answer arrived.
      throw new BooksError('retry', 'books_no_answer');
    }
    if (status === 401 || status === 403 || status === 429) throw new BooksError('stop', `books_http_${status}`);
    if (status === 408 || status >= 500) throw new BooksError('retry', `books_http_${status}`);
    let json;
    try { json = JSON.parse(text); } catch { throw new BooksError('retry', 'books_bad_answer'); }
    const code = Number.isInteger(json && json.code) ? json.code : 'none';
    // Only the code is kept. The message can contain names and invoice numbers.
    if (status >= 400 || code !== 0) throw new BooksError('refused', `books_refused_${status}_${code}`);
    return json;
  }

  const unexpected = () => new BooksError('retry', 'books_bad_answer');
  const id = (value) => {
    if (!/^\d{1,30}$/.test(String(value))) throw unexpected();
    return String(value);
  };
  const minor = (value) => {
    if (value === undefined || value === null || !Number.isFinite(Number(value))) throw unexpected();
    return Math.round(Number(value) * settings.minorUnits);
  };
  const decimal = (amountMinor) => amountMinor / settings.minorUnits;

  async function getPayment(paymentId) {
    const { payment } = await call('GET', `/customerpayments/${id(paymentId)}`);
    if (!payment || !Array.isArray(payment.invoices)) throw unexpected();
    return {
      id: id(payment.payment_id),
      reference: payment.reference_number,
      customerId: String(payment.customer_id),
      amountMinor: minor(payment.amount),
      appliedMinor: payment.invoices.reduce((sum, invoice) => sum + minor(invoice.amount_applied), 0)
    };
  }

  return {
    getPayment,

    // Every payment in Books that has exactly this reference number.
    async findPayments(reference) {
      const json = await call('GET', '/customerpayments', { query: { reference_number: reference } });
      // The API reference shows customer_payments. customerpayments is accepted too. If neither is there, that is
      // not the same as "nothing found", so do not go on and create a payment.
      const list = json.customer_payments || json.customerpayments;
      if (!Array.isArray(list) || list.length > MAX_MATCHES) throw unexpected();
      const found = [];
      for (const item of list) {
        // The documented list has no reference number, so read each payment to be sure.
        const payment = await getPayment(item.payment_id);
        if (payment.reference === reference) found.push(payment);
      }
      return found;
    },

    async customerCurrency(customerId) {
      const { contact } = await call('GET', `/contacts/${id(customerId)}`);
      if (!contact || typeof contact.currency_code !== 'string') throw unexpected();
      return contact.currency_code;
    },

    // "Update a payment using a custom field's unique value" with X-Upsert: Books creates the payment only if no payment
    // has this value in the unique field yet. A plain POST would create a second one.
    async savePayment({ reference, customerId, invoiceId, amountMinor, date }) {
      const amount = decimal(amountMinor);
      const { payment } = await call('PUT', '/customerpayments', {
        headers: {
          'X-Unique-Identifier-Key': settings.uniqueFieldApiName,
          'X-Unique-Identifier-Value': reference,
          'X-Upsert': 'true'
        },
        body: {
          customer_id: customerId,
          payment_mode: 'others',
          amount,
          date,
          reference_number: reference,
          description: 'Stripe payment',
          invoices: invoiceId ? [{ invoice_id: invoiceId, amount_applied: amount }] : [],
          account_id: settings.accountId,
          custom_fields: [{ label: settings.uniqueFieldLabel, value: reference }]
        }
      });
      if (!payment || payment.reference_number !== reference) throw unexpected();
      return id(payment.payment_id);
    },

    async listRefunds(paymentId) {
      const refunds = [];
      for (let page = 1; page <= MAX_REFUND_PAGES; page++) {
        const json = await call('GET', `/customerpayments/${id(paymentId)}/refunds`, { query: { page, per_page: 200 } });
        if (!Array.isArray(json.payment_refunds)) throw unexpected();
        for (const item of json.payment_refunds) {
          refunds.push({
            id: id(item.payment_refund_id),
            reference: item.reference_number,
            amountMinor: minor(item.amount_fcy ?? item.amount)
          });
        }
        if (!(json.page_context && json.page_context.has_more_page)) return refunds;
      }
      throw unexpected();
    },

    // Books has no unique field for refunds, so the caller has to look with listRefunds first.
    async createRefund({ paymentId, reference, amountMinor, date }) {
      await call('POST', `/customerpayments/${id(paymentId)}/refunds`, {
        body: {
          date,
          refund_mode: 'others',
          reference_number: reference,
          amount: decimal(amountMinor),
          from_account_id: settings.accountId,
          description: 'Stripe refund'
        }
      });
    }
  };
}

module.exports = { makeBooks, BooksError };
