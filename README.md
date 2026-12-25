# Stripe payments to Zoho Books on Catalyst by Zoho

Records each Stripe payment and refund once in Zoho Books, from signed webhooks, with Catalyst by Zoho functions and a job.

I work on Catalyst at Zoho. This is my own example, not an official Zoho product.

**About Catalyst by Zoho:** it is an [agent-ready, full-stack cloud](https://catalyst.zoho.com/). One project brings front-end hosting, functions, app hosting, databases, file storage, sign-in, jobs, events and AI services. Coding agents can work with it through [agent skills](https://catalyst.zoho.com/catalyst-agent-skills.html), an [MCP server](https://docs.catalyst.zoho.com/en/ai-toolkit/catalyst-mcp-server/overview/) and a [CLI mode without prompts](https://docs.catalyst.zoho.com/en/ai-toolkit/ni-cli/motivation/).

What it does:

- Checks the Stripe signature on the raw body, and stores the event before it answers.
- Records the payment in Zoho Books from a job, a few minutes later.
- Copes with repeated events, events in the wrong order, refunds, and a crash between the call to Books and the write to the database.
- Leaves what it cannot decide for a person, with the reason.
- Has an audit job that looks for payments and refunds that are in Books twice or not at all.

**Not tested with Stripe or Zoho Books.** No real Stripe account, Books organization or Catalyst connection was used. The Catalyst side was tested live with signed, made-up events and a small stand-in for Books. See [Status](#status).

**Check first if you need this.** Zoho Books has its own [Stripe integration](https://www.zoho.com/us/books/help/online-payments/stripe.html) for customers who pay an invoice online. This example is for payments that start somewhere else, such as your own checkout. Do not use both for the same payments, or each one is recorded twice.

## Status

- **Live, on 25 December 2026, in the Development environment of one Catalyst project (India):** signature checks on the raw body, repeated and simultaneous events, events in the wrong order, partial refunds, lost answers from a stand-in for Books, 20 overlapping runs of the worker, one run by a schedule, and the audit. [RESULTS.md](RESULTS.md) has the details.
- **Locally:** 51 automated tests on Node 24, with the real SDK packages against small fakes of the Data Store, Stripe and Zoho Books on localhost.
- **Not tested:** a real Stripe account, a real Books organization, and the Catalyst connection that gets the Books token. The stand-in for Books is written from the public API reference, so the real service can behave differently. The Production environment was not tested either.

Start with a Books test organization and Stripe's test mode.

## How it fits together

```
Stripe --> Advanced I/O function stripe_webhook --> Data Store: StripeBooksEntries
             signature, store, answer 200                  |
                                                           |
Cron, every 5 minutes --> Job function books_worker -------+
                             |          |
                             |          +--> Data Store: StripeBooksClaims
                             +--> Zoho Books, through a Catalyst connection
```

| Event from Stripe | What happens |
|---|---|
| `payment_intent.succeeded` | A customer payment in Books |
| `refund.created`, `refund.updated` with status `succeeded` | A refund of that payment in Books |
| `refund.failed`, or a refund with status `failed` or `canceled` | Nothing if the refund is not in Books yet. Otherwise a person has to look |
| Everything else | Answered with 200 and ignored |

## Can a payment still be recorded twice?

These cases are covered:

| Case | What stops it |
|---|---|
| Stripe sends an event again, or creates two events for one payment | One row per payment: `entry_key` is unique and made from the payment ID, not the event ID |
| Two jobs run at the same time | One run per attempt: `claim_key` in StripeBooksClaims is unique |
| Books saved a payment or refund, but its answer got lost or the job died | `write_started_at` is set before each write to Books. After that, the next run only searches Books. If the entry is there, it is `done`. If not, it goes to `review`. It is not written again by itself |
| The search in Books misses a payment | Payments are saved with a [unique custom field](https://www.zoho.com/books/api/v3/customer-payments/), so Books should update the payment instead of adding one |

These are **not** covered:

1. **Someone or something else records the payment as well**, by hand or through the Stripe integration of Books, without the Stripe payment ID as the reference number.
2. **You set an entry with `write_outcome_unknown` back to `pending` although it is in Books.** That tells the job to write it. Look in Books first. Books has no unique field for refunds, so nothing else stops a second refund.
3. **The unique field is not set up as described below.** Then only the search and the review protect you.
4. **Someone changes the reference number or the unique field in Books** before the job has finished with that payment.

How to find them:

- Run the audit job (step 9). It finds references that are in Books twice, so cases 2 and 3.
- For case 1, look in Books for payments of the same customer with the same amount and about the same date. For case 4, look for payments whose reference does not start with `pi_`.

## Quickest way

Clone this repo, open it in Claude Code, Codex or Cursor, and paste the prompt from [PROMPT.md](PROMPT.md).

## Doing it yourself

You need a Catalyst project, a Zoho Books organization, a Stripe account, Node 24 and the Catalyst CLI (`npm install -g zcatalyst-cli`, then `catalyst login`).

1. In Zoho Books, add a custom field to the payments received: a text field with the label `Stripe Payment ID`. Set it to **not accept duplicate values**. Note its API name, for example `cf_stripe_payment_id`.

2. In Zoho Books, choose the account the money goes to. A separate account such as "Stripe clearing" makes it easier to compare with your payouts. You need its account ID.

3. In the Catalyst console, open [Connections](https://docs.catalyst.zoho.com/en/cloud-scale/help/connections/introduction/) and create a connection to Zoho Books with these scopes: `ZohoBooks.customerpayments.READ`, `ZohoBooks.customerpayments.CREATE`, `ZohoBooks.customerpayments.UPDATE`, `ZohoBooks.contacts.READ`.

4. In the console, open Data Store and create two tables. The names have to match exactly.

   `StripeBooksEntries`

   | Column | Type | Settings |
   |---|---|---|
   | `entry_key` | Var Char, 64 | Is Mandatory, **Is Unique** |
   | `entry_kind` | Var Char, 20 | Is Mandatory |
   | `event_id` | Var Char, 100 | |
   | `object_id` | Var Char, 100 | Is Mandatory. The payment or refund ID |
   | `payment_intent` | Var Char, 100 | Is Mandatory |
   | `amount_minor` | BigInt | As Stripe sends it, for example in cents |
   | `currency` | Var Char, 3 | |
   | `occurred_at` | BigInt | |
   | `customer_id` | Var Char, 30 | |
   | `invoice_id` | Var Char, 30 | |
   | `status` | Var Char, 20 | Is Mandatory. `pending`, `done` or `review` |
   | `attempts` | Int | |
   | `next_attempt_at` | BigInt | |
   | `received_at` | BigInt | |
   | `books_id` | Var Char, 30 | |
   | `note` | Var Char, 60 | |
   | `write_started_at` | BigInt | Set while the result of a write to Books is not known |

   `StripeBooksClaims`

   | Column | Type | Settings |
   |---|---|---|
   | `claim_key` | Var Char, 50 | Is Mandatory, **Is Unique** |
   | `run_id` | Var Char, 36 | Is Mandatory |
   | `claimed_at` | BigInt | |

   Times are in milliseconds since 1970. Without the two unique columns, payments can be recorded twice.

5. Link the folder to your project. Check afterwards that the content of `catalyst.json` is unchanged. The project ID is in the [General settings](https://docs.catalyst.zoho.com/en/getting-started/set-up-a-catalyst-project/general-settings/) of your project, and the org ID is part of the [console URL](https://docs.catalyst.zoho.com/en/getting-started/catalyst-organizations/).

   ```sh
   catalyst init --org YOUR_ORG_ID -p YOUR_PROJECT_ID -ni
   ```

6. Copy the two configs and fill them in. Both copies are in `.gitignore`.

   ```sh
   cp functions/stripe_webhook/catalyst-config.example.json functions/stripe_webhook/catalyst-config.json
   cp functions/books_worker/catalyst-config.example.json functions/books_worker/catalyst-config.json
   ```

   | Variable | Meaning |
   |---|---|
   | `STRIPE_WEBHOOK_SECRETS` | The signing secret of the webhook endpoint, from step 8. Two with a comma between them while you change it |
   | `STRIPE_MODE` | `test` or `live`. Events of the other mode are refused |
   | `BOOKS_API_URL` | The [API address](https://www.zoho.com/books/api/v3/introduction/) of your data centre, such as `https://www.zohoapis.eu` |
   | `BOOKS_ORGANIZATION_ID` | From Zoho Books |
   | `BOOKS_CONNECTION` | The link name of the connection |
   | `BOOKS_CURRENCY` | The base currency of the organization. Other currencies go to review |
   | `BOOKS_TIME_ZONE` | The time zone of the organization, such as `Europe/Berlin`. It decides the date of a payment |
   | `BOOKS_ACCOUNT_ID` | The account from step 2 |
   | `BOOKS_UNIQUE_FIELD_API_NAME`, `BOOKS_UNIQUE_FIELD_LABEL` | The custom field from step 1 |

7. Install, test and deploy.

   ```sh
   npm run setup
   npm test
   catalyst deploy --only functions:stripe_webhook,functions:books_worker
   ```

8. In Stripe, create a [webhook endpoint](https://docs.stripe.com/webhooks) with the URL of `stripe_webhook` and the events `payment_intent.succeeded`, `refund.created`, `refund.updated` and `refund.failed`. Put its signing secret into the config and deploy again. Until then the function answers 500 and Stripe tries again later.

9. In the console, open Job Scheduling.

   - Create a [job pool](https://docs.catalyst.zoho.com/en/job-scheduling/help/implementation/create-jobpool/) of type Function. Its memory [must be higher](https://docs.catalyst.zoho.com/en/job-scheduling/help/jobpool/key-concepts/) than the memory of `books_worker`.
   - Create a [pre-defined cron](https://docs.catalyst.zoho.com/en/job-scheduling/help/implementation/submit-job-predefined-cron/) that runs every 5 minutes and submits a job for `books_worker`. Set retries to 0, because the next run comes soon anyway.
   - Create a second cron, once a day, for the same function with the job parameters `task` = `audit` and `days` = `7`.

10. Tell Stripe whose payment it is. Put the Books customer ID, and the invoice ID if there is one, into the [metadata](https://docs.stripe.com/metadata) of the PaymentIntent. With Checkout or a payment link, use `payment_intent_data.metadata`.

    ```js
    metadata: { books_customer_id: '460000000026049', books_invoice_id: '460000000028054' }
    ```

    These are the internal IDs from Books, not a name or an invoice number. Set them on your server, never from what a browser sends.

## Entries that need a person

Look in StripeBooksEntries for `status` = `review`. The job that puts an entry there also ends as failed, so you can see it in the console. Fix the cause, then set `status` back to `pending` and the next run tries again. If you record it by hand in Books instead, use the Stripe ID as the reference number.

| `note` | Meaning |
|---|---|
| `no_books_customer`, `bad_books_id` | The metadata is missing or not a Books ID. You can fill in `customer_id` in the row |
| `other_currency`, `customer_currency` | The payment or the customer uses another currency than `BOOKS_CURRENCY` |
| `differs_in_books` | Books has this reference with another customer or amount |
| `duplicate_in_books` | Books has this reference more than once |
| `needs_credit_note` | The refund is larger than the part of the payment that is not applied to an invoice |
| `payment_not_in_books` | A refund waited 4 days for its payment |
| `refund_failed_after_success` | Stripe first reported this refund as succeeded. It may be in Books |
| `write_outcome_unknown` | A write to Books got no clear answer, and the payment or refund was not there later. Look in Books. If it is there, set `status` to `done` and `note` to `none`. If it is not, set `status` to `pending`, and the next run writes it |
| `books_refused_...` | Books said no. The numbers are the HTTP status and the Books error code |

## API

`stripe_webhook` is public, because Stripe cannot sign in to Catalyst. The signature is the only check, and nothing is read or stored before it.

This sends one signed, made-up payment twice. Use it only while everything points at a Books test organization.

```sh
STRIPE_SECRET=YOUR_SIGNING_SECRET npm run send -- YOUR_STRIPE_WEBHOOK_FUNCTION_URL YOUR_TEST_CUSTOMER_ID
```

```
First delivery: 200 {"status":"stored"}
Same event again: 200 {"status":"duplicate"}
```

A request without a valid signature is refused:

```sh
curl -i -X POST YOUR_STRIPE_WEBHOOK_FUNCTION_URL -d '{}'
```

```
HTTP/1.1 400 Bad Request
{"error":"invalid_signature"}
```

## Things that can catch you out

- **Node 20 breaks this without an error.** The `@zcatalyst/*` 1.x packages need Node 22 or later. On Node 20, npm installs 0.0.x versions instead and says nothing. Use Node 24 and `npm run setup`, which uses the lockfiles.
- **Stripe does not promise an order.** A refund can arrive before its payment. It then waits. Stripe [tries again for up to three days](https://docs.stripe.com/webhooks).
- **A refund can fail after it succeeded.** Stripe reports that [with a later event](https://docs.stripe.com/refunds). This example does not undo the refund in Books. It puts it up for review.
- **Refunds of invoice payments need a credit note.** The refund call of Books used here only covers money that is not applied to an invoice.
- **Stripe fees are not recorded.** The full amount goes to `BOOKS_ACCOUNT_ID`. Record fees and payouts separately. Disputes are not handled either.
- **An outage of Books can leave work for you.** Each write that ended in a timeout or a server error, and that is not in Books later, goes to `review`. That is on purpose: a second look by a person costs less than a payment in the books twice.
- **Catalyst can answer 429 before your code runs**, when too many functions run at once. Nothing is stored then, and Stripe has to send the event again.
- **Settings can take a moment.** In one test, a job that started right after a deploy still ran with the old environment variables. Wait a little before you try a new setting.
- **Not every currency has cents.** Stripe sends [yen without decimals](https://docs.stripe.com/currencies#zero-decimal), for example. Currencies with three decimals are refused in the settings. The lists are in `functions/books_worker/settings.js`. They were not compared with Stripe's current page, so look up your `BOOKS_CURRENCY` there first.
- **A job has 15 minutes by default.** A run stops early and the next one goes on. An entry whose run died waits 20 minutes.
- **Books limits requests** to [100 a minute for each organization](https://www.zoho.com/books/api/v3/introduction/), and your other integrations count too. The job waits between calls, and stops for this run after a 429.
- **The API reference marks `invoices` as required.** For a payment without an invoice this example sends an empty list. Try that in your test organization first.
- **A deploy replaces the environment variables** with those in `catalyst-config.json`. Keep the file complete.

## When not to use this

- Customers pay Books invoices online. Use the Stripe integration of Zoho Books.
- You need fees, payouts, disputes, taxes or several currencies in the books.
- You use Stripe Connect. Events from connected accounts are ignored.
- You capture one PaymentIntent in several parts. Only one payment is recorded for each PaymentIntent.
- You need the payment in Books within seconds. It takes up to 5 minutes, and longer after a failure.

## Limits

Limits of Catalyst itself that this repo mentions are defaults or what one test project showed, not fixed ceilings. Catalyst support can raise soft limits on request: write to support@zohocatalyst.com with your project, the limit and the number you need. See [Catalyst limits and how to raise them](https://github.com/srinathpasupathi/catalyst-examples/blob/main/limits.md).

## Related examples

- [catalyst-crm-duplicate-phone-check](https://github.com/srinathpasupathi/catalyst-crm-duplicate-phone-check): find Zoho CRM records that share a phone number
- [catalyst-zoho-token-service](https://github.com/srinathpasupathi/catalyst-zoho-token-service): call Zoho APIs with a valid access token
- [catalyst-cron-heartbeat](https://github.com/srinathpasupathi/catalyst-cron-heartbeat): get an alert when a scheduled job did not run
- [catalyst-feed-digest](https://github.com/srinathpasupathi/catalyst-feed-digest): read RSS and Atom feeds and make one digest a day

All examples, sorted by what you want to build: [catalyst-examples](https://github.com/srinathpasupathi/catalyst-examples).

## License

[MIT](LICENSE)
