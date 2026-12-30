# GetLiquidate — Assets into Cash

A Nigerian asset liquidation and marketplace MVP for individuals, traders and organisations. The project includes a responsive editorial marketplace frontend, Node/Express API and PostgreSQL persistence.

## Deploy to Render

1. Create or open the private GitHub repository `getliquidate-demo`. For an existing deployment, replace the repository contents with this v1.4.6 package; keep the existing Render PostgreSQL database and do not delete it.
2. Upload the **contents** of this folder to the repository root. `render.yaml`, `package.json`, `src/`, `sql/` and `public/` must be at the root.
3. In Render, choose **New → Blueprint**, connect the repository and apply the `render.yaml` blueprint.
4. Set both `ADMIN_EMAIL` and `ADMIN_PASSWORD` in Render. Use a valid email and a strong password of at least 12 characters. The server creates the administrator account automatically at startup; do not register this email through the public registration form.
5. Wait for deployment. Check `/api/health`; it should report `ok: true` and `database: connected`. It also reports whether Paystack, Termii and escrow configuration values are present (never the secret values).
6. Open `account.html?mode=login` and sign in using `ADMIN_EMAIL` and `ADMIN_PASSWORD`.
7. From the administrator console, verify test buyer/seller accounts and approve test listings.

The database schema and additive marketplace migrations are applied automatically on service startup. v1.4.5 added the `listing_images` table without dropping existing marketplace data.

## Included in this build

### Public marketplace
- Responsive landing page with GetLiquidate logo, sticky navigation and rounded search.
- Editorial hero collage with rotating slides and featured asset categories.
- Browse/search/filter marketplace for approved listings.
- Dedicated live auctions page with bid history endpoint and bid placement.
- Business liquidation landing page and corporate asset enquiry form.
- Community hub, security centre, policy hub and expandable footer sections.
- Social link placeholders for LinkedIn, Instagram, X and Facebook.

### Accounts and trading
- Individual and business account registration; buyer, seller and combined roles.
- Password hashing, JWT authentication and admin bootstrap.
- Seller listing submission with fixed-price, offer, auction or hybrid sale mode.
- Authenticated JPG/PNG/WebP product image uploads stored in PostgreSQL (4MB per image; 40 uploads per account per day).
- Admin verification and listing moderation.
- Buyer offers and seller acceptance, direct Buy Now order creation, auction bidding and admin auction close/award.
- Buyer/seller dashboard summaries, order dispatch tracking, delivery confirmation and dispute creation.
- Corporate liquidation enquiries with an admin review list.
- PostgreSQL persistence and API health endpoint.

## Important payment / escrow limitation

**Protected checkout and real escrow are intentionally not activated in this build.** The API returns a clear unavailable response for order payment until an authorised escrow or conditional-settlement provider has been selected, contracted and integrated. A normal payment checkout (including standard Paystack collection) is not escrow custody and must not be represented as such. Before accepting real money, implement the provider's hold, release, refund, reconciliation and dispute APIs, test webhooks and obtain Nigerian legal/regulatory advice.

The order and delivery workflow is present as a development foundation, but seller payout is not automated. Do not accept customer funds or promise escrow protection until the approved provider integration is complete.

## Before public launch

This is a functional MVP/starter, not a security-audited production marketplace. Remaining launch work includes:
- Select and integrate a regulated escrow/conditional-settlement partner.
- Implement OTP/email verification, password reset and account recovery.
- Add malware scanning, image moderation, resizing/thumbnail generation and retention/cleanup for uploaded images.
- Add seller messaging, email/push notifications and customer-support ticketing. Optional Termii SMS notifications are now wired for account registration and listing submission; add broader event templates and delivery logging before launch.
- Add auction close scheduler, reserve-price rules, anti-sniping rules and bidder notifications.
- Complete refund, payout, cancellation, return and dispute-resolution operations.
- Finalise privacy notice, terms, prohibited-items policy and retention schedule with qualified Nigerian counsel.
- Add automated unit/integration tests, idempotency, audit review, rate-limit tuning, monitoring, backups and penetration testing.
- Replace social-network homepage links with GetLiquidate's official profile URLs before launch.

