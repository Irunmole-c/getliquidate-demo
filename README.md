# GetLiquidate — Render one-click demo project

This repository is prepared for a Render Blueprint deployment. It runs the marketplace frontend and Node/Express API in one web service, with a managed PostgreSQL database.

## Deploy to Render

1. Create or sign in to GitHub: https://github.com
2. Create a **new private repository** named `getliquidate-demo`.
3. Upload the contents of this folder to the repository root (not the ZIP file itself). Ensure `render.yaml`, `package.json`, `src/`, `sql/` and `public/` are at the root.
4. Sign in to https://render.com and choose **New → Blueprint**.
5. Connect GitHub and select `getliquidate-demo`.
6. Render reads `render.yaml` and proposes a web service plus PostgreSQL database. Review the services and choose **Apply**.
7. When Render asks for `ADMIN_EMAIL`, enter the email address you intend to use for your own administrator account. Leave Paystack variables blank for the first demo. Confirm deployment.
8. Wait for the deployment to finish. Open the `onrender.com` URL shown for the web service. Check `/api/health`; it should return JSON with `ok: true` and `database: connected`.
9. Register using the exact email entered for `ADMIN_EMAIL`. That first matching account is created as the verified administrator. Use a strong unique password (10+ characters).
10. Sign in. Open **My dashboard → Open administrator console**. Verify other demo accounts and approve their listings there.

The app creates its database tables automatically on startup. Do not manually run the SQL file after the app is deployed.

## What the demo includes

- Responsive public marketplace homepage and browse page.
- Buyer, seller and combined account registration; sign in and sign out.
- Password hashing and signed login tokens.
- Administrator account bootstrap using `ADMIN_EMAIL`.
- Admin console to verify accounts and approve/reject listings.
- Seller listing submission, public approved listings and buyer offers.
- Seller offer acceptance and order creation.
- Order list, dispatch tracking, buyer delivery confirmation and dispute creation API.
- PostgreSQL persistence and health endpoint.
- Paystack checkout and webhook foundation, only when test credentials are configured.

## Important testing sequence

1. Register the admin account first using the `ADMIN_EMAIL` value configured in Render.
2. Register a second account with role **Seller**.
3. From the admin console, verify that seller account.
4. Sign in as seller, submit an item listing, then return to admin console and approve it.
5. Register a third account as **Buyer**, verify it from admin console, browse the listing and submit an offer.
6. Sign in as seller and accept the offer through the API/dashboard workflow. The demo dashboard shows listings, offers and orders.

The current browser interface supports account creation, login, listing submission, browsing, offers and dashboard summaries. Some advanced order actions are exposed as API endpoints and will need a fuller operations interface in a later iteration.

## Render free-tier notes

Render free web services can spin down after inactivity, so the first visit after a quiet period may take a little while. Free PostgreSQL instances have a limited lifetime and storage/availability constraints that Render may change. This is appropriate for a short demo only. Before launch, move to an appropriate paid database and web service, configure backups and monitoring, and review current Render plan limits.

## Domain connection later

You do not need to own `getliquidate.com` to run this demo. After registering the domain, add it under the Render web service's Custom Domains and follow the exact DNS records Render displays. Render will provision HTTPS after DNS verification. Do not guess or pre-enter DNS records from old instructions.

## Payment and legal limitations — read before testing

- Leave `PAYSTACK_SECRET_KEY` and `PAYSTACK_CALLBACK_URL` unset for initial marketplace workflow testing. The payment button/API will report that payment is not configured.
- If later testing Paystack, use **test-mode credentials only** and configure the callback URL to the deployed site. The webhook endpoint is `/api/payments/paystack/webhook`.
- A Paystack checkout/payment notification is **not escrow custody**. This project does not provide legally compliant escrow, conditional fund holding, refunds, or automated seller payouts. Never use real customer money in this demo or describe it as escrow-ready.
- Before a public launch accepting funds, contract a suitable authorised payment/conditional-settlement provider, implement and test payout/refund/reconciliation flows, and obtain Nigerian legal/regulatory advice covering CBN requirements, AML/KYC, consumer protection, tax and the Nigeria Data Protection Act.
- This is a functional demonstration starter, not a security-audited production marketplace. It still needs secure identity verification, password reset and OTP, image upload/storage and moderation, messaging/notifications, full buyer/seller order interface, automated tests, idempotency controls, monitoring, backups, penetration testing and operational policies.
- Do not upload real identity documents, bank details or sensitive personal information to the demo.

## Local run (optional)

Requires Node.js 20+ and PostgreSQL. Set `DATABASE_URL`, `JWT_SECRET` (32+ random characters) and optionally `ADMIN_EMAIL` in an environment file, then run `npm install` and `npm start`. The database schema is applied automatically at startup.
