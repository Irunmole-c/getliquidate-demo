// Photo thumbnails on the item page, with a full-screen zoomable viewer.
window.gallery=x=>{const pics=x.images||[],card=document.querySelector('#one .product-card'),main=card?.querySelector('img');if(!pics.length||!main)return;
let at=0;const d=document.createElement('dialog');d.className='viewer';d.innerHTML='<div class="stage"><img alt=""></div><button class="close" aria-label="Close">✕</button><button class="prev" aria-label="Previous">‹</button><button class="next" aria-label="Next">›</button><p></p>';document.body.append(d);
const big=d.querySelector('img'),count=d.querySelector('p');
const show=i=>{at=(i+pics.length)%pics.length;big.src=pics[at];big.classList.remove('zoom');count.textContent=`${at+1} / ${pics.length} · Tap photo to zoom`};
const open=i=>{show(i);d.showModal()};
main.closest('a')?.addEventListener('click',e=>{e.preventDefault();open(at)});
big.onclick=()=>big.classList.toggle('zoom');d.querySelector('.close').onclick=()=>d.close();d.querySelector('.prev').onclick=()=>show(at-1);d.querySelector('.next').onclick=()=>show(at+1);
d.querySelectorAll('.prev,.next').forEach(b=>b.hidden=pics.length<2);
if(pics.length>1){const row=document.createElement('div');row.className='thumbs';pics.forEach((u,i)=>{const t=document.createElement('img');t.src=u;t.alt='Photo '+(i+1);t.onclick=()=>{at=i;main.src=u};row.append(t)});(main.closest('a')||main).after(row)}};