## Local development

Requires Node.js 20+ and PostgreSQL. Set `DATABASE_URL`, `JWT_SECRET` (at least 32 characters), `ADMIN_EMAIL` and `ADMIN_PASSWORD` (at least 12 characters). Then run:

```sh
npm install
npm start
```

The app listens on `PORT` (default 4000). Database tables are created on startup.

## Useful API routes

- `GET /api/health`
- `POST /api/auth/register`, `POST /api/auth/login`, `GET /api/me`
- `GET /api/listings`, `POST /api/listings`
- `POST /api/listings/:id/offers`, `POST /api/offers/:id/accept`
- `POST /api/listings/:id/buy-now`
- `GET /api/auctions`, `GET /api/listings/:id/bids`, `POST /api/listings/:id/bids`
- `POST /api/business/enquiries`
- `GET /api/me/listings`, `/api/me/offers`, `/api/me/orders`, `/api/me/bids`
- Admin endpoints under `/api/admin/*`

## Hybrid payment and commission controls (new)

The marketplace now classifies each order into one of two modes:

- **Direct split settlement:** lower-value fixed-price/offer sales by individual sellers. The buyer pays once through Paystack Checkout. Paystack's subaccount split sends the seller's share to the seller's verified subaccount and the configured flat `transaction_charge` (GetLiquidate commission) to the platform's main Paystack account. The buyer pays the listed item price; the commission is deducted from the seller's share, not added as a surprise buyer fee. The platform bears Paystack's processing fee by default (`bearer: account`).
- **Escrow-required:** every auction win, every sale by a business account, and every order at or above `ESCROW_THRESHOLD_NAIRA` (default ₦500,000). These orders cannot use ordinary direct checkout. They remain blocked until a regulated/authorised escrow or conditional-settlement partner is contracted and its hold, release, refund, webhook and dispute APIs are integrated. Paystack split settlement is **not escrow**.

`PLATFORM_COMMISSION_PERCENT` defaults to 2 and can be changed in the Render environment. `ESCROW_THRESHOLD_NAIRA` defaults to 500000. Values are snapshotted onto each order when it is created. All money amounts in the database/API are in kobo.

### Paystack setup for direct split payments

1. Open/verify a Paystack business merchant account for GetLiquidate and complete Paystack's onboarding and compliance requirements.
2. Add `PAYSTACK_SECRET_KEY` to Render as a secret. Never put it in frontend code, GitHub, a ZIP shared publicly, or a mobile app.
3. Set `PAYSTACK_CALLBACK_URL` to `https://YOUR-DOMAIN/payment-return.html`.
4. In the Paystack Dashboard, configure the webhook URL as `https://YOUR-DOMAIN/api/payments/paystack/webhook`.
5. Onboard each seller as a Paystack subaccount using Paystack's approved process. Verify the seller's identity and bank-account ownership/name match before linking it.
6. In Admin → Finance & commission control, enter the seller's `ACCT_...` subaccount code. The server checks the code against Paystack and requires an active NGN subaccount.
7. Test with Paystack test credentials and test subaccounts first. Switch to live credentials only after end-to-end reconciliation and legal/compliance review.

The API uses Paystack's documented `subaccount` + `transaction_charge` split flow. A successful provider verification/webhook updates the order to `direct_paid` and creates one idempotent commission-ledger entry. The admin console displays gross sales, commission, provider fees and net commission. A verified payment webhook, not a browser redirect or screenshot, is authoritative.

### Escrow still requires a separate provider

