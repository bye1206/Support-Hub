/* ---------- иконки ---------- */
const IC={
file:'<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/>',
filePlus:'<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M12 12v6M9 15h6"/>',
folder:'<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
folderPlus:'<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M12 11v5M9.5 13.5h5"/>',
search:'<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
chevron:'<path d="m9 6 6 6-6 6"/>',
graph:'<circle cx="6" cy="6" r="2.5"/><circle cx="18" cy="8" r="2.5"/><circle cx="10" cy="18" r="2.5"/><path d="m8 7 8 1M7 8l2 8M16.5 10.5 12 16"/>',
book:'<path d="M4 19V6a2 2 0 0 1 2-2h13v15H6a2 2 0 0 0-2 2Zm0 0a2 2 0 0 0 2 2h13"/><path d="M9 8h6M9 11h6"/>',
x:'<path d="M6 6l12 12M18 6 6 18"/>',
plus:'<path d="M12 5v14M5 12h14"/>',
clock:'<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
tag:'<path d="M3 11V4a1 1 0 0 1 1-1h7l10 10-8 8L3 11z"/><circle cx="8" cy="8" r="1.4"/>',
user:'<circle cx="12" cy="8" r="4"/><path d="M4 21c.8-4 4-6 8-6s7.2 2 8 6"/>',
link:'<path d="M10 14a5 5 0 0 0 7 0l2-2a5 5 0 0 0-7-7l-1 1"/><path d="M14 10a5 5 0 0 0-7 0l-2 2a5 5 0 0 0 7 7l1-1"/>',
edit:'<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5z"/>',
sun:'<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
moon:'<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/>'};
const ic=(n,c='')=>`<svg class="ic ${c}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${IC[n]}</svg>`;

