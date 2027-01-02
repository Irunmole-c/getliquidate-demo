import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import crypto from 'node:crypto';
import nodemailer from 'nodemailer';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { pool } from './db.js';
import { auth, verified, admin, hash, compare, token } from './auth.js';

if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) throw new Error('Set JWT_SECRET to at least 32 characters.');
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.set('trust proxy', 1);
app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors({ origin: true }));
app.use(express.json({ limit: '7mb', verify: (req, res, buf) => { req.rawBody = Buffer.from(buf); } }));
app.use('/api', rateLimit({ windowMs: 15 * 60 * 1000, limit: 150, standardHeaders: true, legacyHeaders: false }));
const run = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const money = z.number().int().positive().max(100000000000);
const audit = (actor, action, type, id, metadata = {}) => pool.query('INSERT INTO audit_logs(actor_id,action,entity_type,entity_id,metadata) VALUES($1,$2,$3,$4,$5)', [actor, action, type, id, metadata]);
const commissionRate = () => { const n = Number(process.env.PLATFORM_COMMISSION_PERCENT || 2); return Number.isFinite(n) && n >= 0 && n <= 20 ? n : 2; };
const escrowThresholdKobo = () => Math.max(1, Number(process.env.ESCROW_THRESHOLD_NAIRA || 500000)) * 100;
const paymentModeFor = (amountKobo, sellerAccountKind) => (sellerAccountKind === 'business' || Number(amountKobo) >= escrowThresholdKobo()) ? 'escrow' : 'direct_split';
const paystackRequest = async (endpoint, body, method = 'POST') => {
  if (!process.env.PAYSTACK_SECRET_KEY) throw Object.assign(Error('Direct payment is not configured yet. GetLiquidate must add its Paystack secret key.'), { status: 503 });
  const response = await fetch('https://api.paystack.co' + endpoint, { method, headers: { Authorization: 'Bearer ' + process.env.PAYSTACK_SECRET_KEY, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.status) throw Object.assign(Error(data.message || 'Payment provider request failed.'), { status: 502 });
  return data.data;
};
async function recordPaystackSuccess(reference, providerData) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const order = (await client.query('SELECT * FROM orders WHERE payment_reference=$1 FOR UPDATE', [reference])).rows[0];
    if (!order) { await client.query('COMMIT'); return false; }
    if (order.payment_mode !== 'direct_split') throw Object.assign(Error('This order is not a direct split-payment order.'), { status: 409 });
    if (order.status !== 'awaiting_payment' && order.provider_reference === String(providerData.id)) { await client.query('COMMIT'); return true; }
    const paid = providerData.reference === reference && Number(providerData.amount) === Number(order.item_amount_kobo) && providerData.currency === 'NGN';
    if (order.status === 'cancelled' && paid) {
      const reclaimed = await client.query("UPDATE listings SET status='sold' WHERE id=$1 AND status='active'", [order.listing_id]);
      if (reclaimed.rowCount) order.status = 'awaiting_payment'; // item still free: honour the payment
      else {
        // Item has gone to someone else: keep a record so the buyer can be refunded.
        await client.query("UPDATE orders SET status='disputed',provider_reference=$1,updated_at=now() WHERE id=$2", [String(providerData.id), order.id]);
        await client.query("INSERT INTO disputes(order_id,opened_by,reason,details) VALUES($1,$2,'Late payment: refund needed',$3)", [order.id, order.buyer_id, 'Paid after the order was cancelled and the item was no longer available. Refund in Paystack. Reference: ' + reference]);
        await client.query("INSERT INTO payment_events(order_id,provider,event_type,provider_event_id,payload) VALUES($1,'paystack','charge.success',$2,$3) ON CONFLICT(provider_event_id) DO NOTHING", [order.id, String(providerData.id), providerData]);
        await client.query('COMMIT');
        console.error('REFUND NEEDED: late payment', reference);
        return 'refund_needed';
      }
    }
    if (order.status !== 'awaiting_payment' || providerData.reference !== reference || Number(providerData.amount) !== Number(order.item_amount_kobo) || providerData.currency !== 'NGN') throw Object.assign(Error('Payment details do not match this order.'), { status: 409 });
    const fee = Number(providerData.fees || 0);
    await client.query("UPDATE orders SET status='direct_paid',provider_reference=$1,payment_method='paystack_split',gateway_fee_kobo=$2,updated_at=now() WHERE id=$3", [String(providerData.id), fee, order.id]);
    await client.query("INSERT INTO commission_ledger(order_id,seller_id,buyer_id,gross_sale_kobo,commission_rate_percent,commission_kobo,gateway_fee_kobo,net_commission_kobo,payment_mode,status) VALUES($1,$2,$3,$4,$5,$6,$7,$8,'direct_split','earned') ON CONFLICT(order_id) DO NOTHING", [order.id, order.seller_id, order.buyer_id, order.item_amount_kobo, order.commission_rate_percent, order.commission_kobo, fee, Number(order.commission_kobo) - fee]);
    await client.query("INSERT INTO payment_events(order_id,provider,event_type,provider_event_id,payload) VALUES($1,'paystack','charge.success',$2,$3) ON CONFLICT(provider_event_id) DO NOTHING", [order.id, String(providerData.id), providerData]);
    await client.query('COMMIT');
    return true;
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}

// Unpaid direct orders lapse after 2 hours; started checkouts are checked with Paystack after 24 hours.
// Escrow orders are never auto-cancelled: buyers cannot pay them until a provider is connected.
const expire=async()=>{
 await pool.query("WITH c AS (UPDATE orders SET status='cancelled',updated_at=now() WHERE status='awaiting_payment' AND payment_mode='direct_split' AND payment_reference IS NULL AND created_at<now()-interval '2 hours' RETURNING listing_id) UPDATE listings SET status='active' WHERE id IN (SELECT listing_id FROM c)");
 await pool.query("UPDATE listings SET status='removed' WHERE status='active' AND sale_mode IN('fixed','offer') AND created_at<now()-interval '30 days'");
};
// Release items held by abandoned checkouts, but only after Paystack confirms no money is moving.
const releaseAbandoned=async()=>{
 if(!process.env.PAYSTACK_SECRET_KEY)return;
 const stale=(await pool.query("SELECT id,payment_reference FROM orders WHERE status='awaiting_payment' AND payment_mode='direct_split' AND payment_reference IS NOT NULL AND updated_at<now()-interval '24 hours' ORDER BY updated_at LIMIT 20")).rows;
 for(const o of stale){
  try{
   let data=null;
   try{data=await paystackRequest('/transaction/verify/'+encodeURIComponent(o.payment_reference),null,'GET');}
   catch(e){if(!/reference not found/i.test(e.message))throw e;}
   if(data?.status==='success'){await recordPaystackSuccess(o.payment_reference,data);continue;}
   if(data&&!['abandoned','failed','reversed'].includes(data.status)){await pool.query("UPDATE orders SET updated_at=now() WHERE id=$1",[o.id]);continue;}
   await pool.query("WITH c AS (UPDATE orders SET status='cancelled',updated_at=now() WHERE id=$1 AND status='awaiting_payment' RETURNING listing_id) UPDATE listings SET status='active' WHERE status='sold' AND id IN (SELECT listing_id FROM c)",[o.id]);
  }catch(e){console.error('Checkout check failed:',o.payment_reference,e.message);await pool.query("UPDATE orders SET updated_at=now() WHERE id=$1",[o.id]);}
 }
};

// Termii is optional: marketplace actions continue if SMS is not configured.
async function sendSMS(to, message) {
  const key=process.env.TERMII_API_KEY, sender=process.env.TERMII_SENDER_ID;
  if(!key || !sender || !to) return;
  let recipient=String(to).replace(/\D/g,''); if(recipient.startsWith('0')) recipient='234'+recipient.slice(1);
  try {
    const response=await fetch((process.env.TERMII_BASE_URL||'https://v4.api.termii.com').replace(/\/$/,'')+'/api/sms/send', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({to:recipient,from:sender,sms:message,type:'plain',channel:process.env.TERMII_CHANNEL||'generic',api_key:key})});
    if(!response.ok) console.error('Termii SMS request failed:',response.status);
  } catch(e) { console.error('Termii SMS unavailable:',e.message); }
}
const noContact=t=>{if(/(?:\+?234|\b0)[\s.-]*[789](?:[\s.-]*\d){9}|\S+@\S+\.\S+/.test(t||''))throw Object.assign(Error('Remove phone numbers and email addresses. Contacts are shared after payment.'),{status:400});};

