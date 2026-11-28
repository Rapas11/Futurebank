# Futurebank

A full-stack online banking application: a customer app that adapts from phone to desktop,
a separate admin back office, real sign-in sessions, and a SQLite ledger behind both. It
borrows the familiar structure of a US banking app — navy balance header, account cards,
quick actions, recent activity, planning and offers — under an original brand.

The application is real software: real authentication, real database rows, real transfers
between accounts, and a consistent ledger. It is not a licensed bank and is not connected
to card networks, ACH or any payment rail, so it holds no actual money. Do not use it for
real financial data.

## What is real

- Server-side sign-in with hashed passwords and HttpOnly session cookies.
- Customer and admin roles, with separate areas and server-side page protection.
- Self-registration with your own password. The back office opens accounts; customers never
  create one themselves.
- One responsive customer shell: bottom tabs on phones, a sidebar and a multi-column
  dashboard from tablet width up.
- One-time administrator setup; the back office starts with no accounts at all.
- SQLite persistence for users, accounts, transactions, sessions and an audit log.
- Transfers between a customer's own accounts, real customer-to-customer sends by email, and
  bill payments that update both ledgers.
- Payee management, scheduled and automatic bill payments, mobile deposit review, support
  tickets, linked external accounts, card lock/unlock, notifications, budgets, savings goals,
  statements as CSV, sign-in history and session revocation, offers and points redemption.
- Admin provisioning: create customer logins, open accounts, edit records, freeze or close
  accounts, suspend customers, reset passwords, review deposits, approve or decline card
  requests and wire transfers, answer support tickets, and
  post, edit or delete transactions with the balance kept in step.
- Customer profile photos, uploaded from the browser and stored in SQLite; the full ten-digit
  account number is shown with a copy button on accounts, statements and the profile.
- Credit-card records the back office opens for a customer: cardholder, brand, expiry and
  last four digits only. They are records, not issued cards, and no full card number or CVV
  is stored. A customer asks for a card from **Your card**, and it exists only after the
  back office approves the request and sets a credit limit.
- Wire transfers: the customer submits a recipient, bank, routing number, account number and
  amount; the request waits as **pending** and no money moves. The back office approves it —
  which debits the account and posts a transaction — or declines it. The customer can
  withdraw a pending wire.
- A sender or recipient name on each posted transaction. The back office sets it when adding
  money or charging an account, and the customer app labels it **From** for credits and
  **To** for debits.
- Three customer languages — English, Spanish and French — for the app, sign-in, sign-up and
  administrator setup, with the choice kept in the browser and on the customer's profile.
- A customer support centre with common questions, a ticket form, and a real conversation on
  each ticket; the back office answers in the same thread.

## Areas

| Area | URL | Who |
| --- | --- | --- |
| Customer app | `/` | Signed-in customer |
| Sign in | `/login` | Customers |
| Create a profile | `/signup` | Public registration |
| Admin back office | `/admin` | Signed-in administrator |
| Admin sign in | `/admin/login` | Administrators |
| Admin setup | `/admin/setup` | First run only |

The customer app only shows the signed-in customer's accounts and activity. The admin
back office is a separate layout, not a screen inside the customer app. Unauthenticated
requests for `/` and `/admin` redirect to the matching sign-in page.

`/signup` creates a customer profile with an email and password chosen by the customer.
Accounts are opened by the back office, not by the customer: a new profile starts with no
accounts, and the app points the customer to support while they wait. Once an account
exists it starts with whatever opening balance the back office recorded and is funded from
there by transfers, mobile deposits or back-office adjustments.

Staff can also onboard a customer from the back office. That path issues a one-time
temporary password in the format `FB-XXXX-XXXX`, shown once; the customer must replace it
before moving money.

## Languages

The customer app, `/login`, `/signup` and `/admin/setup` are available in English,
Spanish and French. Each page has a language switcher; the choice is stored in the browser
and, once signed in, saved on the customer profile so it follows them to another device.
Amounts and dates use the locale of the chosen language. The back office itself stays in
English so staff see one interface.

Translation lives in `i18n.js`. Static phrases are a dictionary, text added later by the app
is translated as it appears, and messages built from data (balances, counts, confirmations,
alerts) are formatted through `window.FBi18n`. The language chosen on the sign-up page is
saved with the new customer profile. The API rejects any language other than `en`, `es` or
`fr`.

## Customer support

The customer opens **Profile & settings → Support** to see common questions, start a
request with a subject and message, and follow up on an existing ticket. A reply from the
customer reopens a closed conversation. Tickets and their messages are stored in
`support_messages` and `support_replies`.

