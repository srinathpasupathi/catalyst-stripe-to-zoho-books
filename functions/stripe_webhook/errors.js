'use strict';

// An error made by this repo. Its message is safe to log.
class OwnError extends Error {}

// What may be logged about an error. The message of an SDK error can hold a raw reply, and with it an access token or
// customer data, so only its code and status are used.
function describe(err) {
  if (err instanceof OwnError) return err.message;
  const { code, statusCode, name } = err || {};
  return `code=${code || name || 'unknown'} status=${statusCode || 'none'}`;
}

module.exports = { OwnError, describe };
