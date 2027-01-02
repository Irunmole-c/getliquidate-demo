CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE TABLE IF NOT EXISTS users(id UUID PRIMARY KEY DEFAULT gen_random_uuid(),full_name TEXT NOT NULL,email TEXT UNIQUE NOT NULL,phone TEXT UNIQUE NOT NULL,password_hash TEXT NOT NULL,role TEXT NOT NULL CHECK(role IN('buyer','seller','admin')),state TEXT NOT NULL,city TEXT NOT NULL,address TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN('pending','verified','suspended')),created_at TIMESTAMPTZ DEFAULT now());
CREATE TABLE IF NOT EXISTS listings(id UUID PRIMARY KEY DEFAULT gen_random_uuid(),seller_id UUID NOT NULL REFERENCES users(id),title TEXT NOT NULL,category TEXT NOT NULL,description TEXT NOT NULL,condition TEXT NOT NULL CHECK(condition IN('like_new','very_good','good','fair')),asking_price_kobo BIGINT NOT NULL CHECK(asking_price_kobo>0),minimum_price_kobo BIGINT,state TEXT NOT NULL,city TEXT NOT NULL,images TEXT[] NOT NULL DEFAULT '{}',status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN('pending','active','rejected','sold','removed')),created_at TIMESTAMPTZ DEFAULT now());
CREATE INDEX IF NOT EXISTS listings_search_idx ON listings(status,created_at DESC);
CREATE TABLE IF NOT EXISTS offers(id UUID PRIMARY KEY DEFAULT gen_random_uuid(),listing_id UUID NOT NULL REFERENCES listings(id),buyer_id UUID NOT NULL REFERENCES users(id),amount_kobo BIGINT NOT NULL CHECK(amount_kobo>0),message TEXT,status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN('pending','accepted','rejected','withdrawn','outbid')),created_at TIMESTAMPTZ DEFAULT now());
CREATE TABLE IF NOT EXISTS orders(id UUID PRIMARY KEY DEFAULT gen_random_uuid(),listing_id UUID NOT NULL REFERENCES listings(id),offer_id UUID UNIQUE NOT NULL REFERENCES offers(id),buyer_id UUID NOT NULL REFERENCES users(id),seller_id UUID NOT NULL REFERENCES users(id),item_amount_kobo BIGINT NOT NULL,commission_kobo BIGINT NOT NULL DEFAULT 0,total_amount_kobo BIGINT NOT NULL,currency CHAR(3) DEFAULT 'NGN',status TEXT NOT NULL DEFAULT 'awaiting_payment' CHECK(status IN('awaiting_payment','payment_secured','dispatched','delivered','release_pending','paid_out','disputed','refunded','cancelled')),payment_reference TEXT UNIQUE,provider_reference TEXT,courier_name TEXT,tracking_number TEXT,buyer_confirmed_at TIMESTAMPTZ,created_at TIMESTAMPTZ DEFAULT now(),updated_at TIMESTAMPTZ DEFAULT now());
CREATE TABLE IF NOT EXISTS payment_events(id UUID PRIMARY KEY DEFAULT gen_random_uuid(),order_id UUID REFERENCES orders(id),provider TEXT NOT NULL,event_type TEXT NOT NULL,provider_event_id TEXT UNIQUE,payload JSONB DEFAULT '{}',created_at TIMESTAMPTZ DEFAULT now());
CREATE TABLE IF NOT EXISTS disputes(id UUID PRIMARY KEY DEFAULT gen_random_uuid(),order_id UUID NOT NULL REFERENCES orders(id),opened_by UUID NOT NULL REFERENCES users(id),reason TEXT NOT NULL,details TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'open' CHECK(status IN('open','under_review','resolved_buyer','resolved_seller','closed')),resolution TEXT,resolved_by UUID REFERENCES users(id),created_at TIMESTAMPTZ DEFAULT now(),resolved_at TIMESTAMPTZ);
CREATE TABLE IF NOT EXISTS audit_logs(id UUID PRIMARY KEY DEFAULT gen_random_uuid(),actor_id UUID REFERENCES users(id),action TEXT NOT NULL,entity_type TEXT NOT NULL,entity_id UUID,metadata JSONB DEFAULT '{}',created_at TIMESTAMPTZ DEFAULT now());

