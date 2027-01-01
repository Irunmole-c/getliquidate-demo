window.toast=(m,link,label)=>{document.querySelector('.toast')?.remove();const t=document.createElement('div');t.className='toast';t.textContent=m;if(link){const a=document.createElement('a');a.href=link;a.textContent=label;t.append(a)}document.body.append(t);setTimeout(()=>t.remove(),5000)};
window.alert=m=>toast(m);
// Site-styled replacement for confirm() and prompt(): resolves to the typed text, true, or null.
window.ask=(title,{input,type='text',ok='Continue'}={})=>new Promise(done=>{const d=document.createElement('dialog');d.className='sheet';d.innerHTML='<form method="dialog"><h3></h3>'+(input?'<input required>':'')+'<button class="btn" value="ok"></button><button class="btn alt" value="no" formnovalidate>Cancel</button></form>';d.querySelector('h3').textContent=title;d.querySelector('.btn').textContent=ok;const i=d.querySelector('input');if(i){i.type=type;i.placeholder=input;if(type==='number'){i.type='text';i.dataset.money='';i.inputMode='numeric'}}d.onclose=()=>{done(d.returnValue==='ok'?(i?i.value.trim():true):null);d.remove()};document.body.append(d);d.showModal()});
window.num=v=>Number(String(v??'').replace(/,/g,''));
// Adds commas while typing in any money box.
document.addEventListener('input',e=>{const i=e.target;if(!i.matches('[data-money]'))return;const d=i.value.replace(/\D/g,'').slice(0,12);i.value=d?Number(d).toLocaleString('en-US'):''});