The back office **Support** inbox shows each ticket with its message count. Opening one
shows the full thread and a reply box; sending a reply marks the ticket `answered` and
notifies the customer in the app.

## First run

The database starts empty. There are no seeded customers, balances or accounts.

1. Start the server and open `/admin`. You are redirected to `/admin/setup` while no
   administrator exists.
2. Create the administrator with your own name, email and password. This happens once; the
   setup page then redirects to the normal back-office sign-in.
3. Open `/signup` in a second browser to create a customer, or use the back office to add
   one.
4. Sign in as the customer. The back office opens a checking or savings account for them
   from **Accounts**; the customer's app updates as soon as it refetches.
5. Move money into the account with a mobile deposit (approved in the back office) or a
   back-office balance adjustment.

## Run it

No third-party packages are required. Python 3 and SQLite are enough.

```sh
python3 server.py
```

Then open <http://127.0.0.1:8000>. The database is created on first run at
`futurebank.db`, with no rows.

Options:

```sh
python3 server.py --host 0.0.0.0 --port 8000 --db futurebank.db
```

Environment variables `HOST`, `PORT`, `FUTUREBANK_DB` work too. To start over, stop the
server, delete `futurebank.db`, and run it again; you will be asked to create the
administrator once more. Set `FUTUREBANK_SECURE=1` when serving over HTTPS so cookies are
marked `Secure` and HSTS is sent.

## Test it

The integration tests start a temporary server against a temporary database:

```sh
python3 -m unittest -v test_server.py
```

They cover login and role guards, page protection, cookie flags, sign-in throttling,
password changes and session revocation, cross-origin blocking, customer data isolation,
transfers and payments, customer-to-customer sends, scheduled payments, deposits and their
review, wire submissions and back-office decisions, card requests and their approval or
decline, support threads and language preferences, external accounts, card locking, budgets and rewards, statements,
profile-photo upload and removal, ten-digit account numbers and backfill, card records and
their validation, sender/recipient names on transactions and deposits,
the temporary-password gate, admin customer/account creation, customer detail, duplicate
emails, freezing and closing accounts, suspension, transaction rebalancing across accounts,
administrator setup, self-registration, the closed customer account route, audit logging
and unknown routes.

The customer and admin flows are also exercised in a real DOM with jsdom harnesses kept
outside the project (they are development tools, not project dependencies).

## API outline

All endpoints return JSON and use the session cookie. Mutating requests check the
`Origin` header against `Host`.

Auth:

- `POST /api/auth/setup-admin` — `{ name, email, phone, password }`, first run only
- `POST /api/auth/register` — `{ name, email, phone, password, language }`
- `POST /api/auth/login` — `{ email, password }`
- `POST /api/auth/logout`
- `GET /api/auth/me`
- `POST /api/auth/change-password` — `{ currentPassword, newPassword }`

Customer:

- `GET /api/customer/overview` — profile, accounts, transactions, totals, payees, scheduled
  payments, wires, the latest card request, notifications, support, deposits, linked
  accounts, budgets, offers, sessions, sign-in history and monthly spending
- `PATCH /api/customer/profile` — `{ name, phone, addressLine, city, state, zip }`
- `GET|PATCH|DELETE /api/customer/avatar` — `PATCH` takes `{ dataUrl }` with a JPEG, PNG or
  WebP data URL up to 2 MB; `GET` returns the image bytes
- `POST /api/customer/preferences` — `{ hideBalances, activityAlerts, savingsGoalCents, language }`
- `POST /api/customer/transfers` — `{ fromId, toId, amountCents }`
- `POST /api/customer/send` — `{ accountId, amountCents, email, note }`
- `POST /api/customer/payments` — `{ accountId, amountCents, kind, counterparty, note }`
- `GET|POST /api/customer/payees`, `PATCH|DELETE /api/customer/payees/:id`
- `POST /api/customer/scheduled`, `DELETE /api/customer/scheduled/:id`
- `POST /api/customer/notifications/read` — `{}` or `{ id }`
- `POST /api/customer/support` — `{ subject, body }` opens a ticket
- `POST /api/customer/support/:id/messages` — `{ body }` adds a customer message to a thread
- `POST /api/customer/deposits` — `{ accountId, amountCents, checkNumber }`
- `POST /api/customer/external-accounts`, `DELETE /api/customer/external-accounts/:id`
- `POST /api/customer/external-transfer` — `{ accountId, externalId, amountCents }`
- `POST /api/customer/budgets`, `DELETE /api/customer/budgets/:category`
- `POST /api/customer/offers/:key/activate`
- `POST /api/customer/accounts/:id/lock` — `{ locked }`
- `POST /api/customer/wires` — `{ accountId, recipientName, bankName, routingNumber,
  accountNumber, amountCents, memo }`; the wire stays `pending` and no money moves
