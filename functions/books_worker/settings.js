'use strict';

const { OwnError } = require('./errors');

// The API hosts listed at https://www.zoho.com/books/api/v3/introduction/. The access token is only sent to one of these.
const HOSTS = ['com', 'eu', 'in', 'com.au', 'jp', 'ca', 'com.cn', 'sa', 'ae'].map((end) => `https://www.zohoapis.${end}`);

// https://docs.stripe.com/currencies#zero-decimal
// UGX and ISK are left out on purpose: Stripe sends them with two decimals.
const ZERO_DECIMAL = ['BIF', 'CLP', 'DJF', 'GNF', 'JPY', 'KMF', 'KRW', 'MGA', 'PYG', 'RWF', 'VND', 'VUV', 'XAF', 'XOF', 'XPF'];
const THREE_DECIMAL = ['BHD', 'IQD', 'JOD', 'KWD', 'LYD', 'OMR', 'TND'];

function readSettings(env) {
  const need = (name, pattern) => {
    const value = String(env[name] || '').trim();
    if (!pattern.test(value)) throw new OwnError(`${name} is missing or not valid`);
    return value;
  };
  const apiUrl = need('BOOKS_API_URL', /^https:/);
  if (!HOSTS.includes(apiUrl)) throw new OwnError('BOOKS_API_URL is not a Zoho API address');
  const currency = need('BOOKS_CURRENCY', /^[A-Z]{3}$/);
  if (THREE_DECIMAL.includes(currency)) throw new OwnError('BOOKS_CURRENCY has three decimals, which this example does not handle');
  const timeZone = need('BOOKS_TIME_ZONE', /^[A-Za-z0-9_+/-]+$/);
  try { new Intl.DateTimeFormat('en-CA', { timeZone }); } catch { throw new OwnError('BOOKS_TIME_ZONE is not a known time zone'); }
  return {
    apiUrl,
    organizationId: need('BOOKS_ORGANIZATION_ID', /^\d{1,30}$/),
    connection: need('BOOKS_CONNECTION', /^(?!replace-me$)[\w-]{1,100}$/),
    accountId: need('BOOKS_ACCOUNT_ID', /^\d{1,30}$/),
    uniqueFieldApiName: need('BOOKS_UNIQUE_FIELD_API_NAME', /^cf_\w{1,100}$/),
    uniqueFieldLabel: need('BOOKS_UNIQUE_FIELD_LABEL', /^[^\r\n]{1,100}$/),
    currency,
    timeZone,
    minorUnits: ZERO_DECIMAL.includes(currency) ? 1 : 100
  };
}

// The day of a payment depends on the time zone of the organization.
function dayIn(timeZone, ms) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(ms);
  const get = (type) => parts.find((part) => part.type === type).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

module.exports = { readSettings, dayIn };