Do not describe the escrow route as active, and do not accept customer funds for escrow orders until a qualified Nigerian legal/compliance review and an authorised escrow/conditional-settlement provider contract and integration are complete. The current MVP intentionally blocks those checkouts. The database and delivery/dispute workflow provide a foundation only; automatic escrow release, refunds, and escrow commission ledger posting must be implemented against the selected provider's exact API and contract.

### Operational cautions

- Direct split settlement is not conditional on delivery; Paystack settles according to its settlement schedule. Delivery tracking and dispute records do not freeze a direct split payment.
- The platform's net commission can be reduced by payment processing fees; the ledger records the provider fee returned in the verified transaction response.
- Sellers without a verified Paystack subaccount cannot accept direct split payments.
- Before launch, add seller terms covering platform commission, chargebacks, returns, delivery, off-platform circumvention and account suspension; have Nigerian counsel review the terms.


## Version 1.4.5 upgrade notes

- Fixed administrator onboarding: configure both `ADMIN_EMAIL` and `ADMIN_PASSWORD`; the admin account is created at startup. Public registration correctly rejects the reserved admin email. Existing administrator passwords are not silently overwritten on every restart.
- Added PostgreSQL-backed product image uploads so images persist across Render deploys. Seller uploads accept JPG, PNG and WebP, up to 4MB each, with a daily account limit.
- Added optional Termii SMS delivery for account registration and listing-submission confirmations. Configure `TERMII_API_KEY`, `TERMII_SENDER_ID` and optionally `TERMII_CHANNEL` in Render. SMS is best-effort and does not block marketplace actions.
- Expanded `/api/health` configuration indicators for Paystack, Termii and escrow configuration.
- Added a missing-secret guard to the Paystack webhook.

Important: Termii integration is SMS notification only, not OTP verification. Escrow remains deliberately disabled until a contracted authorised provider is integrated. This upgrade has passed JavaScript syntax checks; it has not been connected to a live PostgreSQL database, Paystack or Termii account in this environment.


## Registration form update (v1.4.5)
- Registration role is limited to Buyer or Seller; the combined role option has been removed.
- Registration fields are reordered and simplified to the requested sequence.
- State and City/LGA are dropdowns; choosing a state loads the corresponding LGA choices.
- Email must be entered twice and match before the registration request is sent.
- Account type remains Individual or Business / organisation; the business name field appears only for business accounts.

## Email verification and password recovery (v1.4.6)

New registrations require email ownership verification before sign-in. The account page also provides a secure password-reset flow. Both flows send one-time, expiring links by SMTP; only hashed tokens are stored in PostgreSQL.

Configure these environment variables in Render before testing registration or password recovery:

- `APP_URL`: the exact public Render URL for this service, e.g. `https://your-service.onrender.com` (no trailing slash).
- `SMTP_HOST`: your email provider's SMTP host (Gmail: `smtp.gmail.com`).
- `SMTP_PORT`: normally `587` for STARTTLS or `465` for SSL.
- `SMTP_SECURE`: `false` for port 587; `true` for port 465.
- `SMTP_USER`: the SMTP mailbox username.
- `SMTP_PASS`: SMTP password or provider-generated app password (for Gmail, use a Google App Password, not your normal Google password).
- `SMTP_FROM`: sender name and mailbox, e.g. `GetLiquidate <your-mailbox@gmail.com>`.

Termii is SMS-only in this project and does not send the email verification or password-reset messages. Do not put SMTP credentials in frontend files or commit them to GitHub. After setting the variables, redeploy and test with an email address you can access.


## Version 1.4.6 upgrade notes

- Adds real email ownership verification with a 24-hour one-time confirmation link. New users cannot sign in until the email address is verified.
- Adds a Forgot password flow with a one-hour, one-time reset link and secure password hashing.
- Adds SMTP environment configuration; registration and password recovery require valid outbound email settings.
- Existing user accounts are preserved as email-verified during the additive migration. New registrations are created as unverified.
- No existing PostgreSQL tables or marketplace records are dropped.
