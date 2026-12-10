# SwiftReach

## Run
Node 18+, `npm install`, copy `.env.example` to `.env`, set SESSION_SECRET and PUBLIC_URL, `npm start`.
User panel: `https://msgpro.online/`. Admin panel: `https://msgpro.online/admin.html`.
Existing data in `data/` is kept on upgrade. New files are created automatically.

## Deploy to Vercel Hobby with Supabase

The Express app is exported from `server.js` for Vercel's Node.js function runtime. No Render service or rewrite configuration is used.

1. In Vercel, import this GitHub repository, or update the existing Vercel project connected to it. Set **Framework Preset** to **Express** under Project Settings > Build and Deployment, keep the root directory at the repository root, and do not override the output directory. If the domain is already attached to the existing project, update that project rather than creating a second project for the same domain.
2. In the existing Supabase project, run all three SQL files in `supabase/migrations/` in filename order before deploying. This creates the user, encrypted API-registry, message/inbox, webhook, and durable queue storage, and the RPCs used for credit reservation and worker leases.
3. In Vercel project settings > Environment Variables, add `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SECRET_KEY`, `SESSION_SECRET` (unique random text, at least 32 characters), `PUBLIC_URL` (the exact HTTPS origin assigned to the project, such as `https://msgpro.online`), and `SWIFTREACH_WORKER_SECRET` (unique random text, at least 32 characters). Keep `SUPABASE_SECRET_KEY` and `SWIFTREACH_WORKER_SECRET` server-only; never commit either or put them in browser variables. Vercel sets `NODE_ENV=production`.
4. Deploy from Vercel, or push to the connected GitHub branch to trigger deployment. Check `/healthz` for `{"ok":true}` and `/api/auth/config` for `"supabase":true`. Then test regular user signup/sign-in and the existing administrator sign-in.
5. Configure the Supabase scheduled worker once, in the Supabase SQL Editor. Replace the first URL with the production origin and the second value with the exact `SWIFTREACH_WORKER_SECRET` set in Vercel. These values are stored in Supabase Vault, not in this repository:
   ```sql
   select vault.create_secret('https://msgpro.online/api/internal/process-queue', 'swiftreach_worker_url');
   select vault.create_secret('PASTE_THE_SAME_WORKER_SECRET_AS_VERCEL', 'swiftreach_worker_secret');
   select cron.schedule('swiftreach-worker', '* * * * *',
     'select public.invoke_swiftreach_worker();');
   ```
   Confirm it is installed with `select jobname, schedule, active from cron.job where jobname = 'swiftreach-worker';`. The worker runs once per minute and processes work in short batches; a newly queued or scheduled job may therefore take up to about a minute to start.

With the operational migration applied and the Supabase worker scheduled, Supabase Auth, profiles, user state/rules, the encrypted provider API registry, message history, inbox, opt-outs, webhooks, and durable scheduled jobs persist across Vercel invocations. Admins can add, edit, list, check connections for, and refresh approved WhatsApp templates for configured SMS and WhatsApp providers. Admins can assign multiple APIs to one user or add APIs to several users at once; users can choose among their assigned active APIs when composing messages. The worker endpoint requires the server-only secret and processes durable jobs and webhook retries.

## Supabase authentication and user data (optional)

The app uses local JSON authentication and user storage if all three Supabase variables are blank. Configure all three together; partial configuration stops startup with an error. Supabase mode uses Supabase Auth for accounts and sessions, and Postgres for profiles, credits, contacts, campaigns, and automation rules. The service-role key is used only by the server; never add it to browser code.

This project is Express, not Next.js: use `.env` and the variable names below. Map `NEXT_PUBLIC_SUPABASE_URL` to `SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` to `SUPABASE_PUBLISHABLE_KEY`. The app also requires the server-only `SUPABASE_SECRET_KEY` for admin operations. Do not add Next.js `page.tsx`, `@supabase/ssr`, or middleware files; this app uses its existing server-side refresh-token flow.

1. Create a Supabase project and run all three migrations in `supabase/migrations/` in the Supabase SQL Editor, in filename order.
2. Create the first account in Supabase Authentication > Users. In the SQL Editor, promote that account to the administrator role:
   ```sql
   update public.profiles
   set role = 'admin', credits = 0
   where lower(email) = lower('your-admin@example.com');
   ```
3. Set `SUPABASE_URL` and `SUPABASE_PUBLISHABLE_KEY`, then set `SUPABASE_SECRET_KEY` from the Supabase dashboard directly in your local `.env`; do not share or commit the secret. Legacy `SUPABASE_ANON_KEY` and `SUPABASE_SERVICE_ROLE_KEY` names are also accepted.
4. Restart the server. It checks Supabase profile access at startup and logs whether Supabase or local mode is active. Admin-created accounts are confirmed by the server; public signup follows the project's email-confirmation setting. Configure SMTP in Supabase if production email confirmation is enabled.

With Supabase enabled, the server stores per-user profiles, app state, automation rules, provider API registry, operational message/job/webhook data, and audit records in Postgres. Provider credentials in `platform_apis.cfg` are encrypted with `SESSION_SECRET` before storage; only the server-side service role can access the table. On a long-running host, the server also runs a queue worker; on Vercel, configure the Vault secrets and cron schedule described above. Existing local accounts and state files are retained but are not automatically imported into Supabase; back them up before switching modes, then create Supabase accounts and reassign APIs from the admin panel.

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

## Local production deployment

For a long-running non-Vercel host, use Node 18+ with HTTPS and a persistent disk mounted at the app's `data/` directory. Install with `npm ci` and start with `npm start`. Set `NODE_ENV=production`, `PUBLIC_URL` to the exact public HTTPS origin, and a unique `SESSION_SECRET` of at least 32 characters. Configure all three Supabase variables from [.env.example](./.env.example) and apply all three database migrations in filename order. Never upload `.env` or local `data/` to GitHub.
