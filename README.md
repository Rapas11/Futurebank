# Futurebank

A full-stack online banking application: a responsive customer app, a separate
admin back office, real sign-in sessions and a SQLite ledger behind both. It runs
on a Cloudflare Worker with static assets in `public/` and Cloudflare D1, and is
free to host without a credit card at a permanent HTTPS `workers.dev` URL.

See [`DEPLOY_CLOUDFLARE.md`](DEPLOY_CLOUDFLARE.md) for the complete zero-cost
Cloudflare Workers + D1 + GitHub auto-deploy walkthrough.

The application is real software: real authentication, real database rows, real
ledger updates and approval queues. It is not a licensed bank and is not connected
to card networks, ACH or any payment rail, so it holds no actual money. Do not use
it for real financial data.

## What is real

- **Cloudflare Worker backend** (`worker/`) with server-side sign-in, hashed
  passwords (WebCrypto PBKDF2), HttpOnly `SameSite=Strict` session cookies, and
  server-side page protection for customer and admin areas.
- **Cloudflare D1 (SQLite-compatible) persistence** for users, accounts,
  transactions, sessions, support chats, presence, typing, requests and the audit
  log. Schema lives in `migrations/0001_init.sql`.
- **One administrator, created once** at `/admin/setup`. Customers self-register at
  `/signup` with their own password and can never create accounts or access admin
  routes. Staff can also onboard customers with a one-time temporary password
  (`FB-XXXX-XXXX`) that must be changed before moving money.
- **Every customer money movement waits for processing.** Transfers between own
  accounts, bill payments, sends to another customer, due scheduled payments,
  external-account transfers, wire transfers, mobile check deposits, rewards
  redemptions, loan requests and card requests are all submitted as pending and
  only take effect when processed from the back office. Customer copy uses
  pending/processing/cleared language only.
- **Live customer support chat** on every ticket: shared thread history, live
  messages, online status, typing indicator and read receipts/delivery markers,
  backed by D1 (`presence`, `typing`, read timestamps) and polled by the customer
  app and the admin inbox.
- **Six customer languages** — English, Español, Français, Deutsch, Tiếng Việt and
  ไทย — across the customer app, sign-in, sign-up and one-time admin setup. The
  chosen language is stored in the browser and on the customer profile. The admin
  back office stays in English. User-authored content (names, notes, ticket text,
  transaction descriptions, etc.) is shown verbatim and never translated.
- **Customer app:** responsive phone-to-desktop shell; multiple accounts with
  ten-digit account numbers and copy action; hide/show balances; recent activity
  and transaction detail; spending by category; budgets and savings goal; payees;
  scheduled/automatic payments; transfers and bill pay; send money to another
  customer with saved recent recipients; mobile check deposit; wire transfers with
  saved beneficiaries and cancel while pending; linked external accounts; loans
  with requests, cancellation and repayment; credit-card requests and card
  lock/unlock; cash-back offers and points redemption; CSV statements;
  notifications; profile photo upload/removal (resized in browser);
  profile/address edits; transaction PIN; session revocation and sign-in history.
- **Admin back office:** overview counters; customer creation/editing, detail view,
  suspension, password reset and avatar view; account opening/editing, freeze,
  close and balance adjustment; transaction add/edit/delete with ledger
  rebalancing; processing queues for money requests (transfers, payments, sends,
  scheduled, external transfers, loan repayments, rewards), wires, deposits, card
  requests and loans; live support inbox with replies; audit log.
- **Real ledger consistency:** multi-write operations use D1 batches with guarded
  decision tokens so a request can only be decided once, and edits/adjustments
  rebalance affected accounts.
- **Security basics:** origin-checked mutating requests, CSP and security headers,
  HSTS on HTTPS, login throttling, session expiry/revocation, customer data
  isolation and parameterized SQL throughout.

## Areas