// Once SMS is set up, trading needs a verified phone as well as a verified email.
const smsOn=()=>Boolean(process.env.TERMII_API_KEY&&process.env.TERMII_SENDER_ID);
app.use(['/api/listings','/api/offers','/api/orders','/api/auctions'],(req,res,next)=>{
  if(req.method==='GET'||!smsOn())return next();
  auth(req,res,run(async()=>{
    if(req.user.role!=='admin'&&!(await pool.query('SELECT phone_verified FROM users WHERE id=$1',[req.user.sub])).rows[0]?.phone_verified)return res.status(403).json({error:'Please verify your phone number first (profile icon, then Verify phone).'});
    next();
  }));
});
const sign=t=>crypto.createHmac('sha256',process.env.JWT_SECRET).update('email:'+t).digest('hex');
// Deleted or suspended accounts cannot keep acting with an old sign-in.
app.use('/api',(req,res,next)=>{if(req.method==='GET'||!req.headers.authorization)return next();auth(req,res,run(async()=>{const u=(await pool.query('SELECT status FROM users WHERE id=$1',[req.user.sub])).rows[0];if(!u||u.status==='suspended')return res.status(403).json({error:'This account is closed.'});next()}))});
const checkPassword=async(id,p)=>{const u=(await pool.query('SELECT * FROM users WHERE id=$1',[id])).rows[0];if(!u||!await compare(p||'',u.password_hash))throw Object.assign(Error('Wrong password.'),{status:400});return u};
app.get('/api/profile',auth,run(async(req,res)=>res.json({user:(await pool.query('SELECT full_name,email,phone,state,city,address,phone_verified FROM users WHERE id=$1',[req.user.sub])).rows[0]})));
app.patch('/api/profile',auth,run(async(req,res)=>{
  const d=z.object({name:z.string().trim().min(2).max(100),email:z.string().email(),phone:z.string().min(10).max(20),state:z.string().min(2).max(60),city:z.string().min(2).max(100),address:z.string().max(300).optional(),password:z.string().optional()}).parse(req.body);
  const phone=d.phone.replace(/\D/g,'').replace(/^234/,'0'),email=d.email.toLowerCase();
  const old=(await pool.query('SELECT email FROM users WHERE id=$1',[req.user.sub])).rows[0];
  await pool.query('UPDATE users SET full_name=$1,state=$2,city=$3,address=$4,phone_verified=(phone_verified AND phone=$5),phone=$5 WHERE id=$6',[d.name,d.state,d.city,d.address||'',phone,req.user.sub]);
  if(email===old.email)return res.json({message:'Profile saved.'});
  await checkPassword(req.user.sub,d.password);
  if((await pool.query('SELECT 1 FROM users WHERE email=$1',[email])).rowCount)return res.status(409).json({error:'That email is already in use.'});
  const t=Buffer.from(JSON.stringify([req.user.sub,email,Date.now()+36e5])).toString('base64url');
  const link=(process.env.APP_URL||'').replace(/\/$/,'')+'/api/profile/email?t='+t+'&s='+sign(t);
  await sendAccountMail(email,'Confirm your new email',`<p><a href="${link}">Confirm this email for GetLiquidate</a></p>`,'Confirm your new email: '+link);
  res.json({message:'Saved. Tap the link sent to your new email to confirm it.'});
}));
app.get('/api/profile/email',run(async(req,res)=>{
  const {t='',s=''}=req.query;if(sign(String(t))!==s)return res.status(400).send('Invalid link.');
  const [id,email,exp]=JSON.parse(Buffer.from(String(t),'base64url'));if(Date.now()>exp)return res.status(400).send('This link has expired.');
  await pool.query("UPDATE users SET email=$1 WHERE id=$2 AND status<>'suspended'",[email,id]);res.redirect('/account.html?mode=login');
}));
app.post('/api/profile/delete',auth,run(async(req,res)=>{
  const u=await checkPassword(req.user.sub,req.body?.password);
  if(u.role==='admin')return res.status(400).json({error:'The admin account cannot be deleted here.'});
  const busy=await pool.query("SELECT 1 FROM orders WHERE (buyer_id=$1 OR seller_id=$1) AND status IN('awaiting_payment','payment_secured','direct_paid','dispatched','disputed','release_pending') UNION ALL SELECT 1 FROM bids b JOIN listings l ON l.id=b.listing_id WHERE l.status='active' AND (b.bidder_id=$1 OR l.seller_id=$1) LIMIT 1",[u.id]);
  if(busy.rowCount)return res.status(400).json({error:'Finish your open orders and auctions first.'});
  await pool.query("UPDATE listings SET status='removed' WHERE seller_id=$1 AND status IN('active','pending')",[u.id]);
  await pool.query("UPDATE offers SET status='rejected' WHERE buyer_id=$1 AND status='pending'",[u.id]);
  // Keep order records, but wipe the personal details.
  await pool.query("UPDATE users SET full_name='Deleted user',email=$1,phone=$2,address='',business_name=NULL,password_hash=$3,status='suspended' WHERE id=$4",[`deleted-${u.id}@deleted.invalid`,'deleted:'+u.id,await hash(crypto.randomBytes(32).toString('hex')),u.id]);
  res.json({message:'Account deleted.'});
}));
app.get('/api/captcha',(req,res)=>res.json({siteKey:(process.env.TURNSTILE_SECRET_KEY&&process.env.TURNSTILE_SITE_KEY)||null}));
app.use(['/api/auth/login','/api/auth/register','/api/auth/forgot-password','/api/auth/resend-verification'],run(async(req,res,next)=>{
  if(req.method!=='POST'||!process.env.TURNSTILE_SECRET_KEY||!process.env.TURNSTILE_SITE_KEY)return next();
  const r=await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify',{method:'POST',body:new URLSearchParams({secret:process.env.TURNSTILE_SECRET_KEY,response:req.get('x-captcha')||''})});
  if(!(await r.json()).success)return res.status(400).json({error:'Please complete the security check, then try again.'});
  next();
}));
const PAID=['payment_secured','direct_paid','dispatched','delivered','release_pending','paid_out','disputed'];
const DONE=['delivered','release_pending','paid_out'];
app.get('/api/notifications',auth,run(async(req,res)=>{const r=await pool.query('SELECT message,link,is_read,created_at FROM notifications WHERE user_id=$1 ORDER BY id DESC LIMIT 50',[req.user.sub]);res.json({items:r.rows,unread:r.rows.filter(x=>!x.is_read).length})}));
app.post('/api/notifications/read',auth,run(async(req,res)=>{await pool.query('UPDATE notifications SET is_read=true WHERE user_id=$1',[req.user.sub]);res.json({ok:true})}));
app.get('/api/saved',auth,run(async(req,res)=>res.json({listings:(await pool.query("SELECT l.* FROM saved_items s JOIN listings l ON l.id=s.listing_id WHERE s.user_id=$1 AND l.status='active' ORDER BY s.created_at DESC",[req.user.sub])).rows})));
app.post('/api/saved/:id',auth,run(async(req,res)=>{
  const id=z.string().uuid().parse(req.params.id);
  if((await pool.query('DELETE FROM saved_items WHERE user_id=$1 AND listing_id=$2',[req.user.sub,id])).rowCount)return res.json({saved:false});
  await pool.query('INSERT INTO saved_items(user_id,listing_id) VALUES($1,$2)',[req.user.sub,id]);res.json({saved:true});
}));
app.get('/api/order-extras',auth,run(async(req,res)=>{
  const r=await pool.query('SELECT o.id,o.status,o.buyer_id,u.full_name,u.phone,(SELECT stars FROM ratings r WHERE r.order_id=o.id) stars FROM orders o JOIN users u ON u.id=o.seller_id WHERE o.buyer_id=$1 OR o.seller_id=$1',[req.user.sub]);
  res.json({orders:r.rows.map(o=>{const mine=o.buyer_id===req.user.sub;return{id:o.id,status:o.status,stars:o.stars,seller:mine&&PAID.includes(o.status)?{name:o.full_name,phone:o.phone}:null,canRate:mine&&!o.stars&&DONE.includes(o.status)}})});
}));
app.post('/api/ratings',auth,run(async(req,res)=>{
  const d=z.object({orderId:z.string().uuid(),stars:z.number().int().min(1).max(5),comment:z.string().max(300).optional()}).parse(req.body);
  const r=await pool.query('INSERT INTO ratings(order_id,seller_id,buyer_id,stars,comment) SELECT id,seller_id,buyer_id,$3,$4 FROM orders WHERE id=$1 AND buyer_id=$2 AND status=ANY($5) ON CONFLICT DO NOTHING',[d.orderId,req.user.sub,d.stars,d.comment||null,DONE]);
  if(!r.rowCount)return res.status(400).json({error:'You can rate once, after delivery.'});res.json({message:'Thank you for your rating.'});
}));
app.get('/api/item/:id/rating',run(async(req,res)=>res.json((await pool.query('SELECT round(avg(r.stars),1) average,count(r.*)::int total FROM listings l LEFT JOIN ratings r ON r.seller_id=l.seller_id WHERE l.id::text=$1',[req.params.id])).rows[0])));
app.get('/api/health', run(async (req, res) => { await pool.query('SELECT 1'); res.json({ ok: true, name: 'GetLiquidate API', version: '2.0.1', database: 'connected', payments: Boolean(process.env.PAYSTACK_SECRET_KEY), sms: Boolean(process.env.TERMII_API_KEY && process.env.TERMII_SENDER_ID), escrow: Boolean(process.env.ESCROW_PROVIDER_URL && process.env.ESCROW_PROVIDER_KEY) }); }));
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
function mailer(){
  if(process.env.BREVO_API_KEY&&process.env.SMTP_FROM)return null;
  const {SMTP_HOST,SMTP_PORT,SMTP_SECURE,SMTP_USER,SMTP_PASS,SMTP_FROM}=process.env;
  if(!SMTP_HOST||!SMTP_USER||!SMTP_PASS||!SMTP_FROM) throw Object.assign(Error('Email service is not configured. Add BREVO_API_KEY or SMTP settings, plus SMTP_FROM.'),{status:503});
  return nodemailer.createTransport({host:SMTP_HOST,port:Number(SMTP_PORT||587),secure:String(SMTP_SECURE||'false')==='true',auth:{user:SMTP_USER,pass:SMTP_PASS}});
}
async function sendAccountMail(to,subject,html,text){
  if(process.env.BREVO_API_KEY){
    const r=await fetch('https://api.brevo.com/v3/smtp/email',{method:'POST',headers:{'api-key':process.env.BREVO_API_KEY,'Content-Type':'application/json'},body:JSON.stringify({sender:{name:'GetLiquidate',email:process.env.SMTP_FROM},to:[{email:to}],subject,htmlContent:html,textContent:text})});
    if(!r.ok){console.error('Brevo error',r.status,await r.text());throw Object.assign(Error('We could not send the email. Please try again shortly.'),{status:502});}
    return;
  }
  await mailer().sendMail({from:process.env.SMTP_FROM,to,subject,html,text}); }
