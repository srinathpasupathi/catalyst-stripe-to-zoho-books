'use strict';

const { setTimeout: sleep } = require('timers/promises');
const { audit, parseDays } = require('./audit');
const { makeBooks } = require('./books');
const { OwnError, describe } = require('./errors');
const { readSettings } = require('./settings');
const { run } = require('./worker');
const open = require('./store');

function remainingMs(context) {
  const ms = Number(context.getRemainingExecutionTimeMs());
  // Without this check a missing value would become NaN, and the time limit would never be seen.
  if (!Number.isFinite(ms)) throw new OwnError('Could not read the remaining execution time');
  return ms;
}

module.exports = async (jobRequest, context) => {
  try {
    // Read the settings first. If one is wrong, the job fails before it touches an entry.
    const settings = readSettings(process.env);
    const { store, connectionHeaders } = await open(context);
    const authHeaders = await connectionHeaders(settings.connection);
    const books = makeBooks({ settings, authHeaders, sleep });
    const deps = { store, books, settings, now: Date.now, remainingMs: () => remainingMs(context), log: console.error };

    const params = jobRequest.getAllJobParams() || {};
    let ok;
    if (params.task === 'audit') {
      const counts = await audit({ ...deps, days: parseDays(params.days) });
      console.log('Audit finished', JSON.stringify(counts));
      ok = counts.complete && !counts.duplicates && !counts.missing;
    } else {
      const counts = await run(deps);
      console.log('Run finished', JSON.stringify(counts));
      // A failed job is easy to spot in the console, so new entries for a person count as a failure too.
      ok = !counts.errors && !counts.review && !counts.unclear && !counts.stopped;
    }
    if (ok) context.closeWithSuccess(); else context.closeWithFailure();
  } catch (err) {
    console.error('Job failed', describe(err));
    context.closeWithFailure();
  }
};
