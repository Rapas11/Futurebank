# Deploy Futurebank on Cloudflare Workers + D1 (free, no credit card)

Futurebank runs as one Cloudflare Worker with static assets in `public/` and a
SQLite-compatible Cloudflare D1 database. This gives you a permanent HTTPS link at

```
https://futurebank.<your-subdomain>.workers.dev
```

and automatic redeploys whenever you push to `main` on GitHub.

No credit card is required for Cloudflare Workers Free or D1 Free. Do not add a
domain or upgrade to a paid plan for this setup.

## What you need

- A free Cloudflare account: <https://dash.cloudflare.com/sign-up>
- The GitHub repository `Rapas11/Futurebank` with this project on branch `main`
- A browser (the whole deployment can be done from the Cloudflare dashboard)
- Optional for CLI steps: Node.js 20+ and a terminal

## Free plan limits (no card)

- **Workers Free:** 100,000 requests per day and 10 ms CPU time per invocation.
- **D1 Free:** 5 GB storage, 10 databases, 5 million rows read per day and
  100,000 rows written per day.

If a page ever hits the daily request limit, Cloudflare returns an error until the
next day. This is a free-tier ceiling, not a billing charge.

## Step 1 — Create the Cloudflare account

1. Open <https://dash.cloudflare.com/sign-up>.
2. Sign up with your email and verify it.
3. Skip adding a website/domain. You do not need a domain for a `workers.dev`
   address.
4. Do not add a payment method.

## Step 2 — Create the D1 database

1. In the Cloudflare dashboard, open **Storage & databases → D1 SQL database**
   (older menus show **Workers & Pages → D1**).
2. Select **Create database**.
3. Name it exactly `futurebank`.
4. Pick the location hint closest to you and select **Create**.
5. Open the new database and copy its **Database ID** (a UUID such as
   `xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx`).

Keep this page open; you will need the ID in the next step.

## Step 3 — Put the Database ID in `wrangler.jsonc`

Open `wrangler.jsonc` in the repository (on GitHub: select the file, then the
pencil/Edit icon) and replace the placeholder:

```jsonc
"d1_databases": [
  {
    "binding": "DB",
    "database_name": "futurebank",
    "database_id": "PASTE_YOUR_D1_DATABASE_ID_HERE",
    "migrations_dir": "migrations"
  }
]
```

Leave `"name": "futurebank"`, `"main": "worker/index.js"` and the `assets`
block unchanged. Commit the change to `main`.

## Step 4 — Create the database tables

Choose one of these two methods.

### Option A — D1 dashboard console (browser only)

1. Open your `futurebank` database in the Cloudflare dashboard.
2. Open the **Console** tab.
3. Open `migrations/0001_init.sql` from the repository, copy the entire file, paste
   it into the console and select **Execute**. Then do the same, in order, for
   `migrations/0002_security_support.sql`,
   `migrations/0003_investments.sql`,
   `migrations/0004_cleanup_faq_wording.sql`,
   `migrations/0005_manual_investment_funding.sql` and
   `migrations/0006_support_chat_upgrades.sql`.
4. Run this check in the same console:

```sql
SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name;
```

You should see tables including `users`, `accounts`, `transactions`,
`support_messages`, `support_replies`, `support_faqs`, `support_macros`,
`admin_recovery_codes`, `presence`, `typing`, `money_requests`, `deposits`,
`wire_requests`, `loans`, `card_requests`, `investment_plans`,
`investment_wallets`, `investment_transfers`, `investment_funding_details`,
`investment_funding_sessions` and `investments`.

`0001_init.sql` uses `CREATE TABLE IF NOT EXISTS` and `CREATE INDEX IF NOT EXISTS`,
so re-running it is safe. Apply `0002_security_support.sql` once per database
(its `ALTER TABLE` adds the support topic column). `0003_investments.sql` creates
the investment tables and seeds the Starter and Plus plans; it is safe to re-run on
a fresh database. `0004_cleanup_faq_wording.sql` updates the legacy seeded FAQ
wording in databases that already have the original FAQ row.
`0005_manual_investment_funding.sql` adds the singleton funding bank details table,
creates short-lived funding sessions and rebuilds `investment_transfers` with
manual-transfer fields; it should be applied once per database before manual
funding is used. `0006_support_chat_upgrades.sql` adds the chat attachment,
assistant/hand-off columns and saved reply macros; its `ALTER TABLE` statements
must be applied once per database (or use `wrangler d1 migrations apply` to track
them automatically).

### Option B — Wrangler CLI (optional)

From the project folder, after `wrangler.jsonc` has the real Database ID:

```sh
npx wrangler login
npx wrangler d1 migrations apply futurebank --remote
```

The command uses `migrations_dir` from `wrangler.jsonc`, applies
`migrations/0001_init.sql`, `migrations/0002_security_support.sql`,
`migrations/0003_investments.sql`, `migrations/0004_cleanup_faq_wording.sql`,
`migrations/0005_manual_investment_funding.sql` and
`migrations/0006_support_chat_upgrades.sql` in order, records them in the
`d1_migrations` table and saves a D1 backup. Confirm the prompt if one appears.

## Step 5 — Connect GitHub for automatic deploys

Cloudflare Workers Builds deploys the project on every push to `main`.

1. In the Cloudflare dashboard, open **Workers & Pages**.
2. Select **Create application**.
3. Under Git repositories, select **GitHub**.
4. If prompted, install and authorize the **Cloudflare Workers & Pages** GitHub
   App for the `Rapas11/Futurebank` repository (choose **Only select repositories**
   and pick `Rapas11/Futurebank`).
