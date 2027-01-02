// Cloudflare Turnstile bot check. Does nothing until the keys are set on the server.
(()=>{const plain=window.fetch.bind(window),guarded=/\/api\/auth\/(login|register|forgot-password|resend-verification)/;let id,key='';
const ready=plain('/api/captcha').then(r=>r.json()).then(c=>{if(!c.siteKey)return;const box=document.createElement('div');box.id='captcha';(document.querySelector('.auth')||document.querySelector('main')).append(box);
const s=document.createElement('script');s.src='https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
s.onload=()=>{id=turnstile.render(box,{sitekey:c.siteKey,callback:t=>key=t,'expired-callback':()=>key=''})};
s.onerror=()=>toast('The security check could not load. Check your network and refresh.');document.head.append(s)}).catch(()=>{});
window.fetch=async(url,opts={})=>{if(!guarded.test(String(url))||opts.method!=='POST')return plain(url,opts);await ready;
const headers=new Headers(opts.headers);headers.set('x-captcha',key);const r=await plain(url,{...opts,headers});if(id!==undefined){key='';turnstile.reset(id)}return r}})();
