const $=id=>document.getElementById(id);let L={};
const when=d=>d?new Date(d).toLocaleString():'';
const empty=t=>`<p class="muted">${t}</p>`;
const row=(k,v)=>v?`<div class="kv"><span>${k}</span><b>${esc(String(v))}</b></div>`:'';
function fill(id,list,make,none){$(id).innerHTML=list.map(make).join('')||empty(none);const n=$('n_'+id);if(n)n.textContent=list.length}
async function load(){try{
const [u,l,b,f,d,a]=await Promise.all(['users','listings','business-enquiries','finance','disputes','ended-auctions'].map(p=>request('/api/admin/'+p)));
const s=f.summary;L=Object.fromEntries(l.listings.map(x=>[x.id,x]));
$('money').innerHTML=[['Sales',s.gross_sales_kobo],['Commission',s.gross_commission_kobo],['Gateway fees',s.gateway_fees_kobo],['Your net',s.net_commission_kobo]].map(([k,v])=>`<div><span>${k}</span><strong>${money(v)}</strong></div>`).join('');
$('counts').textContent=`Awaiting payment: ${s.awaiting_payment} · Escrow orders waiting: ${s.escrow_orders}`;
fill('listings',l.listings,x=>`<button class="item" data-view="${x.id}">${x.images?.[0]?`<img src="${esc(x.images[0])}" alt="">`:'<i>No photo</i>'}<span><b>${esc(x.title)}</b>${money(x.asking_price_kobo)} · ${esc(x.seller_name)}</span><em>View ›</em></button>`,'Nothing to review.');
fill('users',u.users.filter(x=>x.status==='pending'),x=>`<div class="acct">${row('Name',x.full_name)}${row('Email',x.email)}${row('Phone',x.phone)}${row('Role',x.role)}<button class="btn" data-verify="${x.id}">Verify account</button></div>`,'No accounts waiting.');
fill('sellers',f.sellers,x=>`<details class="acct"><summary><span><b>${esc(x.full_name)}</b><small>${esc(x.account_kind)}</small></span><em class="${x.paystack_subaccount_code?'ok':'no'}">${x.paystack_subaccount_code?'Linked':'Not linked'}</em></summary>${row('Email',x.email)}<input id="sub_${x.id}" placeholder="Paystack subaccount code (ACCT_…)" value="${esc(x.paystack_subaccount_code||'')}"><button class="btn" data-link="${x.id}">Verify and link</button></details>`,'No sellers yet.');
fill('ledger',f.recent,x=>`<div class="acct"><b>${esc(x.title)}</b>${row('Seller',x.seller_name)}${row('Sale',money(x.gross_sale_kobo))}${row('Commission',money(x.commission_kobo))}${row('Net',money(x.net_commission_kobo))}${row('Status',x.order_status)}</div>`,'No commissions yet.');
fill('ended',a.listings,x=>`<div class="acct"><b>${esc(x.title)}</b><button class="btn" data-close="${x.id}">Close auction</button></div>`,'None waiting.');
fill('disputes',d.disputes,x=>`<div class="acct"><b>${esc(x.reason)}</b>${row('Status',x.status)}<p>${esc(x.details)}</p></div>`,'No disputes.');
fill('enquiries',b.enquiries,x=>`<div class="acct"><b>${esc(x.organisation)}</b>${row('Contact',x.contact_name)}${row('Phone',x.phone)}${row('State',x.state)}${row('Units',x.quantity)}<p>${esc(x.asset_summary)}</p></div>`,'No enquiries yet.');
}catch(e){toast(e.message)}}
function view(x){const d=document.createElement('dialog');d.className='review';
d.innerHTML=`<button class="x" data-shut aria-label="Close">✕</button><h2>${esc(x.title)}</h2><div class="shots">${(x.images||[]).map(u=>`<a href="${esc(u)}" target="_blank"><img src="${esc(u)}" alt=""></a>`).join('')||empty('No photos')}</div>${row('Price',money(x.asking_price_kobo))}${row('Lowest offer',x.minimum_offer_kobo&&money(x.minimum_offer_kobo))}${row('Selling by',x.sale_mode==='auction'?'Auction':'Direct sale')}${row('Auction ends',when(x.auction_end_at))}${row('Category',x.category)}${row('Condition',String(x.condition||'').replace('_',' '))}${row('Location',[x.city,x.state].filter(Boolean).join(', '))}${row('Delivery cost',x.shipping_fee_kobo!=null&&money(x.shipping_fee_kobo))}${row('Delivery',x.shipping_details)}<h3>Description</h3><p>${esc(x.description)}</p><h3>Seller</h3>${row('Name',x.seller_name)}${row('Email',x.seller_email)}${row('Phone',x.seller_phone)}${row('Submitted',when(x.created_at))}<div class="pair"><button class="btn" data-mod="active">Approve</button><button class="btn alt" data-mod="rejected">Reject</button></div>`;
d.onclick=async e=>{if(e.target.dataset.shut!==undefined)d.close();const m=e.target.dataset.mod;if(!m)return;if(m==='rejected'&&!await ask('Reject this listing?',{ok:'Reject'}))return;d.close();act('/api/admin/listings/'+x.id+'/moderate',{method:'PATCH',body:JSON.stringify({status:m,decision:m})},m==='active'?'Listing approved.':'Listing rejected.')};
d.onclose=()=>d.remove();document.body.append(d);d.showModal()}
async function act(path,opts,ok){try{const r=await request(path,opts);toast(r.message||ok);load()}catch(e){toast(e.message)}}
document.addEventListener('click',async e=>{const t=e.target.closest('[data-view],[data-verify],[data-link],[data-close]');if(!t)return;const k=t.dataset;
if(k.view)view(L[k.view]);
if(k.verify)act('/api/admin/users/'+k.verify+'/verify',{method:'PATCH'},'Account verified.');
if(k.link){const c=$('sub_'+k.link).value.trim();if(!c)return toast('Enter the subaccount code.');act('/api/admin/users/'+k.link+'/payment-profile',{method:'PATCH',body:JSON.stringify({subaccountCode:c})},'Seller account linked.')}
if(k.close&&await ask('Close this auction?'))act('/api/admin/auctions/'+k.close+'/close',{method:'POST'},'Auction closed.')});
if(!token())location.href='account.html?mode=login';else load();
