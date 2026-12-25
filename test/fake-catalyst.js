'use strict';

// A small local HTTP server that answers the Catalyst calls this repo makes, so the tests run the real @zcatalyst
// packages without a Catalyst project. It follows the rules that the code relies on: unique and mandatory columns,
// column lengths, and 300 rows per SELECT. = ignores upper and lower case, a unique column does not. It is not a full
// Data Store.
//
// An UPDATE with a condition is not a lock, so this fake does not treat it as one: it finds its rows, waits, and then
// writes. An insert into a unique column has one winner.
const http = require('http');
const { setTimeout: sleep } = require('timers/promises');

const MAX_SELECT = 300;

const matches = (row, where) => where.every(([column, op, value]) => {
  const [a, b] = typeof value === 'string' ? [String(row[column] ?? '').toLowerCase(), value.toLowerCase()] : [BigInt(row[column] ?? 0), value];
  return { '=': a === b, '>': a > b, '>=': a >= b, '<=': a <= b }[op];
});

function pairs(text, separator, operators) {
  return text.split(separator).map((part) => {
    const c = new RegExp(`^(\\w+) (${operators}) (?:'([^']*)'|(\\d+))$`).exec(part);
    if (!c) throw new Error('The fake does not understand: ' + part);
    return [c[1], c[2], c[3] === undefined ? BigInt(c[4]) : c[3]];
  });
}
const conditions = (text) => pairs(text, ' AND ', '=|>=|<=|>');

async function startFake(schema) {
  const tables = Object.fromEntries(Object.keys(schema).map((name) => [name, []]));
  let nextId = 17000000000001n;
  const fake = { tables, calls: [], jobs: [], connectionHeaders: {}, before: null, after: null, broken: null };

  function problem(table, row, existing) {
    for (const [column, value] of Object.entries(row)) {
      if (column === 'ROWID') continue;
      const rule = schema[table][column];
      if (!rule) return [400, `No column ${column}`];
      if (rule.type === 'int' && !/^-?\d{1,19}$/.test(String(value))) return [400, `${column} must be a number`];
      if (rule.max && String(value).length > rule.max) return [400, `${column} is too long`];
      if (rule.unique && tables[table].some((other) => other !== existing && other[column] === String(value))) {
        return [409, `Duplicate value for ${column}`, 'DUPLICATE_VALUE'];
      }
    }
    if (!existing) for (const [column, rule] of Object.entries(schema[table])) {
      if (rule.mandatory && (row[column] === undefined || row[column] === '')) return [400, `${column} is mandatory`];
    }
    return null;
  }

  // Values come back as text, the way numbers do.
  const asText = (row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, String(v)]));

  async function query(sql) {
    const update = /^UPDATE (\w+) SET (.+) WHERE (.+)$/.exec(sql);
    if (update) {
      const [, table, set, where] = update;
      const values = asText(Object.fromEntries(pairs(set, ', ', '=').map(([column, , value]) => [column, value])));
      const found = tables[table].filter((row) => matches(row, conditions(where)));
      await sleep(20);
      for (const row of found) Object.assign(row, values);
      return [200, found.map((row) => ({ [table]: { ROWID: row.ROWID, ...values } }))];
    }
    const m = /^SELECT (.+?) FROM (\w+) WHERE (.+?)(?: ORDER BY (\w+) ASC)?(?: LIMIT (\d+), (\d+))?$/.exec(sql);
    if (!m) throw new Error('The fake does not understand: ' + sql);
    const [, columns, table, where, order, start = 1, limit = MAX_SELECT] = m;
    if (Number(limit) > MAX_SELECT) return [400, 'Too many rows asked for'];
    const rows = tables[table].filter((row) => matches(row, conditions(where)));
    if (order) rows.sort((a, b) => (BigInt(a[order]) < BigInt(b[order]) ? -1 : 1));
    const from = Math.max(Number(start) - 1, 0); // LIMIT counts from 1
    return [200, rows.slice(from, from + Number(limit)).map((row) => ({
      [table]: Object.fromEntries(columns.split(', ').map((c) => [c, row[c] ?? null]))
    }))];
  }

  function answer(method, path, body) {
    if (path === '/query') return query(body.query);
    if (path.startsWith('/connection-details?')) return [200, { headers: fake.connectionHeaders, parameters: {} }];
    if (path === '/job_scheduling/job') {
      fake.jobs.push(body);
      return [200, { job_id: String(nextId++), job_meta_details: body }];
    }
    const [, table] = /^\/table\/(\w+)\/row$/.exec(path) || [];
    if (!table) throw new Error('The fake does not know: ' + path);
    const [input] = body;
    const existing = method === 'PATCH' ? tables[table].find((row) => row.ROWID === String(input.ROWID)) : undefined;
    if (method === 'PATCH' && !existing) return [404, 'No such row'];
    const bad = problem(table, input, existing);
    if (bad) return bad;
    if (existing) return [200, [Object.assign(existing, asText(input))]];
    const row = { ...asText(input), ROWID: String(nextId++) };
    tables[table].push(row);
    return [201, [row]];
  }

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString();
    const path = req.url.replace('/baas/v1/project/1', '');
    const call = { method: req.method, path, headers: req.headers, raw };
    fake.calls.push(call);
    // Tests use these to break or delay a call before it is applied, or to lose the reply after it is.
    if (fake.before && await fake.before(call) === 'drop') return req.socket.destroy();
    let result;
    try { result = await answer(req.method, path, raw && JSON.parse(raw)); } catch (err) { result = [400, err.message]; }
    if (fake.after && await fake.after(call) === 'drop') return req.socket.destroy();
    // A reply that is not valid JSON.
    const broken = fake.broken && fake.broken(call);
    if (broken) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(broken); }
    const [status, data, code = 'FAKE_ERROR'] = result;
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(status < 300 ? { status: 'success', data }
      : { status: 'failure', data: { error_code: code, message: data } }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  // The SDK reads this variable for its API address when the request does not carry one.
  process.env.X_ZOHO_CATALYST_CONSOLE_URL = `http://127.0.0.1:${server.address().port}`;
  fake.stop = () => { server.closeAllConnections(); server.close(); };
  // The headers Catalyst puts on a request or a job context for a caller who is not signed in.
  fake.catalystHeaders = {
    'x-zc-projectid': '1', 'x-zc-project-key': 'k', 'x-zc-environment': 'Development',
    'x-zc-admin-cred-type': 'token', 'x-zc-admin-cred-token': 'fake-admin-token', 'x-zc-user-type': 'user'
  };
  return fake;
}

module.exports = { startFake };