| Area | URL | Who |
| --- | --- | --- |
| Customer app | `/` | Signed-in customer |
| Sign in | `/login` | Customers |
| Create a profile | `/signup` | Public registration |
| Admin back office | `/admin` | Signed-in administrator |
| Admin sign in | `/admin/login` | Administrators |
| Admin setup | `/admin/setup` | First run only |

Unauthenticated requests for `/` redirect to `/login`; `/admin` redirects to
`/admin/login`. Customers are redirected away from admin pages and vice versa.

## Deploy for free (Cloudflare Workers + D1)

1. Create a free Cloudflare account (no credit card).
2. Create a D1 database named `futurebank` and copy its Database ID into
   `wrangler.jsonc`.
3. Apply `migrations/0001_init.sql` in the D1 console or with
   `npx wrangler d1 migrations apply futurebank --remote`.
4. Connect the `Rapas11/Futurebank` GitHub repository in **Workers & Pages →
   Create application → GitHub** with project name `futurebank`, branch `main`,
   empty build command and default deploy command `npx wrangler deploy`.
5. Open `https://futurebank.<your-subdomain>.workers.dev/admin/setup` to create the
   administrator and `/signup` to create a customer.

For the dashboard-only path, CLI commands, verification and troubleshooting, see
[`DEPLOY_CLOUDFLARE.md`](DEPLOY_CLOUDFLARE.md).

The Workers Free plan includes 100,000 requests/day and 10 ms CPU per request. D1
Free includes 5 GB storage, 10 databases, 5M rows read/day and 100k rows
written/day. No credit card is required.

## Local development

### Worker test suite (current)

Requires Python 3 and Node.js with built-in `node:sqlite` (Node 22.5+). No
`npm install` is needed for this test suite; `test_worker.py` starts the local
Worker-compatible HTTP harness in `worker/test_server.mjs` against a temporary
SQLite database.

```sh
python3 -m unittest -v test_worker.py
```

or:

```sh
npm test
```

The 60 tests cover auth and role guards, page protection and security headers,
cookie flags, login throttling, password changes and session revocation,
cross-origin blocking, customer isolation, transfers, payments and sends waiting
for processing, cancel and decline paths, scheduled payments, deposits, wires,
loan requests/repayments, card requests, rewards, external accounts, support
threads with live presence/typing/read receipts, language preferences, profile
photos, ten-digit account numbers, balance adjustments and ledger rebalancing,
temporary-password gating, audit logging and unknown routes.

### Run the Worker locally with Wrangler

Requires Node.js 20+:

```sh
npm install
npm run db:migrate:local
npm run dev
```

Open <http://127.0.0.1:8787>. Local Wrangler state is stored under `.wrangler/`.
`wrangler.jsonc` sets `PBKDF2_ITERATIONS` to `3000` for the Workers Free CPU
budget; the local test harness overrides it to `1000` for faster tests.

### Legacy Python local server

The repository also keeps the earlier Python reference server (`server.py`,
`store.py`, `security.py`) and root-level frontend copies for local reference:

```sh
python3 server.py
# then open http://127.0.0.1:8000
```

It is not used by the Cloudflare deployment. Its tests are
`python3 -m unittest -v test_server.py`.

## Structure