-- Marketplace expansion: individual/business profiles, listing sale modes and auctions.
ALTER TABLE users ADD COLUMN IF NOT EXISTS account_kind TEXT NOT NULL DEFAULT 'individual' CHECK(account_kind IN ('individual','business'));
ALTER TABLE users ADD COLUMN IF NOT EXISTS business_name TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS phone_verified BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE users ADD COLUMN IF NOT EXISTS phone_code_hash TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS phone_code_expires TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS phone_code_tries INT NOT NULL DEFAULT 0;
ALTER TABLE listings ADD COLUMN IF NOT EXISTS sale_mode TEXT NOT NULL DEFAULT 'offer' CHECK(sale_mode IN ('fixed','offer','auction','hybrid'));
ALTER TABLE listings ADD COLUMN IF NOT EXISTS auction_end_at TIMESTAMPTZ;
ALTER TABLE listings ADD COLUMN IF NOT EXISTS buy_now_price_kobo BIGINT;
CREATE TABLE IF NOT EXISTS bids(
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(), listing_id UUID NOT NULL REFERENCES listings(id), bidder_id UUID NOT NULL REFERENCES users(id), amount_kobo BIGINT NOT NULL CHECK(amount_kobo>0), created_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS bids_listing_amount_idx ON bids(listing_id,amount_kobo DESC,created_at ASC);
CREATE TABLE IF NOT EXISTS business_enquiries(
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(), user_id UUID NOT NULL REFERENCES users(id), organisation TEXT NOT NULL, contact_name TEXT NOT NULL, email TEXT NOT NULL, phone TEXT NOT NULL, asset_summary TEXT NOT NULL, estimated_value_kobo BIGINT, quantity INTEGER DEFAULT 1, state TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'new', created_at TIMESTAMPTZ DEFAULT now()
);


-- Hybrid monetisation: platform commission, seller split-settlement profile and reconciliation ledger.
ALTER TABLE users ADD COLUMN IF NOT EXISTS paystack_subaccount_code TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_mode TEXT NOT NULL DEFAULT 'escrow' CHECK(payment_mode IN ('direct_split','escrow'));
ALTER TABLE orders ADD COLUMN IF NOT EXISTS commission_rate_percent NUMERIC(5,2) NOT NULL DEFAULT 2;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS seller_net_kobo BIGINT NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_method TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_authorization_url TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS gateway_fee_kobo BIGINT;
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_status_check;
ALTER TABLE orders ADD CONSTRAINT orders_status_check CHECK(status IN ('awaiting_payment','payment_secured','direct_paid','dispatched','delivered','release_pending','paid_out','disputed','refunded','cancelled'));
CREATE TABLE IF NOT EXISTS commission_ledger(
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 order_id UUID NOT NULL UNIQUE REFERENCES orders(id),
 seller_id UUID NOT NULL REFERENCES users(id),
 buyer_id UUID NOT NULL REFERENCES users(id),
 gross_sale_kobo BIGINT NOT NULL,
 commission_rate_percent NUMERIC(5,2) NOT NULL,
 commission_kobo BIGINT NOT NULL,
 gateway_fee_kobo BIGINT NOT NULL DEFAULT 0,
 net_commission_kobo BIGINT NOT NULL,
 payment_mode TEXT NOT NULL CHECK(payment_mode IN ('direct_split','escrow')),
 status TEXT NOT NULL DEFAULT 'earned' CHECK(status IN ('pending','earned','reversed','refunded')),
 created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS commission_ledger_created_idx ON commission_ledger(created_at DESC);


-- Persistent marketplace image storage (Render filesystem is ephemeral).
CREATE TABLE IF NOT EXISTS listing_images(
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 owner_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 mime_type TEXT NOT NULL CHECK(mime_type IN ('image/jpeg','image/png','image/webp')),
 image_data BYTEA NOT NULL,
 file_name TEXT,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS listing_images_owner_idx ON listing_images(owner_id,created_at DESC);


-- Email ownership verification and secure password reset tokens.
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified BOOLEAN NOT NULL DEFAULT true;
-- Existing accounts remain usable; all newly registered accounts explicitly start unverified.
ALTER TABLE users ALTER COLUMN email_verified SET DEFAULT false;
CREATE TABLE IF NOT EXISTS account_tokens(
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 token_hash TEXT NOT NULL UNIQUE,
 token_type TEXT NOT NULL CHECK(token_type IN ('verify','reset')),
 expires_at TIMESTAMPTZ NOT NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS account_tokens_user_type_idx ON account_tokens(user_id,token_type);

ALTER TABLE listings ADD COLUMN IF NOT EXISTS shipping_fee_kobo BIGINT;
ALTER TABLE listings ADD COLUMN IF NOT EXISTS shipping_details TEXT;

CREATE TABLE IF NOT EXISTS notifications(id BIGSERIAL PRIMARY KEY,user_id UUID NOT NULL REFERENCES users(id),message TEXT NOT NULL,link TEXT NOT NULL,is_read BOOLEAN NOT NULL DEFAULT false,created_at TIMESTAMPTZ DEFAULT now());
CREATE TABLE IF NOT EXISTS saved_items(user_id UUID NOT NULL REFERENCES users(id),listing_id UUID NOT NULL REFERENCES listings(id),created_at TIMESTAMPTZ DEFAULT now(),PRIMARY KEY(user_id,listing_id));
CREATE TABLE IF NOT EXISTS ratings(order_id UUID PRIMARY KEY REFERENCES orders(id),seller_id UUID NOT NULL REFERENCES users(id),buyer_id UUID NOT NULL REFERENCES users(id),stars INT NOT NULL CHECK(stars BETWEEN 1 AND 5),comment TEXT,created_at TIMESTAMPTZ DEFAULT now());
CREATE OR REPLACE FUNCTION gl_notify() RETURNS trigger AS $$
DECLARE t TEXT; s UUID;
BEGIN
  IF TG_TABLE_NAME='orders' THEN
    SELECT title INTO t FROM listings WHERE id=NEW.listing_id;
    IF TG_OP='INSERT' THEN INSERT INTO notifications(user_id,message,link) VALUES(NEW.seller_id,'New order for '||t,'dashboard.html#orders');
    ELSIF NEW.status<>OLD.status THEN INSERT INTO notifications(user_id,message,link) SELECT u,'Order for '||t||': '||replace(NEW.status,'_',' '),'dashboard.html#orders' FROM unnest(ARRAY[NEW.buyer_id,NEW.seller_id]) u; END IF;
  ELSE
    SELECT title,seller_id INTO t,s FROM listings WHERE id=NEW.listing_id;
    IF TG_TABLE_NAME='bids' THEN INSERT INTO notifications(user_id,message,link) VALUES(s,'New bid on '||t,'item.html?id='||NEW.listing_id);
    ELSIF TG_OP='INSERT' THEN IF NEW.status='pending' THEN INSERT INTO notifications(user_id,message,link) VALUES(s,'New offer for '||t,'dashboard.html#offers'); END IF;
    ELSIF NEW.status<>OLD.status THEN INSERT INTO notifications(user_id,message,link) VALUES(NEW.buyer_id,'Your offer for '||t||' was '||NEW.status,'dashboard.html#offers'); END IF;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS gl_orders ON orders; CREATE TRIGGER gl_orders AFTER INSERT OR UPDATE ON orders FOR EACH ROW EXECUTE FUNCTION gl_notify();
DROP TRIGGER IF EXISTS gl_offers ON offers; CREATE TRIGGER gl_offers AFTER INSERT OR UPDATE ON offers FOR EACH ROW EXECUTE FUNCTION gl_notify();
DROP TRIGGER IF EXISTS gl_bids ON bids; CREATE TRIGGER gl_bids AFTER INSERT ON bids FOR EACH ROW EXECUTE FUNCTION gl_notify();
