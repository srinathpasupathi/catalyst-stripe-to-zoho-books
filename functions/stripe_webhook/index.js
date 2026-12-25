'use strict';

const { describe } = require('./errors');
const { receive } = require('./receive');
const openStore = require('./store');

const MAX_BODY_BYTES = 1024 * 1024;

// Collects the raw bytes. The signature covers these, so nothing may parse the body first.
async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size <= MAX_BODY_BYTES) chunks.push(chunk);
  }
  return size > MAX_BODY_BYTES ? null : Buffer.concat(chunks);
}

function reply(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

module.exports = async (req, res) => {
  try {
    const body = await readBody(req);
    if (!body) return reply(res, 413, { error: 'body_too_large' });
    const result = await receive({
      method: req.method,
      headers: req.headers,
      body,
      env: process.env,
      store: () => openStore(req),
      nowMs: Date.now(),
      log: console.error
    });
    reply(res, result.status, result.body);
  } catch (err) {
    console.error('Request failed', describe(err));
    reply(res, 500, { error: 'internal_error' });
  }
};