- `POST /api/customer/wires/:id/cancel` — withdraws a pending wire
- `POST /api/customer/card-requests` — `{ cardBrand, cardholderName }`; the card is opened
  only when the back office approves
- `POST /api/customer/card-requests/:id/cancel` — withdraws a pending request
- `GET /api/customer/statements.csv?accountId=:id` — CSV download
- `POST /api/customer/sessions/revoke` — `{ id }`
- `POST /api/customer/rewards/redeem` — `{ points, accountId }`

Admin:

- `GET /api/admin/overview`
- `GET|POST /api/admin/customers`
- `GET|PATCH /api/admin/customers/:id` — detail includes accounts, transactions and activity
- `GET /api/admin/customers/:id/avatar` — the customer's profile photo bytes
- `POST /api/admin/customers/:id/reset-password`
- `GET|POST /api/admin/accounts` — accounts carry `accountNumber`; card accounts also carry
  `cardholderName`, `cardBrand` and `cardExpiry`
- `PATCH /api/admin/accounts/:id`
- `POST /api/admin/accounts/:id/status` — `{ status: active|frozen|closed }`
- `POST /api/admin/accounts/:id/adjust` — `{ amountCents, reason }`
- `GET|POST /api/admin/transactions` — `counterparty` is the sender for credits and the
  recipient for debits
- `PATCH|DELETE /api/admin/transactions/:id`
- `GET /api/admin/deposits`, `POST /api/admin/deposits/:id/review` — `{ status, senderName }`;
  an approved deposit posts a transaction with that sender name
- `GET /api/admin/support`, `POST /api/admin/support/:id/reply` — `{ reply, status }`; tickets
  include their `messages`
- `GET /api/admin/wires`, `POST /api/admin/wires/:id` — `{ action: approve|decline }`;
  approving debits the account and posts a `completed` transaction
- `GET /api/admin/card-requests`, `POST /api/admin/card-requests/:id` — `{ action, creditLimitCents }`;
  approving opens the card account with that limit
- `GET /api/admin/audit`

Amounts are integer cents throughout. Account statuses are `active`, `frozen` and
`closed`; customer statuses are `active` and `suspended`. Frozen and closed accounts
cannot move money, and suspended customers are signed out and cannot sign in.

Every admin change writes to the audit log. Balance adjustments and transaction edits
create or reverse ledger entries so the account balance stays consistent.

## Structure

```text
server.py      HTTP server, routing, auth, API handlers
store.py       SQLite schema and database helpers
security.py    PBKDF2 hashing, session tokens, temporary passwords
test_server.py API integration tests

index.html     Customer app shell
app.js         Customer app: API data, transfers, payments, passwords, support centre
i18n.js        English, Spanish and French interface and locale formatting
styles.css     Customer design system

login.html     Shared customer/admin sign-in page
signup.html    Customer registration
admin-setup.html  One-time administrator setup
setup.js       Administrator setup behaviour
signup.js      Registration behaviour
auth.css       Sign-in and sign-up styles
auth.js        Sign-in behaviour

admin.html     Back-office shell
admin.js       Back-office data, tables, forms and actions
admin.css      Back-office design system
```

## Limits

- No banking licence, no real money, no card issuing and no connection to ACH or card
  networks. Balances are bookkeeping rows in SQLite.
- No KYC/AML checks, email, SMS, MFA, statement PDFs or password recovery by email.
  Statements download as CSV and alerts stay in the app.
- Profile photos are resized in the browser to a 512 px JPEG before upload and stored as
  image bytes in SQLite; there is no image CDN or malware scanning.
- Credit cards are records only. The app stores cardholder, brand, expiry and last four
  digits; it never stores a full card number or CVV and cannot issue or charge a real card.
- Mobile deposits record a request and are approved manually; no camera image is stored.
- External accounts are records used for outbound book transfers; there is no real bank
  connection.
- Three interface languages only, and the back office is English-only.
- Single-process SQLite, automatic column additions instead of a migration tool, no rate
  limiting beyond a basic sign-in throttle, and no production hardening.
- Serve locally over HTTP for development. For a hosted instance, put it behind a TLS
  reverse proxy and set `FUTUREBANK_SECURE=1`.