```text
wrangler.jsonc         Worker + D1 + static-assets configuration
package.json           Wrangler dependency and dev/test/migrate scripts
migrations/0001_init.sql  Full D1 schema (tables, constraints, indexes)

worker/index.js        Worker entry: page routes, auth gates, security headers, asset serving
worker/api.js          API route table
worker/shared.js       D1 helpers, validation, formatting, notifications, guarded decisions, support helpers
worker/auth-api.js     setup-admin, register, login, logout, me, change-password
worker/customer-api.js Customer overview, profile/avatar, preferences, PIN, transfers, payments, sends,
                       payees, scheduled payments, deposits, external accounts, budgets, offers, sessions, CSV
worker/customer-extra.js Wires, beneficiaries, card requests, loans and loan repayments
worker/admin-api.js    Back-office overview, customers, accounts, transactions and audit log
worker/admin-decisions.js Wire, card-request, loan and deposit decisions
worker/admin-money.js  Queue for every pending money request (transfer/payment/send/scheduled/external/loan/reward)
worker/support-api.js  Customer and admin support threads, presence, typing indicators and read receipts
worker/d1-shim.mjs     Test-only D1 API shim backed by node:sqlite
worker/test_server.mjs Test-only local HTTP harness for the Worker

public/                Production frontend assets uploaded with the Worker
  index.html, app.js, i18n.js, styles.css
  login.html, signup.html, admin-setup.html, auth.js, signup.js, setup.js, auth.css
  admin.html, admin.js, admin.css

test_worker.py         Worker integration/feature tests (60 tests)
server.py, store.py, security.py, test_server.py   Legacy Python reference server and tests
```

If you edit `public/index.html`, `public/app.js` or `public/i18n.js` and also want
the legacy Python server to serve the change, copy the edited file to the
repository root. The Cloudflare Worker serves only `public/`.

## First run

The database starts empty: no seeded customers, balances or accounts.

1. Deploy (or run locally) and open `/admin/setup`.
2. Create the administrator with your own name, email and password. This one-time
   page then redirects to `/admin/login`.
3. Open `/signup` in another browser to create a customer, or create one from the
   back office.
4. Sign in at `/admin`, open an account for the customer from **Accounts**, and
   fund it with a balance adjustment or by processing a pending deposit/transfer.
5. Sign in as the customer at `/login`. The app shows the accounts and activity
   once the back office opens/funds them.

## API outline

All API responses are JSON. Mutating requests (`POST`, `PATCH`, `DELETE`) check the
`Origin` header against `Host`. Amounts are integer cents throughout. Customer
account statuses are `active`, `frozen`, `closed`; customer statuses are `active`,
`suspended`. Customer-created money movements return success with a pending state
and create a row in `money_requests` (or the matching request table) until a
back-office decision is recorded.

Auth:

- `GET /api/health`
- `POST /api/auth/setup-admin` — `{ name, email, phone, password }`, first run only
- `POST /api/auth/register` — `{ name, email, phone, password, language }`
- `POST /api/auth/login` — `{ email, password }`
- `POST /api/auth/logout`
- `GET /api/auth/me`
- `POST /api/auth/change-password` — `{ currentPassword, newPassword }`

Customer:

- `GET /api/customer/overview` — profile, accounts, transactions, totals, payees,
  scheduled payments, wires, loans, card request, money requests, notifications,
  support, deposits, external accounts, budgets, offers, sessions, sign-in history
  and monthly spending
- `PATCH /api/customer/profile` — `{ name, phone, addressLine, city, state, zip }`
- `GET|PATCH|DELETE /api/customer/avatar` — `PATCH` takes `{ dataUrl }` JPEG/PNG/WebP
  data URL up to 2 MB
- `POST /api/customer/preferences` — `{ hideBalances, activityAlerts, savingsGoalCents, language }`
- `GET|POST /api/customer/pin` — PIN status / set transaction PIN
- `POST /api/customer/transfers` — `{ fromId, toId, amountCents, pin }`
- `POST /api/customer/payments` — `{ accountId, amountCents, kind, counterparty, note, pin }`
- `POST /api/customer/send` — `{ accountId, amountCents, email, note, pin }`
- `GET|POST /api/customer/payees`, `PATCH|DELETE /api/customer/payees/:id`
- `POST /api/customer/scheduled`, `DELETE /api/customer/scheduled/:id`
- `POST /api/customer/notifications/read` — `{}` or `{ id }`
- `GET|POST /api/customer/support`, `POST /api/customer/support/:id/messages`,
  `POST /api/customer/support/:id/read`, `POST /api/customer/support/:id/typing`
