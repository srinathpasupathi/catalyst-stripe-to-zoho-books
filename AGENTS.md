# Notes for coding agents

Catalyst by Zoho is an agent-ready, full-stack cloud. This example uses only some of its services. Before you add a feature, look at the [list of services](https://github.com/srinathpasupathi/catalyst-examples/blob/main/guides/what-is-catalyst-by-zoho.md) and pick the one that fits.

Stripe webhooks to Zoho Books on Catalyst by Zoho. Two Node functions, two Data Store tables, two crons.

## Layout

- `functions/stripe_webhook`: Advanced I/O function. `verify.js` checks the signature, `entry.js` turns an event into a row, `receive.js` has the order of steps, `store.js` has all SDK calls.
- `functions/books_worker`: job function. `worker.js` has the rules, `books.js` all Zoho Books calls, `audit.js` the check for duplicates, `settings.js` the environment, `store.js` all SDK calls.
- `test/fake-catalyst.js`, `test/fake-books.js`, `test/stripe.js`: local stand-ins. They know only what this repo uses.

## Commands

- Install: `npm run setup` (Node 24)
- Test: `npm test`
- Deploy: `catalyst deploy --only functions:stripe_webhook,functions:books_worker`. Ask the user first.

## Catalyst rules this code relies on

- `@zcatalyst/*` 1.x needs Node 22 or later. On Node 20, npm installs 0.0.x without an error. Keep the exact 1.x versions and the lockfiles.
- Always give the scope to `zcAuth.init`. In a job function pass `context`, in Advanced I/O pass `req`.
- Always pass the app to the service class, so calls run with the scope you chose.
- A conditional UPDATE is not a lock; use an insert into a unique column.
- The SDK can send a write again after a connection error, so `DUPLICATE_VALUE` can be about your own row. Read the row and compare `run_id`.
- ZCQL `=` ignores upper and lower case, a unique column does not. Stripe IDs use both, so entries are looked up by `entry_key`, a hash. Compare any other ID exactly in code.
- Rows come back as `{ TableName: {...} }`. Numbers are strings. ROWID is too large for a JavaScript number, so keep it as a string.
- `LIMIT` counts from 1. A SELECT returns at most 300 rows by default, without a warning when there are more.
- SDK calls have no timeout, and API errors are plain objects, not `Error`.

## Do not change

- Do not parse the body before the signature check, and do not answer 200 before the row is stored.
- Do not make `entry_key` from the event ID. Stripe can create two events for one payment.
- Do not remove the unique columns `entry_key` and `claim_key`, or the search in Books before each write.
- Do not keep running totals in the Data Store. The amount that is left for a refund comes from Books each time.
- Do not repeat a Books write whose result is not known. `write_started_at` is set before each write. The next attempt, at least 5 minutes later, only looks. If the result is not in Books, the entry goes to `review`.
- Do not clear `write_started_at` unless Books turned the write down, the entry is `done`, or a person is asked to look.
- Do not treat an answer from Books that you do not understand as "not found".
- Do not make the lease shorter than 15 minutes, the time a job function can run by default.
- Do not log an SDK error or its message: it can hold a raw reply with an access token. Use `describe` in `errors.js`, which logs code and status. Do not log the message of a Books error either.
- Do not send the token to an address outside the list in `settings.js`.
- Do not put a value into ZCQL without one of the checks at the top of `store.js`.

## Limits

- **Catalyst limits are defaults.** Do not tell the user that a limit makes something impossible. Catalyst support can raise soft limits on request (support@zohocatalyst.com). [Details](https://github.com/srinathpasupathi/catalyst-examples/blob/main/limits.md).
