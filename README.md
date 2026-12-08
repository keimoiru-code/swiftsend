# SwiftReach

## Run
Node 18+, `npm install`, copy `.env.example` to `.env`, set SESSION_SECRET and PUBLIC_URL, `npm start`.
User panel: `https://msgpro.online/`. Admin panel: `https://msgpro.online/admin.html`.
Existing data in `data/` is kept on upgrade. New files are created automatically.

## Production deployment (Vercel + Render)

Vercel serves the static panels; `vercel.json` proxies API, health, and webhook requests to the persistent Express service declared in `render.yaml`.

1. In Render, create a Blueprint from this repository's `main` branch and approve the paid web service and 1 GB persistent disk.
2. Enter `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, and `SUPABASE_SECRET_KEY` directly in Render when prompted. Never commit or paste the secret key into chat. Render generates `SESSION_SECRET` and sets `PUBLIC_URL`.
3. Push the updated `vercel.json` to `main` so Vercel deploys the API rewrites. The Render service name in `render.yaml` must remain in sync with the rewrite destination.
4. Verify `https://www.msgpro.online/healthz` returns `{"ok":true}` and `https://www.msgpro.online/api/auth/config` reports Supabase enabled.

The Render disk starts empty. The ignored local `data/` directory, including provider API settings and logs, is not transferred; add provider APIs again in the admin panel after deployment. Supabase accounts and saved user data remain in Supabase.

## Supabase authentication and user data (optional)

The app uses local JSON authentication and user storage if all three Supabase variables are blank. Configure all three together; partial configuration stops startup with an error. Supabase mode uses Supabase Auth for accounts and sessions, and Postgres for profiles, credits, contacts, campaigns, and automation rules. The service-role key is used only by the server; never add it to browser code.

This project is Express, not Next.js: use `.env` and the variable names below. Map `NEXT_PUBLIC_SUPABASE_URL` to `SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` to `SUPABASE_PUBLISHABLE_KEY`. The app also requires the server-only `SUPABASE_SECRET_KEY` for admin operations. Do not add Next.js `page.tsx`, `@supabase/ssr`, or middleware files; this app uses its existing server-side refresh-token flow.

1. Create a Supabase project and run `supabase/migrations/20261208000000_user_auth_and_data.sql` in the Supabase SQL Editor.
2. Create the first account in Supabase Authentication > Users. In the SQL Editor, promote that account to the administrator role:
   ```sql
   update public.profiles
   set role = 'admin', credits = 0
   where lower(email) = lower('your-admin@example.com');
   ```
3. Set `SUPABASE_URL` and `SUPABASE_PUBLISHABLE_KEY`, then set `SUPABASE_SECRET_KEY` from the Supabase dashboard directly in your local `.env`; do not share or commit the secret. Legacy `SUPABASE_ANON_KEY` and `SUPABASE_SERVICE_ROLE_KEY` names are also accepted.
4. Restart the server. It checks Supabase profile access at startup and logs whether Supabase or local mode is active. Admin-created accounts are confirmed by the server; public signup follows the project's email-confirmation setting. Configure SMTP in Supabase if production email confirmation is enabled.

With Supabase enabled, the server stores per-user profiles, app state, and automation rules in Postgres. Provider credentials and operational message/job/webhook logs remain in the existing server-side encrypted JSON store. Existing local accounts and state files are retained but are not automatically imported into Supabase; back them up before switching modes, then create Supabase accounts and reassign APIs from the admin panel.

## 1. Add providers (admin panel, SMS APIs / WhatsApp APIs pages)
Add as many as you need: Meta WhatsApp Cloud, Twilio (SMS + WhatsApp), Vonage, Infobip, Textbelt, or Custom HTTP.
Use Check connection (calls the provider's account endpoint) and Send test. Then assign APIs to users on the Users page.
Credentials are encrypted with SESSION_SECRET. Never change it after saving APIs.

## 2. Webhooks (each API page shows its own URL; must be public HTTPS)
| Provider | URL | Provider-side setup |
|---|---|---|
| Meta WhatsApp | `https://msgpro.online/webhooks/meta/<apiId>` | App Dashboard > WhatsApp > Configuration: paste URL and your verify token, subscribe to `messages`. Enter the Meta App Secret on the API (required, used for X-Hub-Signature-256). |
| Twilio SMS / WhatsApp | `https://msgpro.online/webhooks/twilio/<apiId>` | Number > "A message comes in" (HTTP POST). Status callbacks are set automatically on every send. Signature uses the API's auth token. `PUBLIC_URL` must exactly match your public address. |
| Vonage | `https://msgpro.online/webhooks/vonage/<apiId>?token=SECRET` | Dashboard > SMS settings: set inbound and delivery-receipt URLs. `SECRET` = the webhook token on the API. |
| Custom | `https://msgpro.online/webhooks/custom/<apiId>` | Send header `X-Webhook-Secret` (or `?token=`). Map sender, text, id and status JSON paths on the API. |
Infobip and Textbelt are send-only in this version.

## 3. Behaviour
- Inbox: replies from all channels appear per user; reply from the dashboard; take over or return to bot.
- Automation (per user): welcome message, keyword replies, handover keywords, STOP/UNSUBSCRIBE detection (adds to suppression list and marks the contact unsubscribed). Each automatic reply costs 1 credit.
- Queue: campaigns persist, can be scheduled, paused, resumed and cancelled (unsent credits refunded), resume after restart, run at the platform rate limit, and retry temporary failures 3 times.
- Webhooks: invalid signatures are rejected, duplicates are ignored, failed events retry automatically (5 attempts) or by hand in Admin > Webhooks & logs. The admin audit log records every admin change.

## Deploy
Use a Node 18+ host with HTTPS and a persistent disk mounted at the app's `data/` directory. This app still stores encrypted provider credentials, message history, jobs, opt-outs, and webhook logs on disk even when Supabase is enabled.

- Install with `npm ci` and start with `npm start`. The host must provide its assigned `PORT`.
- Set `NODE_ENV=production`, `PUBLIC_URL` to the exact public HTTPS origin, and a unique `SESSION_SECRET` of at least 32 characters. Keep this secret stable across restarts because it protects saved API credentials.
- Configure all three Supabase variables from [.env.example](./.env.example), and apply the [database migration](./supabase/migrations/20261208000000_user_auth_and_data.sql) before starting in Supabase mode.
- Never upload `.env` or local `data/` to GitHub. `.gitignore` excludes both. Use the `/healthz` endpoint for the host's health check.
