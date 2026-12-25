const $=s=>document.querySelector(s), view=$('#view');
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>`&#${c.charCodeAt(0)};`);
const naira=k=>'₦'+(Number(k)/100).toLocaleString();
const say=t=>$('#msg').textContent=t;
async function api(path,method='GET',body){
  const t=sessionStorage.token;
  const r=await fetch('/api'+path,{method,headers:{'Content-Type':'application/json',...(t&&{Authorization:'Bearer '+t})},body:body&&JSON.stringify(body)});
  const d=await r.json().catch(()=>({}));
  if(!r.ok)throw Error((d.error||'Request failed ('+r.status+')')+(d.details?': '+d.details.map(x=>x.path+' '+x.message).join(', '):''));
  return d;
}
let actions={};
const btn=(label,fn)=>{const id=Object.keys(actions).length;actions[id]=fn;return `<button type="button" data-a="${id}">${label}</button>`};
view.onclick=async e=>{const f=actions[e.target.dataset.a];if(!f)return;try{await f();say('Done');await render()}catch(x){say(x.message)}};
const field=([n,label,type='text',opts])=>`<label>${label}`+(opts?`<select name="${n}">${opts.map(o=>`<option value="${o}">${o.replace('_',' ')}</option>`).join('')}</select>`:type==='area'?`<textarea name="${n}" minlength="20" placeholder="At least 20 characters" required></textarea>`:`<input name="${n}" type="${type}" ${type==='file'?'accept="image/*"':''} required>`)+'</label>';
const cats=['Electronics','Home & Furniture','Appliances','Sports & Outdoors','Fashion','Vehicles & Parts','Other'];
let category='';
const form=(id,title,fields)=>`<form id="${id}"><h2>${title}</h2>${fields.map(field).join('')}<button>${title}</button></form>`;
const on=(id,fn)=>{$('#'+id).onsubmit=async e=>{e.preventDefault();try{await fn(Object.fromEntries(new FormData(e.target)));say('Done');await render()}catch(x){say(x.message)}}};
async function upload(file){
  let body;
  try{
    const img=await createImageBitmap(file),k=Math.min(1,1200/Math.max(img.width,img.height)),c=document.createElement('canvas');
    c.width=img.width*k;c.height=img.height*k;c.getContext('2d').drawImage(img,0,0,c.width,c.height);
    body=await new Promise(r=>c.toBlob(r,'image/jpeg',.82));
  }catch{
    const b=new Uint8Array(await file.slice(0,2).arrayBuffer().catch(()=>new ArrayBuffer(0)));
    if(b[0]!==255||b[1]!==216||file.size>3e6)throw Error('This photo cannot be read. Take a screenshot of it and upload the screenshot.');
    body=file;
  }
  const r=await fetch('/api/uploads',{method:'POST',headers:{'Content-Type':'image/jpeg',Authorization:'Bearer '+sessionStorage.token},body});
  const d=await r.json().catch(()=>({}));if(!r.ok)throw Error(d.error||'Upload failed');return d.url;
}
let search='';
const kobo=v=>Math.round(Number(v)*100);
const ask=(q)=>{const v=prompt(q);if(!v)throw Error('Cancelled');return v};

