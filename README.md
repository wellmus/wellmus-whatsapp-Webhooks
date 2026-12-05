# Wellmus WhatsApp webhook

Single serverless endpoint for the Meta WhatsApp Cloud API.

- `GET /api/webhook` — Meta verification: returns `hub.challenge` when `hub.mode=subscribe` and `hub.verify_token` matches `wellmus_whatsapp_2026`, otherwise 403.
- `POST /api/webhook` — accepts WhatsApp webhook JSON, logs it, returns 200. No auto-reply, no sending, no database.
- `/webhook` rewrites to `/api/webhook`.

Callback URL for Meta: `https://<deployment>/api/webhook`
Verify token: `wellmus_whatsapp_2026`