function emailLink(pathname,token){const base=(process.env.APP_URL||'').replace(/\/$/,'');if(!base)throw Object.assign(Error('APP_URL is not configured.'),{status:503});return `${base}/account.html?${pathname}=${encodeURIComponent(token)}`;}
async function createEmailToken(userId,type){
  const raw=crypto.randomBytes(32).toString('hex');
  await pool.query('DELETE FROM account_tokens WHERE user_id=$1 AND token_type=$2',[userId,type]);
  await pool.query('INSERT INTO account_tokens(user_id,token_hash,token_type,expires_at) VALUES($1,$2,$3,now()+$4::interval)',[userId,sha256(raw),type,type==='verify'?'24 hours':'1 hour']);
  return raw;
}
app.post('/api/auth/register', run(async (req, res) => {
  const d = z.object({ fullName: z.string().min(2), email: z.string().email(), phone: z.string().min(7), password: z.string().min(10), role: z.enum(['buyer','seller']), state: z.string().min(2), city: z.string().min(2), address: z.string().min(5), accountKind:z.enum(['individual','business']).default('individual'), businessName:z.string().max(180).optional() }).parse(req.body);
  if (d.email.toLowerCase() === (process.env.ADMIN_EMAIL||'').toLowerCase()) return res.status(403).json({ error: 'This email cannot be registered.' });
  // Fail before creating an account if outbound email is not configured.
  mailer(); if(!process.env.APP_URL) return res.status(503).json({error:'APP_URL is not configured.'});
  d.phone=d.phone.replace(/\D/g,'').replace(/^234/,'0');
  const r = await pool.query("INSERT INTO users(full_name,email,phone,password_hash,role,state,city,address,status,account_kind,business_name,email_verified) VALUES($1,$2,$3,$4,$5,$6,$7,$8,'pending',$9,$10,false) RETURNING id,full_name,email,phone,role,status,account_kind,business_name", [d.fullName, d.email.toLowerCase(), d.phone, await hash(d.password), d.role, d.state, d.city, d.address, d.accountKind, d.businessName || null]);
  const raw=await createEmailToken(r.rows[0].id,'verify'); const link=emailLink('verify',raw);
  await sendAccountMail(d.email,'Confirm your GetLiquidate email',`<div style="font-family:Arial;max-width:560px;margin:auto"><h2>Welcome to GetLiquidate, ${d.fullName.replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}!</h2><p>Please confirm your email address to activate email verification on your account.</p><p><a href="${link}" style="display:inline-block;background:#064532;color:#fff;padding:14px 22px;border-radius:8px;text-decoration:none">Verify email address</a></p><p>This link expires in 24 hours. If you did not create this account, ignore this email.</p></div>`,`Confirm your GetLiquidate email: ${link}\nThis link expires in 24 hours.`);
  sendSMS(d.phone, `Welcome to GetLiquidate, ${d.fullName}. Please check your email to verify your account.`);
  res.status(201).json({ user: r.rows[0], message: 'Account created. We have emailed you a verification link. Please verify your email before signing in.' });
}));
app.get('/api/auth/verify-email', run(async(req,res)=>{
  const raw=String(req.query.token||''); if(!/^[a-f0-9]{64}$/.test(raw))return res.status(400).json({error:'This verification link is invalid.'});
  const c=await pool.connect();try{await c.query('BEGIN');const t=(await c.query("SELECT * FROM account_tokens WHERE token_hash=$1 AND token_type='verify' AND expires_at>now() FOR UPDATE",[sha256(raw)])).rows[0];if(!t){await c.query('ROLLBACK');return res.status(400).json({error:'This verification link has expired or was already used. Request a new one.'});}await c.query('UPDATE users SET email_verified=true WHERE id=$1',[t.user_id]);await c.query('DELETE FROM account_tokens WHERE user_id=$1 AND token_type=$2',[t.user_id,'verify']);await c.query('COMMIT');res.json({message:'Your email has been verified. You can now sign in.'});}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
}));
app.post('/api/auth/resend-verification',run(async(req,res)=>{
  const d=z.object({email:z.string().email()}).parse(req.body);const u=(await pool.query('SELECT id,email,full_name,email_verified FROM users WHERE email=$1',[d.email.toLowerCase()])).rows[0];
  if(u&&!u.email_verified&&u.role!=='admin'){const raw=await createEmailToken(u.id,'verify');const link=emailLink('verify',raw);await sendAccountMail(u.email,'Verify your GetLiquidate email',`<p>Hello ${u.full_name},</p><p><a href="${link}">Verify your email address</a></p><p>This link expires in 24 hours.</p>`,`Verify your GetLiquidate email: ${link}`);}
  res.json({message:'If that account exists and needs verification, a new verification email has been sent.'});
}));
app.post('/api/auth/forgot-password',run(async(req,res)=>{
  const d=z.object({email:z.string().email()}).parse(req.body);const u=(await pool.query('SELECT id,email,full_name FROM users WHERE email=$1',[d.email.toLowerCase()])).rows[0];
  if(u){const raw=await createEmailToken(u.id,'reset');const link=emailLink('reset',raw);await sendAccountMail(u.email,'Reset your GetLiquidate password',`<div style="font-family:Arial"><p>Hello ${u.full_name},</p><p>We received a request to reset your password.</p><p><a href="${link}">Reset my password</a></p><p>This link expires in one hour. If you did not request this, ignore this email.</p></div>`,`Reset your GetLiquidate password: ${link}\nThis link expires in one hour.`);}
  res.json({message:'If an account exists for that email, a password reset link has been sent.'});
}));
app.post('/api/auth/reset-password',run(async(req,res)=>{
  const d=z.object({token:z.string().regex(/^[a-f0-9]{64}$/),password:z.string().min(10)}).parse(req.body);const c=await pool.connect();try{await c.query('BEGIN');const t=(await c.query("SELECT * FROM account_tokens WHERE token_hash=$1 AND token_type='reset' AND expires_at>now() FOR UPDATE",[sha256(d.token)])).rows[0];if(!t){await c.query('ROLLBACK');return res.status(400).json({error:'This password reset link has expired or was already used. Request another link.'});}await c.query('UPDATE users SET password_hash=$1 WHERE id=$2',[await hash(d.password),t.user_id]);await c.query('DELETE FROM account_tokens WHERE user_id=$1 AND token_type=$2',[t.user_id,'reset']);await c.query('COMMIT');res.json({message:'Your password has been reset. You can now sign in.'});}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
}));
app.get('/api/config',(req,res)=>res.json({googleClientId:process.env.GOOGLE_CLIENT_ID||null}));
app.post('/api/auth/google',run(async(req,res)=>{
  const {credential}=z.object({credential:z.string().min(20)}).parse(req.body);
  const r=await fetch('https://oauth2.googleapis.com/tokeninfo?id_token='+encodeURIComponent(credential)),g=await r.json();
  if(!r.ok||!process.env.GOOGLE_CLIENT_ID||g.aud!==process.env.GOOGLE_CLIENT_ID||String(g.email_verified)!=='true')return res.status(401).json({error:'Google sign-in failed.'});
  const email=g.email.toLowerCase(),u=(await pool.query('SELECT * FROM users WHERE email=$1',[email])).rows[0];
  if(!u)return res.json({email,name:g.name||''});
  if(u.status==='suspended'||u.role==='admin')return res.status(403).json({error:'Use your password to sign in.'});
  // An unverified account may have been made by someone else: drop its password.
  if(!u.email_verified)await pool.query('UPDATE users SET email_verified=true,password_hash=$1 WHERE id=$2',[await hash(crypto.randomBytes(32).toString('hex')),u.id]);
  res.json({needsPhone:smsOn()&&!u.phone_verified,token:token(u),user:{id:u.id,name:u.full_name,email:u.email,role:u.role,status:u.status}});
}));
const codeHash=(id,c)=>crypto.createHmac('sha256',process.env.JWT_SECRET).update(id+c).digest('hex');
app.post('/api/phone/send',auth,run(async(req,res)=>{
  const id=req.user.id||req.user.sub;
  if(!process.env.TERMII_API_KEY||!process.env.TERMII_SENDER_ID)return res.status(503).json({error:'Phone verification is not available yet.'});
  const code=String(crypto.randomInt(100000,1000000));
  // One code per minute.
  const u=(await pool.query("UPDATE users SET phone_code_hash=$1,phone_code_expires=now()+interval '10 minutes',phone_code_tries=0 WHERE id=$2 AND (phone_code_expires IS NULL OR phone_code_expires<now()+interval '9 minutes') RETURNING phone",[codeHash(id,code),id])).rows[0];
  if(!u)return res.status(429).json({error:'Please wait a minute before asking again.'});
  const to=u.phone.replace(/\D/g,'').replace(/^0/,'234');
  const r=await fetch((process.env.TERMII_BASE_URL||'https://v4.api.termii.com').replace(/\/$/,'')+'/api/sms/send',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({to,from:process.env.TERMII_SENDER_ID,sms:'Your GetLiquidate code is '+code,type:'plain',channel:process.env.TERMII_CHANNEL||'generic',api_key:process.env.TERMII_API_KEY})});
  if(!r.ok)return res.status(502).json({error:'The text could not be sent.'});
  res.json({message:'Code sent.'});
}));
app.post('/api/phone/confirm',auth,run(async(req,res)=>{
  const id=req.user.id||req.user.sub,{code}=z.object({code:z.string().regex(/^\d{6}$/)}).parse(req.body);
  const u=(await pool.query('UPDATE users SET phone_code_tries=phone_code_tries+1 WHERE id=$1 AND phone_code_tries<5 AND phone_code_expires>now() RETURNING phone_code_hash',[id])).rows[0];
  if(!u||u.phone_code_hash!==codeHash(id,code))return res.status(400).json({error:'Wrong or expired code.'});
  await pool.query('UPDATE users SET phone_verified=true,phone_code_hash=NULL WHERE id=$1',[id]);
  res.json({message:'Phone number verified.'});
}));
app.post('/api/auth/login', run(async (req, res) => {
  const d = z.object({ email: z.string().min(5), password: z.string() }).parse(req.body);
  const id=d.email.trim(), digits=id.replace(/\D/g,'');
  const r = id.includes('@') ? await pool.query('SELECT * FROM users WHERE email=$1', [id.toLowerCase()]) : await pool.query("SELECT * FROM users WHERE length($1)>=10 AND right(regexp_replace(phone,'[^0-9]','','g'),10)=right($1,10) AND role<>'admin'", [digits]);
  const u = r.rows.length===1 ? r.rows[0] : null;
  if (!u || !(await compare(d.password, u.password_hash))) return res.status(401).json({ error: 'Invalid email, phone number or password.' });
  if (u.status === 'suspended') return res.status(403).json({ error: 'This account is suspended.' });
  if(u.role!=='admin'&&!u.email_verified)return res.status(403).json({error:'Please verify your email before signing in.',code:'EMAIL_NOT_VERIFIED'});
  res.json({ needsPhone:smsOn()&&!u.phone_verified&&u.role!=='admin', token: token(u), user: { id: u.id, name: u.full_name, email: u.email, role: u.role, status: u.status } });
}));
app.get('/api/me', auth, run(async (req, res) => { const r = await pool.query('SELECT id,full_name,email,phone,role,status,state,city,account_kind,business_name,(paystack_subaccount_code IS NOT NULL) AS direct_payout_enabled FROM users WHERE id=$1', [req.user.sub]); res.json({ user: r.rows[0] }); }));
// Image uploads are stored in PostgreSQL, so they survive Render restarts/deploys.
app.post('/api/uploads/images', auth, verified, run(async(req,res)=>{
 const d=z.object({dataUrl:z.string().min(100).max(6_500_000),fileName:z.string().max(180).optional()}).parse(req.body);
 const count=await pool.query('SELECT count(*)::int n FROM listing_images WHERE owner_id=$1 AND created_at>now()-interval \'1 day\'',[req.user.sub]);
 if(count.rows[0].n>=100) return res.status(429).json({error:'Daily image upload limit reached. Try again tomorrow.'});
 const match=d.dataUrl.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
 if(!match) return res.status(400).json({error:'Upload a JPG, PNG or WebP image.'});
 const bytes=Buffer.from(match[2],'base64');
 if(!bytes.length || bytes.length>4*1024*1024) return res.status(400).json({error:'Each image must be 4MB or smaller.'});
 const expected=match[1]==='image/jpeg'?'ffd8ff':match[1]==='image/png'?'89504e47':'52494646';
 if(bytes.subarray(0,expected.length/2).toString('hex')!==expected) return res.status(400).json({error:'The uploaded file does not match its image type.'});
 const r=await pool.query('INSERT INTO listing_images(owner_id,mime_type,image_data,file_name) VALUES($1,$2,$3,$4) RETURNING id',[req.user.sub,match[1],bytes,d.fileName||null]);
 res.status(201).json({url:`/api/images/${r.rows[0].id}`,id:r.rows[0].id});
}));
app.get('/api/images/:id', run(async(req,res)=>{
 const r=await pool.query('SELECT mime_type,image_data FROM listing_images WHERE id=$1',[req.params.id]);
 if(!r.rows[0]) return res.sendStatus(404);
 res.set('Content-Type',r.rows[0].mime_type).set('Cache-Control','public, max-age=31536000, immutable').send(r.rows[0].image_data);
}));
app.get('/api/item/:id',run(async(req,res)=>{
  const l=(await pool.query("SELECT l.*,u.full_name AS seller_name,(SELECT max(b.amount_kobo) FROM bids b WHERE b.listing_id=l.id) current_bid,(SELECT count(*) FROM bids b WHERE b.listing_id=l.id) bid_count FROM listings l JOIN users u ON u.id=l.seller_id WHERE l.id::text=$1 AND l.status='active'",[req.params.id])).rows[0];
  if(!l)return res.status(404).json({error:'This item is no longer available.'});
  res.json({listing:l});
}));
app.get('/api/listings', run(async (req, res) => {
  const r = await pool.query("SELECT l.*,u.full_name AS seller_name,(SELECT max(b.amount_kobo) FROM bids b WHERE b.listing_id=l.id) current_bid,(SELECT count(*) FROM bids b WHERE b.listing_id=l.id) bid_count FROM listings l JOIN users u ON u.id=l.seller_id WHERE l.status='active' AND ($1='' OR (l.title||' '||l.description) ILIKE '%'||$1||'%') AND ($2='' OR l.category=$2) ORDER BY l.created_at DESC LIMIT 100", [String(req.query.q || ''), String(req.query.category || '')]); res.json({ listings: r.rows });
}));
app.post('/api/listings', auth, verified, run(async (req, res) => {
  if (!['seller','both','admin'].includes(req.user.role)) return res.sendStatus(403);
  const d = z.object({ title:z.string().min(3), category:z.string().min(2), description:z.string().min(20), condition:z.enum(['like_new','very_good','good','fair']), askingPriceKobo:money, minimumPriceKobo:money.optional(), state:z.string().min(2), city:z.string().min(2), images:z.array(z.string().url()).max(10).default([]), saleMode:z.enum(['fixed','offer','auction','hybrid']).default('offer'), auctionEndAt:z.string().datetime().optional(), buyNowPriceKobo:money.optional() }).parse(req.body);
  noContact(d.title+' '+d.description);
  const ship=z.object({shippingFeeKobo:z.number().int().min(0).max(1e12).optional(),shippingDetails:z.string().max(500).optional()}).parse(req.body); noContact(ship.shippingDetails);
  if(['auction','hybrid'].includes(d.saleMode) && (!d.auctionEndAt || new Date(d.auctionEndAt)<=new Date())) return res.status(400).json({error:'Choose a future auction end date and time.'});
  const r = await pool.query("INSERT INTO listings(seller_id,title,category,description,condition,asking_price_kobo,minimum_price_kobo,state,city,images,status,sale_mode,auction_end_at,buy_now_price_kobo) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'pending',$11,$12,$13) RETURNING *", [req.user.sub,d.title,d.category,d.description,d.condition,d.askingPriceKobo,d.minimumPriceKobo||null,d.state,d.city,d.images,d.saleMode,d.auctionEndAt||null,d.buyNowPriceKobo||null]);
  await pool.query('UPDATE listings SET shipping_fee_kobo=$1,shipping_details=$2 WHERE id=$3',[ship.shippingFeeKobo??null,ship.shippingDetails||null,r.rows[0].id]);
  await audit(req.user.sub,'listing_submitted','listing',r.rows[0].id); const owner=(await pool.query('SELECT phone FROM users WHERE id=$1',[req.user.sub])).rows[0]; sendSMS(owner?.phone,`GetLiquidate: your listing '${d.title}' has been submitted for administrator review.`); res.status(201).json({ listing:r.rows[0], message:'Listing submitted for admin review.' });
}));
app.post('/api/listings/:id/offers', auth, verified, run(async (req,res) => {
  const d=z.object({amountKobo:money,message:z.string().max(500).optional()}).parse(req.body); noContact(d.message);
  const l=(await pool.query("SELECT * FROM listings WHERE id=$1 AND status='active'",[req.params.id])).rows[0];
  if(!l)return res.sendStatus(404); if(!['offer','fixed','hybrid'].includes(l.sale_mode))return res.status(400).json({error:'This listing is not accepting offers.'}); if(l.seller_id===req.user.sub)return res.status(400).json({error:'You cannot make an offer on your own listing.'});
  if(d.amountKobo < Number(l.minimum_price_kobo||1))return res.status(400).json({error:'Offer is below the seller minimum.'});
  const r=await pool.query('INSERT INTO offers(listing_id,buyer_id,amount_kobo,message) VALUES($1,$2,$3,$4) RETURNING *',[l.id,req.user.sub,d.amountKobo,d.message||null]); await audit(req.user.sub,'offer_submitted','offer',r.rows[0].id); res.status(201).json({offer:r.rows[0]});
}));
// Live auction discovery and bidding. Bids are recorded atomically against the current top bid.
app.get('/api/auctions',run(async(req,res)=>{
 const r=await pool.query("SELECT l.*,u.full_name seller_name,(SELECT max(b.amount_kobo) FROM bids b WHERE b.listing_id=l.id) current_bid,(SELECT count(*) FROM bids b WHERE b.listing_id=l.id) bid_count FROM listings l JOIN users u ON u.id=l.seller_id WHERE l.status='active' AND l.sale_mode IN('auction','hybrid') AND l.auction_end_at>now() ORDER BY l.auction_end_at ASC LIMIT 100");res.json({auctions:r.rows});
}));
app.get('/api/listings/:id/bids',run(async(req,res)=>{const r=await pool.query('SELECT b.amount_kobo,b.created_at,u.full_name bidder_name FROM bids b JOIN users u ON u.id=b.bidder_id WHERE b.listing_id=$1 ORDER BY b.amount_kobo DESC,b.created_at ASC LIMIT 30',[req.params.id]);res.json({bids:r.rows});}));
app.post('/api/listings/:id/bids',auth,verified,run(async(req,res)=>{
 const d=z.object({amountKobo:money}).parse(req.body);const c=await pool.connect();try{await c.query('BEGIN');const l=(await c.query("SELECT * FROM listings WHERE id=$1 AND status='active' AND sale_mode IN('auction','hybrid') FOR UPDATE",[req.params.id])).rows[0];if(!l)throw Object.assign(Error('Auction not found.'),{status:404});if(!l.auction_end_at||new Date(l.auction_end_at)<=new Date())throw Object.assign(Error('This auction has ended.'),{status:409});if(l.seller_id===req.user.sub)throw Object.assign(Error('You cannot bid on your own listing.'),{status:400});const top=(await c.query('SELECT max(amount_kobo) n FROM bids WHERE listing_id=$1',[l.id])).rows[0].n;const floor=top?Number(top)+10000:Number(l.asking_price_kobo);if(d.amountKobo<floor)throw Object.assign(Error('Your bid must be at least '+Math.ceil(floor/100)+' naira.'),{status:400});const b=await c.query('INSERT INTO bids(listing_id,bidder_id,amount_kobo) VALUES($1,$2,$3) RETURNING *',[l.id,req.user.sub,d.amountKobo]);await c.query('COMMIT');res.status(201).json({bid:b.rows[0],message:'Your bid has been recorded.'});}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
}));
// Buy-now creates a normal order record; payment is only available when a live provider key is configured.
app.post('/api/listings/:id/buy-now',auth,verified,run(async(req,res)=>{
 const c=await pool.connect(); try { await c.query('BEGIN');
 const l=(await c.query("SELECT l.*,u.account_kind FROM listings l JOIN users u ON u.id=l.seller_id WHERE l.id=$1 AND l.status='active' FOR UPDATE OF l",[req.params.id])).rows[0];
 if(!l)throw Object.assign(Error('Listing not found.'),{status:404}); if(!['fixed','hybrid'].includes(l.sale_mode))throw Object.assign(Error('This listing is not available for Buy Now.'),{status:400}); if(l.seller_id===req.user.sub)throw Object.assign(Error('You cannot buy your own listing.'),{status:400});
 const amount=Number(l.buy_now_price_kobo||l.asking_price_kobo); const rate=commissionRate(); const fee=Math.round(amount*rate/100); const mode=paymentModeFor(amount,l.account_kind);
 if(mode==='escrow')throw Object.assign(Error('This item needs protected payment, which is not available yet.'),{status:400});
 const offer=(await c.query("INSERT INTO offers(listing_id,buyer_id,amount_kobo,message,status) VALUES($1,$2,$3,'Buy Now purchase','accepted') RETURNING id",[l.id,req.user.sub,amount])).rows[0];
 const order=(await c.query("INSERT INTO orders(listing_id,offer_id,buyer_id,seller_id,item_amount_kobo,commission_kobo,total_amount_kobo,payment_mode,commission_rate_percent,seller_net_kobo) VALUES($1,$2,$3,$4,$5,$6,$5,$7,$8,$5-$6) RETURNING *",[l.id,offer.id,req.user.sub,l.seller_id,amount,fee,mode,rate])).rows[0];
 await c.query("UPDATE listings SET status='sold' WHERE id=$1",[l.id]); await c.query('COMMIT'); res.status(201).json({order,message: mode==='escrow'?'Order created. Protected escrow payment will be available when the approved escrow provider is connected.':'Order created. Continue to secure platform checkout to complete payment.',paymentMode:mode});
 } catch(e){await c.query('ROLLBACK');throw e;} finally{c.release();}
}));
app.post('/api/business/enquiries',auth,verified,run(async(req,res)=>{const d=z.object({organisation:z.string().min(2),contactName:z.string().min(2),email:z.string().email(),phone:z.string().min(7),assetSummary:z.string().min(20),estimatedValueKobo:money.optional(),quantity:z.number().int().positive().max(100000).default(1),state:z.string().min(2)}).parse(req.body);const r=await pool.query('INSERT INTO business_enquiries(user_id,organisation,contact_name,email,phone,asset_summary,estimated_value_kobo,quantity,state) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *',[req.user.sub,d.organisation,d.contactName,d.email,d.phone,d.assetSummary,d.estimatedValueKobo||null,d.quantity,d.state]);res.status(201).json({enquiry:r.rows[0],message:'Business liquidation enquiry received.'});}));
app.get('/api/me/bids',auth,run(async(req,res)=>{const r=await pool.query('SELECT b.*,l.title,l.status listing_status,l.auction_end_at FROM bids b JOIN listings l ON l.id=b.listing_id WHERE b.bidder_id=$1 ORDER BY b.created_at DESC',[req.user.sub]);res.json({bids:r.rows});}));
app.get('/api/me/listings',auth,run(async(req,res)=>{const r=await pool.query('SELECT * FROM listings WHERE seller_id=$1 ORDER BY created_at DESC',[req.user.sub]);res.json({listings:r.rows});}));
app.get('/api/me/offers',auth,run(async(req,res)=>{const r=await pool.query('SELECT o.*,l.title,l.seller_id,l.asking_price_kobo FROM offers o JOIN listings l ON l.id=o.listing_id WHERE o.buyer_id=$1 OR l.seller_id=$1 ORDER BY o.created_at DESC',[req.user.sub]);res.json({offers:r.rows});}));
app.post('/api/offers/:id/accept',auth,verified,run(async(req,res)=>{
 const c=await pool.connect(); try { await c.query('BEGIN'); const o=(await c.query('SELECT o.*,l.seller_id,l.status listing_status,l.sale_mode,u.account_kind FROM offers o JOIN listings l ON l.id=o.listing_id JOIN users u ON u.id=l.seller_id WHERE o.id=$1 FOR UPDATE OF o,l',[req.params.id])).rows[0];
 if(!o)throw Object.assign(Error('Offer not found'),{status:404}); if(o.seller_id!==req.user.sub)throw Object.assign(Error('Only the seller can accept this offer.'),{status:403}); if(o.status!=='pending'||o.listing_status!=='active')throw Object.assign(Error('Offer is no longer available.'),{status:409});
 await c.query("UPDATE offers SET status='rejected' WHERE listing_id=$1 AND id<>$2 AND status='pending'",[o.listing_id,o.id]); await c.query("UPDATE offers SET status='accepted' WHERE id=$1",[o.id]);
 const amount=Number(o.amount_kobo),rate=commissionRate(),fee=Math.round(amount*rate/100),mode=paymentModeFor(amount,o.account_kind);
 const r=await c.query("INSERT INTO orders(listing_id,offer_id,buyer_id,seller_id,item_amount_kobo,commission_kobo,total_amount_kobo,payment_mode,commission_rate_percent,seller_net_kobo) VALUES($1,$2,$3,$4,$5,$6,$5,$7,$8,$5-$6) RETURNING *",[o.listing_id,o.id,o.buyer_id,o.seller_id,amount,fee,mode,rate]);
 await c.query("UPDATE listings SET status='sold' WHERE id=$1",[o.listing_id]); await c.query('COMMIT'); res.status(201).json({order:r.rows[0],paymentMode:mode,message:mode==='escrow'?'Offer accepted. Protected escrow checkout will be enabled after the authorised provider is connected.':'Offer accepted. Buyer can now pay through GetLiquidate checkout.'});
 } catch(e){await c.query('ROLLBACK');throw e;} finally{c.release();}
}));
app.post('/api/orders/:id/pay',auth,verified,run(async(req,res)=>{
 const order=(await pool.query("SELECT o.*,b.email buyer_email,s.paystack_subaccount_code FROM orders o JOIN users b ON b.id=o.buyer_id JOIN users s ON s.id=o.seller_id WHERE o.id=$1 AND o.buyer_id=$2",[req.params.id,req.user.sub])).rows[0];
 if(!order)return res.sendStatus(404); if(order.status!=='awaiting_payment')return res.status(409).json({error:'This order is not awaiting payment.'});
 if(order.payment_mode==='escrow')return res.status(503).json({error:'This transaction requires protected escrow. GetLiquidate has not activated an authorised escrow partner yet, so do not send money directly to the seller.'});
 if(!order.paystack_subaccount_code)return res.status(409).json({error:'This seller is not yet enabled for platform split settlement. Please choose another listing or contact support.'});
 if(order.payment_reference && order.payment_authorization_url) return res.json({authorizationUrl:order.payment_authorization_url,reference:order.payment_reference,paymentMode:'direct_split',message:'Continue your existing checkout.'});
 if(order.payment_reference) return res.status(409).json({error:'A payment attempt is already being prepared or checked. Refresh your order in a moment.'});
 const reference='GLD-'+order.id.replaceAll('-','').slice(0,20)+'-'+crypto.randomBytes(4).toString('hex');
 const claimed=await pool.query("UPDATE orders SET payment_reference=$1,updated_at=now() WHERE id=$2 AND status='awaiting_payment' AND payment_reference IS NULL RETURNING id",[reference,order.id]); if(!claimed.rows[0]) return res.status(409).json({error:'A checkout has already been started for this order. Refresh your dashboard.'});
 const callback=process.env.PAYSTACK_CALLBACK_URL || `${req.protocol}://${req.get('host')}/payment-return.html`;
 try { const data=await paystackRequest('/transaction/initialize',{email:order.buyer_email,amount:Number(order.item_amount_kobo),currency:'NGN',reference,subaccount:order.paystack_subaccount_code,transaction_charge:Number(order.commission_kobo),bearer:'account',callback_url:callback,metadata:{order_id:order.id,platform:'GetLiquidate',payment_mode:'direct_split'}}); await pool.query('UPDATE orders SET payment_authorization_url=$1 WHERE id=$2 AND payment_reference=$3',[data.authorization_url,order.id,reference]); res.json({authorizationUrl:data.authorization_url,reference:data.reference,paymentMode:'direct_split',message:'Continue to Paystack. The seller and GetLiquidate commission are split at settlement.'}); }
 catch(e){await pool.query("UPDATE orders SET payment_reference=NULL,payment_authorization_url=NULL WHERE id=$1 AND status='awaiting_payment'",[order.id]);throw e;}
}));
app.get('/api/payments/verify/:reference',auth,verified,run(async(req,res)=>{
 const order=(await pool.query('SELECT id,buyer_id,payment_mode FROM orders WHERE payment_reference=$1',[req.params.reference])).rows[0]; if(!order||order.buyer_id!==req.user.sub)return res.sendStatus(404);
 const verifiedPayment=await paystackRequest('/transaction/verify/'+encodeURIComponent(req.params.reference),null,'GET');
 if(verifiedPayment.status!=='success')return res.status(409).json({error:'Payment has not been confirmed by the payment provider.'});
 const result=await recordPaystackSuccess(req.params.reference,verifiedPayment); if(result==='refund_needed')return res.status(409).json({error:'Your payment arrived after this order was cancelled and the item is no longer available. Please contact support for a refund.'}); res.json({ok:true,message:'Payment verified.',orderId:order.id});
}));
app.post('/api/payments/paystack/webhook',run(async(req,res)=>{
 if(!process.env.PAYSTACK_SECRET_KEY) return res.sendStatus(503); const sig=String(req.headers['x-paystack-signature']||''); const raw=req.rawBody||Buffer.from(''); const expected=crypto.createHmac('sha512',process.env.PAYSTACK_SECRET_KEY||'').update(raw).digest('hex');
 if(!sig||sig.length!==expected.length||!crypto.timingSafeEqual(Buffer.from(sig),Buffer.from(expected)))return res.sendStatus(401);
 const event=JSON.parse(raw.toString()||'{}'); if(event.event==='charge.success' && event.data?.reference) { const v=await paystackRequest('/transaction/verify/'+encodeURIComponent(event.data.reference),null,'GET'); if(v.status==='success') await recordPaystackSuccess(event.data.reference,v); } res.sendStatus(200);
}));
app.post('/api/orders/:id/dispatch',auth,verified,run(async(req,res)=>{const d=z.object({courierName:z.string().min(2),trackingNumber:z.string().min(3)}).parse(req.body);const r=await pool.query("UPDATE orders SET status='dispatched',courier_name=$1,tracking_number=$2,updated_at=now() WHERE id=$3 AND seller_id=$4 AND status IN('payment_secured','direct_paid') RETURNING *",[d.courierName,d.trackingNumber,req.params.id,req.user.sub]);if(!r.rows[0])return res.sendStatus(409);res.json({order:r.rows[0]});}));
app.post('/api/orders/:id/confirm-delivery',auth,verified,run(async(req,res)=>{const r=await pool.query("UPDATE orders SET status=CASE WHEN payment_mode='escrow' THEN 'release_pending' ELSE 'delivered' END,buyer_confirmed_at=now(),updated_at=now() WHERE id=$1 AND buyer_id=$2 AND status='dispatched' RETURNING *",[req.params.id,req.user.sub]);if(!r.rows[0])return res.sendStatus(409);res.json({order:r.rows[0],message:r.rows[0].payment_mode==='escrow'?'Delivery confirmation recorded. Escrow release will be requested when the authorised provider is connected.':'Delivery confirmation recorded. This direct split payment is settled by the payment provider, not held in escrow.'});}));
app.post('/api/orders/:id/disputes',auth,verified,run(async(req,res)=>{const d=z.object({reason:z.string().min(3),details:z.string().min(20)}).parse(req.body);const o=(await pool.query('SELECT * FROM orders WHERE id=$1 AND (buyer_id=$2 OR seller_id=$2)',[req.params.id,req.user.sub])).rows[0];if(!o||!['payment_secured','direct_paid','dispatched','release_pending','delivered'].includes(o.status))return res.status(409).json({error:'This order cannot be disputed.'});const r=await pool.query('INSERT INTO disputes(order_id,opened_by,reason,details) VALUES($1,$2,$3,$4) RETURNING *',[o.id,req.user.sub,d.reason,d.details]);await pool.query("UPDATE orders SET status='disputed' WHERE id=$1",[o.id]);res.status(201).json({dispute:r.rows[0]});}));
app.get('/api/me/orders',auth,run(async(req,res)=>{const r=await pool.query("SELECT o.*,CASE WHEN p THEN b.full_name END buyer_name,CASE WHEN p THEN b.phone END buyer_phone,CASE WHEN p THEN concat_ws(', ',b.address,b.city,b.state) END buyer_address FROM orders o JOIN users b ON b.id=o.buyer_id CROSS JOIN LATERAL (SELECT o.seller_id=$1 AND o.status IN('payment_secured','direct_paid','dispatched') p) x WHERE o.buyer_id=$1 OR o.seller_id=$1 ORDER BY o.created_at DESC",[req.user.sub]);res.json({orders:r.rows});}));
app.patch('/api/admin/users/:id/payment-profile',auth,admin,run(async(req,res)=>{
 const d=z.object({subaccountCode:z.string().regex(/^ACCT_[A-Za-z0-9]+$/)}).parse(req.body);
 const user=(await pool.query("SELECT id,account_kind FROM users WHERE id=$1 AND role IN('seller','both')",[req.params.id])).rows[0]; if(!user)return res.status(404).json({error:'Seller account not found.'});
 const remote=await paystackRequest('/subaccount/'+encodeURIComponent(d.subaccountCode),null,'GET'); if(remote.currency!=='NGN'||remote.active!==true)return res.status(400).json({error:'The Paystack subaccount must be active and configured for NGN.'});
 const r=await pool.query('UPDATE users SET paystack_subaccount_code=$1 WHERE id=$2 RETURNING id,full_name,email,paystack_subaccount_code',[d.subaccountCode,user.id]); await audit(req.user.sub,'seller_split_account_linked','user',user.id,{subaccountCode:d.subaccountCode}); res.json({user:r.rows[0],message:'Seller split-settlement account linked.'});
}));
app.get('/api/admin/finance',auth,admin,run(async(req,res)=>{
 const summary=(await pool.query("SELECT COALESCE((SELECT sum(gross_sale_kobo) FROM commission_ledger WHERE status='earned'),0) gross_sales_kobo,COALESCE((SELECT sum(commission_kobo) FROM commission_ledger WHERE status='earned'),0) gross_commission_kobo,COALESCE((SELECT sum(gateway_fee_kobo) FROM commission_ledger WHERE status='earned'),0) gateway_fees_kobo,COALESCE((SELECT sum(net_commission_kobo) FROM commission_ledger WHERE status='earned'),0) net_commission_kobo,(SELECT count(*) FROM orders WHERE status='awaiting_payment') awaiting_payment,(SELECT count(*) FROM orders WHERE payment_mode='escrow' AND status IN('awaiting_payment','payment_secured','dispatched','release_pending','disputed')) escrow_orders")).rows[0];
 const recent=(await pool.query("SELECT cl.*,o.status order_status,l.title,s.full_name seller_name,b.full_name buyer_name FROM commission_ledger cl JOIN orders o ON o.id=cl.order_id JOIN listings l ON l.id=o.listing_id JOIN users s ON s.id=cl.seller_id JOIN users b ON b.id=cl.buyer_id ORDER BY cl.created_at DESC LIMIT 100")).rows;
 const sellers=(await pool.query("SELECT id,full_name,email,account_kind,paystack_subaccount_code FROM users WHERE role IN('seller','both') ORDER BY created_at DESC LIMIT 200")).rows; res.json({summary,recent,sellers});
}));
app.get('/api/admin/overview',auth,admin,run(async(req,res)=>{const r=await pool.query("SELECT (SELECT count(*) FROM users) users,(SELECT count(*) FROM listings WHERE status='pending') pending_listings,(SELECT count(*) FROM disputes WHERE status IN('open','under_review')) open_disputes,(SELECT count(*) FROM orders WHERE status IN('payment_secured','disputed','release_pending')) active_orders");res.json(r.rows[0]);}));
app.get('/api/admin/users',auth,admin,run(async(req,res)=>{const r=await pool.query('SELECT id,full_name,email,phone,role,status,created_at FROM users ORDER BY created_at DESC LIMIT 200');res.json({users:r.rows});}));
app.patch('/api/admin/users/:id/verify',auth,admin,run(async(req,res)=>{const r=await pool.query("UPDATE users SET status='verified' WHERE id=$1 RETURNING id,status",[req.params.id]);if(!r.rows[0])return res.sendStatus(404);res.json({user:r.rows[0]});}));
app.get('/api/admin/listings',auth,admin,run(async(req,res)=>{const r=await pool.query("SELECT l.*,u.full_name seller_name,u.email seller_email,u.phone seller_phone FROM listings l JOIN users u ON u.id=l.seller_id WHERE l.status='pending' ORDER BY l.created_at");res.json({listings:r.rows});}));
app.patch('/api/admin/listings/:id/moderate',auth,admin,run(async(req,res)=>{const d=z.object({decision:z.enum(['active','rejected'])}).parse(req.body);const r=await pool.query("UPDATE listings SET status=$1 WHERE id=$2 AND status='pending' RETURNING *",[d.decision,req.params.id]);if(!r.rows[0])return res.sendStatus(409);res.json({listing:r.rows[0]});}));
app.get('/api/admin/business-enquiries',auth,admin,run(async(req,res)=>{const r=await pool.query('SELECT e.*,u.full_name account_name FROM business_enquiries e JOIN users u ON u.id=e.user_id ORDER BY e.created_at DESC LIMIT 200');res.json({enquiries:r.rows});}));
app.patch('/api/admin/business-enquiries/:id',auth,admin,run(async(req,res)=>{const d=z.object({status:z.enum(['contacted','reviewing','closed'])}).parse(req.body);const r=await pool.query('UPDATE business_enquiries SET status=$1 WHERE id=$2 RETURNING *',[d.status,req.params.id]);if(!r.rows[0])return res.sendStatus(404);res.json({enquiry:r.rows[0]});}));
app.post('/api/admin/auctions/:id/close',auth,admin,run(async(req,res)=>{const c=await pool.connect();try{await c.query('BEGIN');const l=(await c.query("SELECT * FROM listings WHERE id=$1 AND status='active' AND sale_mode IN('auction','hybrid') FOR UPDATE",[req.params.id])).rows[0];if(!l)throw Object.assign(Error('Active auction not found.'),{status:404});const bid=(await c.query('SELECT * FROM bids WHERE listing_id=$1 ORDER BY amount_kobo DESC,created_at ASC LIMIT 1',[l.id])).rows[0];if(!bid){await c.query("UPDATE listings SET status='removed' WHERE id=$1",[l.id]);await c.query('COMMIT');return res.json({message:'Auction closed without bids.'});}const offer=(await c.query("INSERT INTO offers(listing_id,buyer_id,amount_kobo,message,status) VALUES($1,$2,$3,'Winning auction bid','accepted') RETURNING id",[l.id,bid.bidder_id,bid.amount_kobo])).rows[0];const rate=commissionRate(),fee=Math.round(Number(bid.amount_kobo)*rate/100);const order=(await c.query("INSERT INTO orders(listing_id,offer_id,buyer_id,seller_id,item_amount_kobo,commission_kobo,total_amount_kobo,payment_mode,commission_rate_percent,seller_net_kobo) VALUES($1,$2,$3,$4,$5,$6,$5,'escrow',$7,$5-$6) RETURNING *",[l.id,offer.id,bid.bidder_id,l.seller_id,bid.amount_kobo,fee,rate])).rows[0];await c.query("UPDATE listings SET status='sold' WHERE id=$1",[l.id]);await c.query('COMMIT');res.json({message:'Winning bid converted to an order.',order});}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}}));
app.get('/api/admin/ended-auctions',auth,admin,run(async(req,res)=>{
  const r=await pool.query("SELECT id,title FROM listings WHERE status='active' AND auction_end_at<now() ORDER BY auction_end_at LIMIT 100");
  res.json({listings:r.rows});
}));
app.get('/api/admin/disputes',auth,admin,run(async(req,res)=>{const r=await pool.query("SELECT * FROM disputes WHERE status IN('open','under_review') ORDER BY created_at");res.json({disputes:r.rows});}));

