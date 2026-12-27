# GetLiquidate hybrid payment setup

## What is implemented

- Direct split checkout for lower-value sales by individual sellers.
- 2% default marketplace commission (configurable).
- Commission is taken from the seller's share; the buyer pays the displayed item price.
- Paystack's `subaccount` + `transaction_charge` split-payment flow.
- Paystack webhook signature validation and server-side transaction verification.
- Idempotent commission ledger entry after verified direct payment.
- Admin finance view showing gross sales, gross commission, provider fees and net commission.
- Admin-only linking of an active NGN Paystack seller subaccount.
- Escrow-required classification for all auctions, business sellers and orders at/above the configured threshold.

## Before any live payment

1. Complete GetLiquidate's merchant onboarding with Paystack.
2. Add the Paystack secret key to Render environment variables as `PAYSTACK_SECRET_KEY` (never expose it in browser code or source control).
3. Set `PAYSTACK_CALLBACK_URL` to the live `/payment-return.html` page.
4. Configure the Paystack webhook URL to `https://YOUR-DOMAIN/api/payments/paystack/webhook`.
5. Create/onboard each seller's Paystack subaccount through Paystack's approved seller onboarding flow. Independently verify identity and bank-account ownership/name.
6. Sign in as GetLiquidate admin, open Admin → Finance & commission control, and link each seller's `ACCT_...` code. The API checks that Paystack reports it as active and NGN.
7. Test using Paystack test credentials and test subaccounts. Reconcile a full buyer payment, seller share, commission and gateway fee before going live.

## Hybrid routing rules

- Individual seller + price below `ESCROW_THRESHOLD_NAIRA`: direct Paystack split settlement.
- Individual seller + price at/above threshold: escrow-required.
- Business seller: escrow-required at every value.
- Auction winner: escrow-required at every value.

Default threshold: ₦500,000. Default platform commission: 2%. Change `ESCROW_THRESHOLD_NAIRA` and `PLATFORM_COMMISSION_PERCENT` in Render settings before launch. Each new order stores the applied rate and fee snapshot.

## Escrow limitation

The app intentionally refuses to accept payment for escrow-required orders until GetLiquidate contracts an authorised escrow/conditional-settlement provider and that provider's actual hold, release, refund, dispute and webhook APIs are integrated. Do not treat Paystack split settlement as escrow. Direct split payments settle according to the provider's settlement schedule and are not held until delivery.

## Paystack documentation

- Split payments: https://paystack.com/docs/payments/split-payments/
- Subaccounts: https://paystack.com/docs/v2/payments/split-payments/subaccounts
- Transaction initialize API: https://paystack.com/docs/api/transaction/


## v1.4.4 operational settings

Set `ADMIN_EMAIL` and `ADMIN_PASSWORD` (minimum 12 characters) in Render to bootstrap the admin account. Optional Termii SMS settings are `TERMII_API_KEY`, `TERMII_SENDER_ID`, and `TERMII_CHANNEL=generic`. Termii currently sends account-registration and listing-submission notifications only; it is not OTP verification. Product images are stored in PostgreSQL and therefore persist across Render deploys.
