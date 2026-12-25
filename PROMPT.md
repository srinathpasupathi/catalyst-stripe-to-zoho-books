# Setup prompt

Open this folder in Claude Code, Codex or Cursor on a machine with Node 24 and the Catalyst CLI, and paste this:

```text
Set up this Stripe to Zoho Books example in my own Catalyst by Zoho project. Read README.md and AGENTS.md first.

1. Ask me whether my customers pay Zoho Books invoices online. If they do, point me to the Stripe integration of Zoho Books and stop.
2. Check that Node is version 22 or later, that the Catalyst CLI is installed and that I am logged in. If not, tell me what to run.
3. Start with Stripe test mode and a Zoho Books test organization. Do not go live until I say so.
4. Show me my Catalyst projects and ask which one to use. Do not pick one yourself. Run catalyst init for it and keep the existing catalyst.json.
5. Guide me through the custom field and the account in Zoho Books. Check with me that the field does not accept duplicate values.
6. Guide me through the Zoho Books connection in the Catalyst console, with the scopes from README.md.
7. Create the two tables exactly as in README.md. If you cannot create tables, give me the steps for the console and wait. Check with me that entry_key and claim_key are unique columns.
8. Copy both catalyst-config.example.json files to catalyst-config.json in the same folders. Fill in what I tell you. I will enter the Stripe signing secret myself. Do not ask me to paste it into this chat, and do not commit these files.
9. Run npm run setup and npm test. Stop if a test fails.
10. Tell me what will be deployed and where, and ask me before you run: catalyst deploy --only functions:stripe_webhook,functions:books_worker
11. Guide me through the webhook endpoint in Stripe, the job pool and the two crons.
12. Help me make a test payment with books_customer_id in the metadata. Check that it appears once in Zoho Books. Then resend the same event from Stripe and check that there is still one payment.
13. Show me where entries with status "review" are, and explain which duplicates this example cannot prevent.
```