/* ---------- утилиты ---------- */
const $=(s,r=document)=>r.querySelector(s),$$=(s,r=document)=>[...r.querySelectorAll(s)];
const esc=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const uid=()=>Math.random().toString(36).slice(2,9);
const now=()=>new Date().toISOString();
const fmt=i=>new Date(i).toLocaleString('ru-RU',{day:'numeric',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit'});
const pl=(n,a)=>a[n%10===1&&n%100!==11?0:([2,3,4].includes(n%10)&&![12,13,14].includes(n%100))?1:2];
const rx=s=>s.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
const KEY='sh-kb-test-v2';

/* ---------- данные ---------- */
function load(){try{const r=localStorage.getItem(KEY);if(r)return JSON.parse(r)}catch(e){}return null}
const S=load()||seed();
S.ui=S.ui||{open:[],active:null,col:{},pp:true};
S.ui.open=S.ui.open.filter(id=>S.notes.some(n=>n.id===id));
if(!S.notes.some(n=>n.id===S.ui.active))S.ui.active=null;
if(!S.ui.open.length){const f=S.notes.find(n=>n.title==='Жизненный цикл обращения')||S.notes[0];if(f){S.ui.open=[f.id];S.ui.active=f.id}}
let st;const save=()=>{clearTimeout(st);st=setTimeout(()=>{try{localStorage.setItem(KEY,JSON.stringify(S))}catch(e){}},250)};

let edit=false,query='';
const byId=id=>S.notes.find(n=>n.id===id);
const byTitle=t=>S.notes.find(n=>n.title.toLowerCase()===String(t).trim().toLowerCase());
const user=id=>S.users.find(u=>u.id===id)||{id:'?',name:'Неизвестный'};
const cur=()=>byId(S.ui.active);
const fpath=id=>{const a=[];let f=S.folders.find(x=>x.id===id);while(f){a.unshift(f.name);const p=f.parent;f=S.folders.find(x=>x.id===p)}return a};
const COL=['#4f7fd9','#2fa39b','#d9822b','#d6578a'];
const av=id=>{const i=Math.max(0,S.users.findIndex(u=>u.id===id));return `<i class="av" style="background:${COL[i%4]}">${esc(user(id).name[0])}</i>`};
const badge=v=>v==null?'':v>4.7
  ?`<span class="rating-badge gold"><svg class="rating-crown" viewBox="2 2 20 12" fill="currentColor"><path d="M4 12.2 7.6 9.2l4.4 3.6 4.4-3.6 3.6 3-1.1 2.4H5.1L4 12.2z"/></svg><span>${v.toFixed(1)}</span></span>`
  :`<span class="rating-badge"><span>${v.toFixed(1)}</span></span>`;
const links=b=>[...b.matchAll(/\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/g)].map(m=>m[1].trim());
const tagsOf=b=>[...new Set([...b.replace(/(```|~~~)[\s\S]*?\1/g,'').matchAll(/(^|[\s(])#([\p{L}\p{N}_\/-]*\p{L}[\p{L}\p{N}_\/-]*)/gu)].map(m=>m[2]))];
const heads=b=>{const r=[];let fence=false;b.split('\n').forEach((l,i)=>{if(/^(```|~~~)/.test(l))fence=!fence;else if(!fence){const m=l.match(/^(#{1,6})\s+(.*)/);if(m)r.push({l:m[1].length,t:m[2],i})}});return r};
const uniq=t=>{let b=t,k=1;while(byTitle(b))b=`${t} ${++k}`;return b};
const touch=n=>{n.updatedBy=S.me;n.updatedAt=now();save()};

/* ---------- markdown ---------- */
const varz=s=>s.replace(/\{\{([^}]+)\}\}/g,'<span class="var">{{$1}}</span>');
function md(src){
  const L=src.replace(/\r/g,'').split('\n'),o=[];let i=0;
  const inl=s=>{s=esc(s);
    s=s.replace(/`([^`]+)`/g,'<code>$1</code>');
    s=s.replace(/\*\*([^*]+)\*\*/g,'<strong>$1</strong>').replace(/(^|[^*\w])\*([^*]+)\*/g,'$1<em>$2</em>').replace(/~~([^~]+)~~/g,'<del>$1</del>');
    s=s.replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g,(m,t,a)=>`<a class="wl${byTitle(t.replace(/&#39;/g,"'"))?'':' un'}" data-t="${t}">${a||t}</a>`);
    s=s.replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g,'<a href="$2" target="_blank" rel="noopener">$1</a>');
    s=s.replace(/(^|[\s(])#([\p{L}\p{N}_\/-]*\p{L}[\p{L}\p{N}_\/-]*)/gu,'$1<a class="tg" data-tag="$2">#$2</a>');
    return varz(s)};
  const LI=/^\s*([-*]|\d+\.)\s/;
  while(i<L.length){
    const l=L[i];let m;
    if(m=l.match(/^(```|~~~)/)){const f=m[1],b=[];i++;while(i<L.length&&!L[i].startsWith(f)){b.push(L[i]);i++}i++;o.push(`<div class="cb"><button class="cp" data-copy>Копировать</button><pre>${varz(esc(b.join('\n')))}</pre></div>`);continue}
    if(m=l.match(/^(#{1,6})\s+(.*)/)){o.push(`<h${m[1].length} id="h-${i}">${inl(m[2])}</h${m[1].length}>`);i++;continue}
    if(/^(-{3,}|\*{3,})\s*$/.test(l)){o.push('<hr>');i++;continue}
    if(l.startsWith('>')){const b=[];while(i<L.length&&L[i].startsWith('>')){b.push(L[i].replace(/^>\s?/,''));i++}o.push(`<blockquote>${b.map(inl).join('<br>')}</blockquote>`);continue}
    if(LI.test(l)){const ord=/^\s*\d+\./.test(l),b=[];while(i<L.length&&LI.test(L[i])){const x=L[i].replace(LI,''),t=x.match(/^\[([ xX])\]\s(.*)/);b.push(t?`<li class="task"><input type="checkbox" data-line="${i}"${t[1]!==' '?' checked':''}><span>${inl(t[2])}</span></li>`:`<li>${inl(x)}</li>`);i++}o.push(`<${ord?'ol':'ul'}>${b.join('')}</${ord?'ol':'ul'}>`);continue}
    if(!l.trim()){i++;continue}
    const b=[];while(i<L.length&&L[i].trim()&&!/^(```|~~~|#{1,6}\s|>)/.test(L[i])&&!LI.test(L[i])){b.push(inl(L[i]));i++}
    if(!b.length){i++;continue}
    o.push(`<p>${b.join('<br>')}</p>`);
  }
  return o.join('')||'<p style="color:#8b93a1">Статья пуста. Нажмите «Изменить» или Ctrl+E, чтобы начать писать.</p>';
}

/* ---------- утилиты UI ---------- */
function toast(t){const e=document.createElement('div');e.className='toast';e.textContent=t;document.body.appendChild(e);setTimeout(()=>e.remove(),1600)}
async function copyText(t){try{await navigator.clipboard.writeText(t)}catch(e){const a=document.createElement('textarea');a.value=t;document.body.appendChild(a);a.select();try{document.execCommand('copy')}catch(_){}a.remove()}toast('Скопировано')}
let M=null;
function openModal(html,cls=''){closeModal();const el=document.createElement('div');el.className='ov';el.innerHTML=`<div class="box ${cls}">${html}</div>`;document.body.appendChild(el);M={el,cancel:null};el.addEventListener('mousedown',e=>{if(e.target===el)closeModal()});return el}
function closeModal(){if(!M)return;const m=M;M=null;m.el.remove();m.cancel&&m.cancel()}
function ask(title,{val='',ok='ОК',confirm=false,text=''}={}){
  return new Promise(res=>{
    const el=openModal(`<div class="dlg"><h3>${esc(title)}</h3>${text?`<p>${esc(text)}</p>`:''}${confirm?'':'<input id="ain">'}<div class="btns"><button class="b" data-a="0">Отмена</button><button class="b pr" data-a="1">${esc(ok)}</button></div></div>`);
    const inp=$('#ain',el);if(inp){inp.value=val;inp.focus();inp.select()}
    const done=v=>{M.cancel=null;closeModal();res(v)};
    M.cancel=()=>res(null);
    el.addEventListener('click',e=>{const a=e.target.closest('[data-a]');if(a)done(a.dataset.a==='1'?(confirm?true:inp.value.trim()||null):null)});
    inp&&inp.addEventListener('keydown',e=>{if(e.key==='Enter')done(inp.value.trim()||null)});
  });
}
let CM=null;
function menu(x,y,items){closeMenu();const el=document.createElement('div');el.className='cm';el.innerHTML=items.map((it,i)=>it==='-'?'<hr>':`<div class="${it.d?'d':''}" data-i="${i}">${esc(it.t)}</div>`).join('');document.body.appendChild(el);const r=el.getBoundingClientRect();el.style.left=Math.min(x,innerWidth-r.width-8)+'px';el.style.top=Math.min(y,innerHeight-r.height-8)+'px';el.addEventListener('click',e=>{const d=e.target.closest('[data-i]');if(d){closeMenu();items[+d.dataset.i].f()}});CM=el}
function closeMenu(){CM&&CM.remove();CM=null}
document.addEventListener('mousedown',e=>{if(CM&&!CM.contains(e.target))closeMenu()});