5. Select the `Rapas11/Futurebank` repository.
6. Configure the project:
   - **Project name:** `futurebank` (this must match `"name": "futurebank"` in
     `wrangler.jsonc`; the build fails if they differ)
   - **Production branch:** `main`
   - **Build command:** leave empty
   - **Deploy command:** keep the default `npx wrangler deploy`
     (Workers Builds installs the `wrangler` devDependency from `package.json`
     automatically)
   - **Root directory:** leave empty
7. Select **Save and Deploy**.

The first build installs dependencies, uploads the Worker and `public/` assets,
binds D1 as `DB` and `public/` as `ASSETS`, and publishes the Worker.

## Step 6 — Verify the live HTTPS site

1. Open the build log from the Worker's **Deployments** tab. A successful deploy
   prints the URL, usually:

   ```
   https://futurebank.<your-subdomain>.workers.dev
   ```

   If Cloudflare asks you to choose a `workers.dev` subdomain, accept the default
   or pick one you like.

2. Check the health endpoint:

   ```
   https://futurebank.<your-subdomain>.workers.dev/api/health
   ```

   It should return `{"ok":true}`. Every response is served over HTTPS and includes
   HSTS, CSP and other security headers. Open `/` in a signed-out browser session to
   verify the public Futurebank homepage and `/home.css`; once signed in, `/` shows
   the customer app for customers and redirects administrators to `/admin`.

3. Open the one-time administrator setup page:

   ```
   https://futurebank.<your-subdomain>.workers.dev/admin/setup
   ```

   Create the only administrator account with your own email and password. After
   this page closes, sign in at `/admin/login`.

4. Open `/signup` in another browser session and create a customer profile, or
   create one from the back office. New customers automatically get a $0
   Everyday Checking account; the back office can open extra accounts and fund
   them, and customers cannot open their own accounts. Sign in as the customer.

5. Open **More → Service Centre** in the customer app to browse FAQs or start a
   live chat. Try an attachment, a keyword question for an assistant reply and
   **Talk to a person** for human hand-off. Keep `/admin` open in another window
   under **Support** to see the modern live inbox, online status, typing indicator,
   topic badges, unread counts, read receipts, attachment replies and saved reply
   macros. **FAQs** and **Security** (recovery codes) are in the admin sidebar.
6. Open **Investments** in the customer app to see the separate investment wallet
   and Starter/Plus plans. **Add funds** shows the bank transfer details from the
   admin **Funding details** page plus a 10-minute reference countdown. In the admin
   sidebar, **Investment plans** manages plan creation, editing, enable/disable and
   deletion, while **Investment wallet** and **Investments** process manual
   bank-transfer deposits (crediting only the investment wallet), withdrawal
   requests, investment requests and maturity payouts. **Accounts** groups
   accounts by customer/email and offers the **Auto-fill** tool with 1/3/5/10-year
   date ranges.

## Updating the site

Push any change to `main` on GitHub. Workers Builds rebuilds and redeploys
automatically. To trigger a manual redeploy without changing code, open the Worker
in the Cloudflare dashboard, go to **Deployments**, and retry the latest build.

If you add a new SQL file to `migrations/`, apply it before or after deploying:

- Dashboard: open D1 → **Console** and run the new SQL file.
- CLI: `npx wrangler d1 migrations apply futurebank --remote`.

Frontend files served in production are in `public/`. The copies at the repository
root are only for the legacy Python local server; keep them in sync when editing
`public/app.js`, `public/i18n.js` or `public/index.html`.

## Optional: CLI-only deploy

If you prefer deploying from a terminal instead of GitHub auto-deploy:

```sh
npx wrangler login
npx wrangler d1 create futurebank
# copy the database_id printed into wrangler.jsonc
npx wrangler d1 migrations apply futurebank --remote
npx wrangler deploy
```

The result is the same `https://futurebank.<subdomain>.workers.dev` URL. Connecting
GitHub afterwards enables automatic deploys.

## Troubleshooting

- **Build fails: Worker name requirement** — The Cloudflare project name must be
  exactly `futurebank`, matching `"name": "futurebank"` in `wrangler.jsonc`.
- **`/api/health` fails or the site returns 500** — Usually the D1 schema has not
  been applied, or `database_id` still contains the placeholder. Check Step 3 and
  Step 4. In the Worker dashboard, **Logs** (or `npx wrangler tail`) shows D1
  errors such as `no such table`.
- **GitHub repository is missing from the list** — Install the **Cloudflare Workers
  & Pages** GitHub App on the GitHub account that owns `Rapas11/Futurebank`, then
  authorize Cloudflare. See GitHub → Settings → Applications → Installed GitHub Apps.
- **No `workers.dev` URL** — In the Worker, open **Settings → Domains & Routes**
  and enable the `workers.dev` route.
- **Login appears slow or returns a CPU error** — The Worker hashes passwords with
  WebCrypto PBKDF2. `wrangler.jsonc` sets `PBKDF2_ITERATIONS` to `3000` to stay
  inside the Workers Free 10 ms CPU limit. Existing password hashes remember their
  own iteration count if you change this value later.
- **Resetting the whole deployment** — Delete all rows/tables in the D1 database
  (or create a new D1 database and update `database_id`), then visit `/admin/setup`
  again. The database starts completely empty.

## What stays on Cloudflare

- Static pages and scripts are uploaded from `public/` with the Worker.
- Users, accounts, ledgers, investments and investment wallets, support chats,
  presence, typing and decisions live in D1 and survive Worker redeploys.
- Session cookies are `HttpOnly`, `SameSite=Strict` and `Secure` on HTTPS.
- There are no paid add-ons, external databases, email providers or card networks
  involved. The app is an online banking software project, not a licensed bank and
  holds no real money.
