# Wellmus WhatsApp webhook

Single serverless endpoint for the Meta WhatsApp Cloud API.

- `GET /api/webhook` — Meta verification: returns `hub.challenge` when `hub.mode=subscribe` and `hub.verify_token` matches `wellmus_whatsapp_2026`, otherwise 403.
- `GET /api/webhook?version=1` — returns the deployed version and command list (deployment check).
- `POST /api/webhook` — accepts WhatsApp webhook JSON, logs it, returns 200, and replies to customer text messages with VFEX Pulse close data from https://zwpulse.com (cached 10 min, never estimated).
- `/webhook` rewrites to `/api/webhook`.

Callback URL for Meta: `https://<deployment>/api/webhook`
Verify token: `wellmus_whatsapp_2026`

## Price lookup (v2.0.0)

Commands (case-insensitive): a ticker or company name (e.g. `AXIA`, `FCA`, `Padenga`), `GAINERS`, `LOSERS`, `PRICES`, `GOLD`, `HELP`. "What do you do" questions get the approved Wellmus AI wording. Unknown tickers get a "couldn't find it — try HELP" reply. Every price reply says the close date and "Close data, not live. Not financial advice." No buy/sell advice, no portfolio mention. At most one reply per message ID; never replies to the business's own number or the test number.

## Env vars (Vercel project wellmus-whatsapp-webhooks)

- `WHATSAPP_VERIFY_TOKEN` — Meta verify token (defaults to `wellmus_whatsapp_2026`).
- `WHATSAPP_TOKEN` — permanent WhatsApp access token, used to send replies via the Graph API. **Not stored in this repo and not recorded in local files (5 Dec 2026) — set it in Vercel before replies can be sent.** Without it the webhook logs the reply it would have sent and sends nothing.