- `POST /api/customer/deposits` — `{ accountId, amountCents, checkNumber, pin }`
- `POST /api/customer/external-accounts`, `DELETE /api/customer/external-accounts/:id`,
  `POST /api/customer/external-transfer`
- `POST /api/customer/budgets`, `DELETE /api/customer/budgets/:category`
- `POST /api/customer/offers/:key/activate`
- `POST /api/customer/accounts/:id/lock` — `{ locked }`
- `POST /api/customer/wires`, `POST /api/customer/wires/:id/cancel`
- `GET|POST /api/customer/beneficiaries`, `DELETE /api/customer/beneficiaries/:id`
- `POST /api/customer/card-requests`, `POST /api/customer/card-requests/:id/cancel`
- `POST /api/customer/loans`, `POST /api/customer/loans/:id/cancel`,
  `POST /api/customer/loans/:id/repay`
- `POST /api/customer/rewards/redeem` — `{ points, accountId, pin }`
- `GET /api/customer/statements.csv?accountId=:id`
- `POST /api/customer/sessions/revoke` — `{ id }`

Admin:

- `GET /api/admin/overview`
- `GET|POST /api/admin/customers`, `GET|PATCH /api/admin/customers/:id`
- `GET /api/admin/customers/:id/avatar`
- `POST /api/admin/customers/:id/reset-password`
- `GET|POST /api/admin/accounts`, `PATCH /api/admin/accounts/:id`
- `POST /api/admin/accounts/:id/status` — `{ status: active|frozen|closed }`
- `POST /api/admin/accounts/:id/adjust` — `{ amountCents, reason }`
- `GET|POST /api/admin/transactions`, `PATCH|DELETE /api/admin/transactions/:id`
- `GET /api/admin/deposits`, `POST /api/admin/deposits/:id/review` — `{ status, senderName }`
- `GET /api/admin/money-requests`, `POST /api/admin/money-requests/:id` — `{ action: approve|decline }`
- `GET /api/admin/wires`, `POST /api/admin/wires/:id` — `{ action: approve|decline }`
- `GET /api/admin/card-requests`, `POST /api/admin/card-requests/:id` — `{ action, creditLimitCents }`
- `GET /api/admin/loans`, `POST /api/admin/loans/:id` — `{ action }`
- `GET /api/admin/support`, `POST /api/admin/support/:id/reply`,
  `POST /api/admin/support/:id/read`, `POST /api/admin/support/:id/typing`
- `GET /api/admin/audit`

Every back-office change writes to the audit log. Balance adjustments and
transaction edits create or reverse ledger entries so account balances stay
consistent.

## Limits and notes

- No banking licence, no real money, no card issuing and no connection to ACH,
  card networks or payment rails. Balances are bookkeeping rows in D1.
- No KYC/AML checks, email, SMS, MFA, statement PDFs or password recovery by email.
  Statements download as CSV and alerts stay in the app.
- Profile photos are resized in the browser to a 512 px JPEG before upload and
  stored as image bytes in D1 (2 MB request limit); there is no image CDN or
  malware scanning.
- Credit cards are records only. The app stores cardholder, brand, expiry and last
  four digits; it never stores a full card number or CVV and cannot issue or charge
  a real card. Card requests wait for back-office processing before a card record
  with a credit limit appears.
- Mobile deposits record a request and wait for processing; no check image is
  stored. External accounts are records only; there is no real bank connection.
- Wires, loans, deposits and money requests are bookkeeping records processed from
  the back office; no external transfer or loan funding occurs outside the app.
- Scheduled payments are checked when the customer's overview is fetched on or
  after the due date; a due payment becomes a pending money request for processing
  rather than moving money by itself.
- Six interface languages for customer areas and admin setup; the back office is
  English-only.
- Single D1 database, no ORM, explicit SQL migrations in `migrations/`, and a
  basic in-database sign-in throttle. Not audited for production banking use.
