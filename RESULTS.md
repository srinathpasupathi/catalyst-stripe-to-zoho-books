# Test results

Measured on 25 December 2026 in the Development environment of one Catalyst project, with made-up events.
These are observations from one short session, not guarantees.

**No real Stripe account, Zoho Books organization or Catalyst connection was used.** Events were signed with throwaway secrets. A second function in the same project stood in for Books. It was written from the public API reference, so these results say nothing about how the real Books answers.

| | |
|---|---|
| Data centre | India |
| Functions | `node24` stack |
| Packages | `@zcatalyst/auth` 1.0.1, `@zcatalyst/datastore` 1.0.0 |
| Changes for the test | The worker sent its Books calls to the stand-in, with a throwaway key in place of the headers from the connection |

## Webhook

| Request | Answer |
|---|---|
| Signed event | `200 {"status":"stored"}` |
| Signed event with line breaks, accents, Japanese text and an emoji in the body | `200 {"status":"stored"}` |
| Signed with the second secret in `STRIPE_WEBHOOK_SECRETS` | `200 {"status":"stored"}` |
| No signature, amount changed after signing, same JSON with other spaces, wrong secret, only a `v0` signature, timestamp 301 seconds old, timestamp 10 minutes ahead | `400 {"error":"invalid_signature"}` for each |
| Signed event of the other mode | `400 {"error":"wrong_mode"}` |
| Signed, but not JSON | `400 {"error":"bad_json"}` |
| Signed event of another type | `200 {"status":"ignored","reason":"event_type"}` |
| `GET` | `405` |
| The same event again, or a second event for the same payment | `200 {"status":"duplicate"}` |
| The same event 20 times at once, 4 rounds | One `stored` and one row in each round. 13 to 15 answers were `duplicate`, and 4 to 6 were a 429 from the platform |

The 429 came before the function ran:

```
429 {"status":"failure","data":{"message":"Concurrency limit reached for the feature FUNCTIONS","error_code":"TOO_MANY_REQUESTS"}}
```

Other tests were running in the same project.

## Worker

Waiting times between attempts were skipped by setting `next_attempt_at` to 0.

| Case | Result |
|---|---|
| 1999 cents | A payment of 19.99 |
| 1999 yen, in a worker set to JPY | A payment of 1999, and a refund of 500 |
| Refund stored before its payment | `waiting_for_payment`, then `done` after the payment was recorded |
| Refunds of 5.00, 7.00 and 10.00 for a payment of 19.99 | Two were recorded. The third did not fit any more and went to `review` as `needs_credit_note` |
| Books saves the payment or refund and answers 500 | Found on the next attempt, `done`. One write |
| Books saves it and answers after the 30 second limit | The same |
| Books answers 500 and has saved nothing | `review`, `write_outcome_unknown`. One write |
| The same entry, after a person set it to `pending` | Written, `done` |
| No customer in the metadata, a customer with another currency, a payment in another currency | `review` with `no_books_customer`, `customer_currency`, `other_currency` |
| Refund fails after it was recorded | `review`, `refund_failed_after_success` |
| Failure of a refund arrives before its success | Nothing written |
| 20 overlapping runs for one entry, 6 rounds | One write in each round, the other 19 skipped it |
| A schedule of 5 minutes in Job Scheduling | It started the worker, which recorded the waiting payment. Only the first run was watched |

The row about 20 runs used the repo's own database and worker code with a stub in place of the Books calls.

## Audit

| Books stand-in | Job |
|---|---|
| Everything there once | Success |
| One payment there twice, one removed | Failure |

## Not tested live

- Stripe itself, Zoho Books itself, and the Catalyst connection.
- A worker that is stopped halfway, and lost database replies. Local tests cover both.
- More than about 25 waiting entries, the Production environment, and other data centres.
