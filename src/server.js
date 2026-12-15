import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import crypto from 'node:crypto';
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
app.use(express.json({ limit: '1mb', verify: (req, res, buf) => { req.rawBody = Buffer.from(buf); } }));
app.use('/api', rateLimit({ windowMs: 15 * 60 * 1000, limit: 150, standardHeaders: true, legacyHeaders: false }));
const run = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const money = z.number().int().positive().max(100000000000);
const audit = (actor, action, type, id, metadata = {}) => pool.query('INSERT INTO audit_logs(actor_id,action,entity_type,entity_id,metadata) VALUES($1,$2,$3,$4,$5)', [actor, action, type, id, metadata]);

app.get('/api/health', run(async (req, res) => { await pool.query('SELECT 1'); res.json({ ok: true, name: 'GetLiquidate API', database: 'connected' }); }));
app.post('/api/auth/register', run(async (req, res) => {
  const d = z.object({ fullName: z.string().min(2), email: z.string().email(), phone: z.string().min(7), password: z.string().min(10), role: z.enum(['buyer','seller','both']), state: z.string().min(2), city: z.string().min(2), address: z.string().min(5) }).parse(req.body);
  const isAdmin = Boolean(process.env.ADMIN_EMAIL) && d.email.toLowerCase() === process.env.ADMIN_EMAIL.toLowerCase();
  const r = await pool.query("INSERT INTO users(full_name,email,phone,password_hash,role,state,city,address,status) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id,full_name,email,phone,role,status", [d.fullName, d.email.toLowerCase(), d.phone, await hash(d.password), isAdmin ? 'admin' : d.role, d.state, d.city, d.address, isAdmin ? 'verified' : 'pending']);
  res.status(201).json({ user: r.rows[0], message: 'Account created. Your account must be verified by the marketplace administrator before trading.' });
}));
app.post('/api/auth/login', run(async (req, res) => {
  const d = z.object({ email: z.string().email(), password: z.string() }).parse(req.body);
  const r = await pool.query('SELECT * FROM users WHERE email=$1', [d.email.toLowerCase()]); const u = r.rows[0];
  if (!u || !(await compare(d.password, u.password_hash))) return res.status(401).json({ error: 'Invalid email or password.' });
  if (u.status === 'suspended') return res.status(403).json({ error: 'This account is suspended.' });
  res.json({ token: token(u), user: { id: u.id, name: u.full_name, email: u.email, role: u.role, status: u.status } });
}));
app.get('/api/me', auth, run(async (req, res) => { const r = await pool.query('SELECT id,full_name,email,phone,role,status,state,city FROM users WHERE id=$1', [req.user.sub]); res.json({ user: r.rows[0] }); }));
app.get('/api/listings', run(async (req, res) => {
  const r = await pool.query("SELECT l.id,l.title,l.category,l.description,l.condition,l.asking_price_kobo,l.state,l.city,l.images,l.created_at,u.full_name AS seller_name FROM listings l JOIN users u ON u.id=l.seller_id WHERE l.status='active' AND ($1='' OR (l.title||' '||l.description) ILIKE '%'||$1||'%') AND ($2='' OR l.category=$2) ORDER BY l.created_at DESC LIMIT 100", [String(req.query.q || ''), String(req.query.category || '')]); res.json({ listings: r.rows });
}));
app.post('/api/listings', auth, verified, run(async (req, res) => {
  if (!['seller','both','admin'].includes(req.user.role)) return res.sendStatus(403);
  const d = z.object({ title:z.string().min(3), category:z.string().min(2), description:z.string().min(20), condition:z.enum(['like_new','very_good','good','fair']), askingPriceKobo:money, minimumPriceKobo:money.optional(), state:z.string().min(2), city:z.string().min(2), images:z.array(z.string().url()).max(8).default([]) }).parse(req.body);
  const r = await pool.query("INSERT INTO listings(seller_id,title,category,description,condition,asking_price_kobo,minimum_price_kobo,state,city,images,status) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'pending') RETURNING *", [req.user.sub,d.title,d.category,d.description,d.condition,d.askingPriceKobo,d.minimumPriceKobo||null,d.state,d.city,d.images]);
  await audit(req.user.sub,'listing_submitted','listing',r.rows[0].id); res.status(201).json({ listing:r.rows[0], message:'Listing submitted for admin review.' });
}));
app.post('/api/listings/:id/offers', auth, verified, run(async (req,res) => {
  if (!['buyer','both','admin'].includes(req.user.role)) return res.sendStatus(403);
  const d=z.object({amountKobo:money,message:z.string().max(500).optional()}).parse(req.body);
  const l=(await pool.query("SELECT * FROM listings WHERE id=$1 AND status='active'",[req.params.id])).rows[0];
  if(!l)return res.sendStatus(404); if(l.seller_id===req.user.sub)return res.status(400).json({error:'You cannot make an offer on your own listing.'});
  if(d.amountKobo < Number(l.minimum_price_kobo||1))return res.status(400).json({error:'Offer is below the seller minimum.'});
  const r=await pool.query('INSERT INTO offers(listing_id,buyer_id,amount_kobo,message) VALUES($1,$2,$3,$4) RETURNING *',[l.id,req.user.sub,d.amountKobo,d.message||null]); await audit(req.user.sub,'offer_submitted','offer',r.rows[0].id); res.status(201).json({offer:r.rows[0]});
}));
app.get('/api/me/listings',auth,run(async(req,res)=>{const r=await pool.query('SELECT * FROM listings WHERE seller_id=$1 ORDER BY created_at DESC',[req.user.sub]);res.json({listings:r.rows});}));
app.get('/api/me/offers',auth,run(async(req,res)=>{const r=await pool.query('SELECT o.*,l.title,l.seller_id,l.asking_price_kobo FROM offers o JOIN listings l ON l.id=o.listing_id WHERE o.buyer_id=$1 OR l.seller_id=$1 ORDER BY o.created_at DESC',[req.user.sub]);res.json({offers:r.rows});}));
app.post('/api/offers/:id/accept',auth,verified,run(async(req,res)=>{
 const c=await pool.connect(); try { await c.query('BEGIN'); const o=(await c.query('SELECT o.*,l.seller_id,l.status listing_status FROM offers o JOIN listings l ON l.id=o.listing_id WHERE o.id=$1 FOR UPDATE OF o,l',[req.params.id])).rows[0];
 if(!o)throw Object.assign(Error('Offer not found'),{status:404}); if(o.seller_id!==req.user.sub)throw Object.assign(Error('Only the seller can accept this offer.'),{status:403}); if(o.status!=='pending'||o.listing_status!=='active')throw Object.assign(Error('Offer is no longer available.'),{status:409});
 await c.query("UPDATE offers SET status='rejected' WHERE listing_id=$1 AND id<>$2 AND status='pending'",[o.listing_id,o.id]); await c.query("UPDATE offers SET status='accepted' WHERE id=$1",[o.id]); const fee=Math.round(Number(o.amount_kobo)*Number(process.env.PLATFORM_COMMISSION_PERCENT||5)/100);
 const r=await c.query("INSERT INTO orders(listing_id,offer_id,buyer_id,seller_id,item_amount_kobo,commission_kobo,total_amount_kobo) VALUES($1,$2,$3,$4,$5,$6,$5+$6) RETURNING *",[o.listing_id,o.id,o.buyer_id,o.seller_id,o.amount_kobo,fee]); await c.query("UPDATE listings SET status='sold' WHERE id=$1",[o.listing_id]); await c.query('COMMIT'); res.status(201).json({order:r.rows[0]});
 } catch(e){await c.query('ROLLBACK');throw e;} finally{c.release();}
}));
app.post('/api/orders/:id/pay',auth,verified,run(async(req,res)=>{
 const o=(await pool.query('SELECT o.*,u.email FROM orders o JOIN users u ON u.id=o.buyer_id WHERE o.id=$1',[req.params.id])).rows[0]; if(!o||o.buyer_id!==req.user.sub)return res.sendStatus(404); if(o.status!=='awaiting_payment')return res.sendStatus(409);
 if(!process.env.PAYSTACK_SECRET_KEY)return res.status(503).json({error:'Paystack test key has not been configured.'}); const ref='GL-'+crypto.randomUUID();
 const response=await fetch('https://api.paystack.co/transaction/initialize',{method:'POST',headers:{Authorization:'Bearer '+process.env.PAYSTACK_SECRET_KEY,'Content-Type':'application/json'},body:JSON.stringify({email:o.email,amount:Number(o.total_amount_kobo),currency:'NGN',reference:ref,callback_url:process.env.PAYSTACK_CALLBACK_URL,metadata:{order_id:o.id}})}); const p=await response.json(); if(!response.ok||!p.status)throw Error(p.message||'Payment initialization failed'); await pool.query('UPDATE orders SET payment_reference=$1 WHERE id=$2',[ref,o.id]); res.json({authorizationUrl:p.data.authorization_url,reference:ref});
}));
app.post('/api/payments/paystack/webhook',run(async(req,res)=>{
 const sig=String(req.headers['x-paystack-signature']||''); const raw=req.rawBody||Buffer.from(''); const expected=crypto.createHmac('sha512',process.env.PAYSTACK_SECRET_KEY||'').update(raw).digest('hex');
 if(!sig||sig.length!==expected.length||!crypto.timingSafeEqual(Buffer.from(sig),Buffer.from(expected)))return res.sendStatus(401);
 const event=JSON.parse(raw.toString()||'{}'); if(event.event==='charge.success') { const v=await fetch('https://api.paystack.co/transaction/verify/'+encodeURIComponent(event.data.reference),{headers:{Authorization:'Bearer '+process.env.PAYSTACK_SECRET_KEY}}).then(x=>x.json()); if(v.status&&v.data.status==='success') { const o=(await pool.query('SELECT * FROM orders WHERE payment_reference=$1',[event.data.reference])).rows[0]; if(o&&o.status==='awaiting_payment'&&Number(v.data.amount)===Number(o.total_amount_kobo)) { await pool.query("UPDATE orders SET status='payment_secured',provider_reference=$1,updated_at=now() WHERE id=$2",[String(v.data.id),o.id]); await pool.query("INSERT INTO payment_events(order_id,provider,event_type,provider_event_id,payload) VALUES($1,'paystack','charge.success',$2,$3) ON CONFLICT(provider_event_id) DO NOTHING",[o.id,String(v.data.id),event]); } } } res.sendStatus(200);
}));
app.post('/api/orders/:id/dispatch',auth,verified,run(async(req,res)=>{const d=z.object({courierName:z.string().min(2),trackingNumber:z.string().min(3)}).parse(req.body);const r=await pool.query("UPDATE orders SET status='dispatched',courier_name=$1,tracking_number=$2,updated_at=now() WHERE id=$3 AND seller_id=$4 AND status='payment_secured' RETURNING *",[d.courierName,d.trackingNumber,req.params.id,req.user.sub]);if(!r.rows[0])return res.sendStatus(409);res.json({order:r.rows[0]});}));
app.post('/api/orders/:id/confirm-delivery',auth,verified,run(async(req,res)=>{const r=await pool.query("UPDATE orders SET status='release_pending',buyer_confirmed_at=now(),updated_at=now() WHERE id=$1 AND buyer_id=$2 AND status='dispatched' RETURNING *",[req.params.id,req.user.sub]);if(!r.rows[0])return res.sendStatus(409);res.json({order:r.rows[0],message:'Delivery confirmation recorded. Payout remains pending escrow-provider integration.'});}));
app.post('/api/orders/:id/disputes',auth,verified,run(async(req,res)=>{const d=z.object({reason:z.string().min(3),details:z.string().min(20)}).parse(req.body);const o=(await pool.query('SELECT * FROM orders WHERE id=$1 AND (buyer_id=$2 OR seller_id=$2)',[req.params.id,req.user.sub])).rows[0];if(!o||!['payment_secured','dispatched','release_pending'].includes(o.status))return res.status(409).json({error:'This order cannot be disputed.'});const r=await pool.query('INSERT INTO disputes(order_id,opened_by,reason,details) VALUES($1,$2,$3,$4) RETURNING *',[o.id,req.user.sub,d.reason,d.details]);await pool.query("UPDATE orders SET status='disputed' WHERE id=$1",[o.id]);res.status(201).json({dispute:r.rows[0]});}));
app.get('/api/me/orders',auth,run(async(req,res)=>{const r=await pool.query('SELECT * FROM orders WHERE buyer_id=$1 OR seller_id=$1 ORDER BY created_at DESC',[req.user.sub]);res.json({orders:r.rows});}));
app.get('/api/admin/overview',auth,admin,run(async(req,res)=>{const r=await pool.query("SELECT (SELECT count(*) FROM users) users,(SELECT count(*) FROM listings WHERE status='pending') pending_listings,(SELECT count(*) FROM disputes WHERE status IN('open','under_review')) open_disputes,(SELECT count(*) FROM orders WHERE status IN('payment_secured','disputed','release_pending')) active_orders");res.json(r.rows[0]);}));
app.get('/api/admin/users',auth,admin,run(async(req,res)=>{const r=await pool.query('SELECT id,full_name,email,phone,role,status,created_at FROM users ORDER BY created_at DESC LIMIT 200');res.json({users:r.rows});}));
app.patch('/api/admin/users/:id/verify',auth,admin,run(async(req,res)=>{const r=await pool.query("UPDATE users SET status='verified' WHERE id=$1 RETURNING id,status",[req.params.id]);if(!r.rows[0])return res.sendStatus(404);res.json({user:r.rows[0]});}));
app.get('/api/admin/listings',auth,admin,run(async(req,res)=>{const r=await pool.query("SELECT l.*,u.full_name seller_name FROM listings l JOIN users u ON u.id=l.seller_id WHERE l.status='pending' ORDER BY l.created_at");res.json({listings:r.rows});}));
app.patch('/api/admin/listings/:id/moderate',auth,admin,run(async(req,res)=>{const d=z.object({decision:z.enum(['active','rejected'])}).parse(req.body);const r=await pool.query("UPDATE listings SET status=$1 WHERE id=$2 AND status='pending' RETURNING *",[d.decision,req.params.id]);if(!r.rows[0])return res.sendStatus(409);res.json({listing:r.rows[0]});}));
app.get('/api/admin/disputes',auth,admin,run(async(req,res)=>{const r=await pool.query("SELECT * FROM disputes WHERE status IN('open','under_review') ORDER BY created_at");res.json({disputes:r.rows});}));

app.use(express.static(path.join(__dirname, '../public')));
app.get('*',(req,res)=>res.sendFile(path.join(__dirname,'../public/index.html')));
app.use((err,req,res,next)=>{if(err instanceof z.ZodError)return res.status(400).json({error:'Please check the information entered.',details:err.issues});if(err.code==='23505')return res.status(409).json({error:'An account with that email or phone number already exists.'});console.error(err);res.status(err.status||500).json({error:err.status?err.message:'Unexpected server error. Please try again.'});});

async function start(){
 const schema=await fs.readFile(path.join(__dirname,'../sql/schema.sql'),'utf8'); await pool.query(schema);
 if(process.env.ADMIN_EMAIL){await pool.query("UPDATE users SET role='admin',status='verified' WHERE email=$1",[process.env.ADMIN_EMAIL.toLowerCase()]);}
 const port=process.env.PORT||4000; app.listen(port,'0.0.0.0',()=>console.log(`GetLiquidate running on ${port}`));
}
start().catch(err=>{console.error('Startup failed:',err);process.exit(1);});
