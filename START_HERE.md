# Deploy (test mode)
1. Supabase: new project. Copy the Session pooler URI (Connect button), Project URL and service_role key.
2. GitHub: push this folder to a PRIVATE repo. Never commit .env.
3. Render: New > Web Service > the repo. Build `npm install`, start `npm start`.
4. Add every variable from .env.example in Render's Environment tab.
5. Open the site and register with ADMIN_EMAIL immediately; that account becomes admin.
6. Paystack (test mode): webhook = https://YOURAPP.onrender.com/api/payments/paystack/webhook

Tables and the photo bucket are created on first start.
Still needed before real money: legal escrow/payment setup, ID checks, password reset, automated tests.