app.use(express.static(path.join(__dirname, '../public')));
app.get('*',(req,res)=>res.sendFile(path.join(__dirname,'../public/index.html')));
app.use((err,req,res,next)=>{if(err instanceof z.ZodError)return res.status(400).json({error:'Please check the information entered.',details:err.issues});if(err.code==='23505')return res.status(409).json({error:'An account with that email or phone number already exists.'});console.error(err);res.status(err.status||500).json({error:err.status?err.message:'Unexpected server error. Please try again.'});});

async function start(){
 const schema=await fs.readFile(path.join(__dirname,'../sql/schema.sql'),'utf8'); await pool.query(schema);
 const {ADMIN_EMAIL:e,ADMIN_PASSWORD:p}=process.env;
 if(e&&p&&p.length>=12) await pool.query("INSERT INTO users(full_name,email,phone,password_hash,role,state,city,address,status) VALUES('Administrator',$1,'admin:'||$1::text,$2,'admin','-','-','-','verified') ON CONFLICT(email) DO UPDATE SET role='admin',status='verified'",[e.toLowerCase(),await hash(p)]);
 await expire(); setInterval(()=>expire().catch(console.error),60000);
 releaseAbandoned().catch(console.error); setInterval(()=>releaseAbandoned().catch(console.error),10*60000);
 const port=process.env.PORT||4000; app.listen(port,'0.0.0.0',()=>console.log(`GetLiquidate running on ${port}`));
}
start().catch(err=>{console.error('Startup failed:',err);process.exit(1);});