const pages={
 async browse(){
  const {listings}=await api('/listings?q='+encodeURIComponent(search)+'&category='+encodeURIComponent(category));
  view.innerHTML='<h1>Items for sale</h1><select id="cat"><option value="">All categories</option>'+cats.map(c=>`<option ${c===category?'selected':''}>${c}</option>`).join('')+'</select>'+btn(search?'Search: '+esc(search)+' (change)':'Search',()=>{search=prompt('Search for')||''})+'<div class="grid">'+(listings.map(l=>`<article><img src="${esc(l.images[0])}" alt=""><h3>${esc(l.title)}</h3><b>${naira(l.asking_price_kobo)}</b><p>${esc(l.description)}</p><small>${esc(l.city)}, ${esc(l.state)} · ${esc(l.condition)}</small>${btn('Make an offer',()=>api(`/listings/${l.id}/offers`,'POST',{amountKobo:kobo(ask('Your offer in naira'))}))}</article>`).join('')||'<p class="empty">No listings yet. Be the first to sell.</p>')+'</div>';
  $('#cat').onchange=e=>{category=e.target.value;render()};
 },
 async sell(){
  if(!sessionStorage.token){location.hash='account';return}
  view.innerHTML=form('list','Submit item',[['title','Title'],['category','Category','',cats],['description','Description (20+ characters)','area'],['condition','Condition','',['like_new','very_good','good','fair']],['price','Asking price (₦)','number'],['state','State'],['city','City'],['image','Photo','file']]);
  on('list',async({price,image,...d})=>api('/listings','POST',{...d,askingPriceKobo:kobo(price),images:[await upload(image)]}));
 },
 async account(){
  if(!sessionStorage.token){
   view.innerHTML=form('login','Log in',[['email','Email','email'],['password','Password','password']])+form('reg','Register',[['fullName','Full name'],['email','Email','email'],['phone','Phone'],['password','Password (10+ characters)','password'],['role','I want to','',['both','buyer','seller']],['state','State'],['city','City'],['address','Address']]);
   on('login',async d=>{sessionStorage.token=(await api('/auth/login','POST',d)).token});
   return on('reg',d=>api('/auth/register','POST',d));
  }
  const [{user},{rows:offers},{orders},{rows:mine}]=await Promise.all(['/me','/me/offers','/me/orders','/me/listings'].map(p=>api(p)));
  const order=o=>{const seller=o.seller_id===user.id,act=(p,b)=>()=>api(`/orders/${o.id}/${p}`,'POST',b?.());
   return `<article>Order ${esc(o.id.slice(0,8))}: ${naira(o.total_amount_kobo)} · <b>${esc(o.status)}</b>`
   +(!seller&&o.status==='awaiting_payment'?btn('Pay',async()=>{location=(await api(`/orders/${o.id}/pay`,'POST')).authorizationUrl}):'')
   +(o.status==='awaiting_payment'?btn('Cancel order',act('cancel')):'')
   +(seller&&o.status==='payment_secured'?btn('Mark dispatched',act('dispatch',()=>({courierName:ask('Courier'),trackingNumber:ask('Tracking number')}))):'')
   +(!seller&&o.status==='dispatched'?btn('Confirm delivery',act('confirm-delivery')):'')
   +(['payment_secured','dispatched','release_pending'].includes(o.status)?btn('Open dispute',act('disputes',()=>({reason:ask('Reason'),details:ask('Details (20+ characters)')}))):'')+'</article>'};
  view.innerHTML=`<h1>${esc(user.full_name)}</h1><p>Status: ${esc(user.status)}</p>${btn('Log out',()=>sessionStorage.clear())}${btn('Set payout bank details',()=>api('/me/bank','PUT',{bank:ask('Bank, account number, account name')}))}<h2>Offers</h2>`
   +offers.map(o=>`<article>${o.received?'Received':'Sent'}: ${esc(o.title)}, ${naira(o.amount_kobo)} (${esc(o.status)})${o.received&&o.status==='pending'?btn('Accept',()=>api(`/offers/${o.id}/accept`,'POST')):''}</article>`).join('')
   +'<h2>Orders</h2>'+orders.map(order).join('')+'<h2>My items</h2>'+mine.map(l=>`<article>${esc(l.title)} (${esc(l.status)})</article>`).join('');
 },
 async admin(){
  const [u,l,d,p]=await Promise.all(['users','listings','disputes','payouts'].map(p=>api('/admin/'+p)));
  const resolve=(x,decision)=>()=>api('/admin/disputes/'+x.id,'PATCH',{decision,resolution:ask('Resolution note')});
  view.innerHTML='<h2>Money to send (do it manually, then mark)</h2>'+p.rows.map(x=>{const refund=x.status==='refund_due';return `<article>${refund?'Refund buyer '+esc(x.buyer)+': '+naira(x.total_amount_kobo):'Pay '+esc(x.seller)+': '+naira(x.total_amount_kobo-x.commission_kobo)+'<br>'+esc(x.bank||'No bank details yet')}<br><small>${esc(x.payment_reference)}</small>${btn('Mark as sent',()=>{if(!confirm('Money already sent?'))throw Error('Cancelled');return api(`/admin/orders/${x.id}/settle`,'PATCH')})}</article>`}).join('')+'<h2>Users to verify</h2>'+u.rows.map(x=>`<article>${esc(x.full_name)} · ${esc(x.email)} · ${esc(x.phone)}${btn('Verify',()=>api(`/admin/users/${x.id}/verify`,'PATCH'))}</article>`).join('')
  +'<h2>Listings to review</h2>'+l.rows.map(x=>`<article><img src="${esc(x.images[0])}" alt=""><h3>${esc(x.title)}</h3><p>${esc(x.description)}</p>${naira(x.asking_price_kobo)}${['active','rejected'].map(v=>btn(v==='active'?'Approve':'Reject',()=>api(`/admin/listings/${x.id}/moderate`,'PATCH',{decision:v}))).join('')}</article>`).join('')
  +'<h2>Disputes</h2>'+d.disputes.map(x=>`<article>${esc(x.reason)}: ${esc(x.details)}${btn('For buyer (refund)',resolve(x,'resolved_buyer'))}${btn('For seller',resolve(x,'resolved_seller'))}</article>`).join('');
 }
};
async function render(){actions={};const home=(location.hash.slice(1)||'browse')==='browse';$('#home').hidden=$('#more').hidden=!home;try{await(pages[location.hash.slice(1)]||pages.browse)()}catch(x){view.innerHTML='';say(x.message)}}
onhashchange=()=>{say('');scrollTo(0,0);render()};
document.addEventListener('click',e=>{if(e.target.id==='explore'){e.preventDefault();view.scrollIntoView()}});render();
