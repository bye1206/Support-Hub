
/* ---------- действия ---------- */
function go(id,e=false){if(!S.ui.open.includes(id))S.ui.open.push(id);S.ui.active=id;edit=e;save();render();if(e)setTimeout(()=>{const s=$('#src');s&&s.focus()},0)}
function closeTab(id){const i=S.ui.open.indexOf(id);S.ui.open.splice(i,1);if(S.ui.active===id)S.ui.active=S.ui.open[i]||S.ui.open[i-1]||null;save();render()}
function newNote(folder=null,title){const t=now(),n={id:uid(),title:uniq(title||'Без названия'),folder,createdBy:S.me,createdAt:t,updatedBy:S.me,updatedAt:t,body:''};S.notes.push(n);go(n.id,true);if(!title)setTimeout(()=>{const e=$('#title');e&&(e.focus(),e.select())},30)}
async function delNote(n){if(await ask('Удалить статью?',{confirm:true,ok:'Удалить',text:`«${n.title}» будет удалена без возможности восстановления.`})){S.ui.open=S.ui.open.filter(x=>x!==n.id);if(S.ui.active===n.id)S.ui.active=S.ui.open[0]||null;S.notes=S.notes.filter(x=>x!==n);save();render()}}
function dupNote(n){const t=now(),c={...n,id:uid(),title:uniq(n.title+' — копия'),createdBy:S.me,createdAt:t,updatedBy:S.me,updatedAt:t};S.notes.push(c);go(c.id)}
async function newFolder(parent=null){const v=await ask('Новая папка',{val:'Новая папка',ok:'Создать'});if(v){const f={id:uid(),name:v,parent};S.folders.push(f);delete S.ui.col[parent];save();render()}}
async function renFolder(f){const v=await ask('Переименовать папку',{val:f.name,ok:'Сохранить'});if(v){f.name=v;save();render()}}
async function delFolder(f){if(await ask('Удалить папку?',{confirm:true,ok:'Удалить',text:`Статьи из «${f.name}» не удаляются, они переедут на уровень выше.`})){S.notes.forEach(n=>{if(n.folder===f.id)n.folder=f.parent});S.folders.forEach(x=>{if(x.parent===f.id)x.parent=f.parent});S.folders=S.folders.filter(x=>x!==f);save();render()}}
function rename(n,t){t=t.trim();if(!t||t===n.title)return;const ex=byTitle(t),nt=ex&&ex!==n?uniq(t):t,re=new RegExp('\\[\\['+rx(n.title)+'(?=[\\]|#])','gi');S.notes.forEach(x=>{x.body=x.body.replace(re,()=>'[['+nt)});n.title=nt;touch(n);render()}
function openTitle(t){const n=byTitle(t);n?go(n.id):newNote(null,t)}

/* ---------- отрисовка: сайдбар ---------- */
function renderLeft(){
  const tg=[],ph=[],terms=[];
  query.split(/\s+/).filter(Boolean).forEach(t=>{if(/^tag:/i.test(t))tg.push(t.slice(4).replace(/^#/,'').toLowerCase());else if(/^path:/i.test(t))ph.push(t.slice(5).toLowerCase());else terms.push(t.toLowerCase())});
  let vis=null;
  if(query.trim()){
    vis=new Set(S.notes.filter(n=>{
      const p=fpath(n.folder).join('/').toLowerCase(),nt=tagsOf(n.body).map(x=>x.toLowerCase());
      return ph.every(x=>p.includes(x))&&tg.every(x=>nt.includes(x))&&terms.every(t=>n.title.toLowerCase().includes(t)||n.body.toLowerCase().includes(t));
    }).map(n=>n.id));
  }
  $('#tree').innerHTML=(vis?`<div class="hint">Найдено статей: ${vis.size}</div>`:'')+(treeHTML(null,0,vis)||'<div class="hint">Статей пока нет</div>');
}
function treeHTML(parent,d,vis){
  const fs=S.folders.filter(f=>f.parent===parent).sort((a,b)=>a.name.localeCompare(b.name,'ru')),ns=S.notes.filter(n=>n.folder===parent).sort((a,b)=>a.title.localeCompare(b.title,'ru'));
  let h='';
  for(const f of fs){
    const sub=treeHTML(f.id,d+1,vis);
    if(vis&&!sub)continue;
    const o=!S.ui.col[f.id];
    h+=`<div class="row f" style="--d:${d}" data-f="${f.id}">${ic('chevron','chev'+(o?' o':''))}<span>${esc(f.name)}</span></div>`;
    if(o)h+=sub;
  }
  for(const n of ns){
    if(vis&&!vis.has(n.id))continue;
    h+=`<div class="row n${n.id===S.ui.active?' act':''}" style="--d:${d}" data-n="${n.id}" draggable="true">${esc(n.title)}</div>`;
  }
  return h}
function renderTabs(){
  $('#tabs').innerHTML=S.ui.open.map(id=>{const n=byId(id);return `<div class="tab${id===S.ui.active?' act':''}" data-t="${id}"><span>${esc(n.title)}</span><button class="x" data-x="${id}" title="Закрыть">${ic('x')}</button></div>`}).join('');
  const a=$('.tab.act');a&&a.scrollIntoView({block:'nearest',inline:'nearest'})}
function renderNav(){const n=cur();$('#crumb').textContent=n?[...fpath(n.folder),n.title].join(' / '):'';const b=$('#modeBtn');b.style.visibility=n?'visible':'hidden';b.innerHTML=ic(edit?'book':'edit');b.title=edit?'Режим чтения (Ctrl+E)':'Режим правки (Ctrl+E)'}

/* ---------- свойства ---------- */
function propsHTML(n){
  const o=S.ui.pp!==false,tg=tagsOf(n.body);
  return `<div class="ph" data-pp>${ic('chevron','chev'+(o?' o':''))}Свойства</div>`+(o?
  `<div class="pr"><span class="pk">${ic('folder')}Папка</span><span class="pv">${esc(fpath(n.folder).join(' / ')||'Без папки')}</span></div>
   <div class="pr"><span class="pk">${ic('user')}Создал</span><span class="pv">${av(n.createdBy)}${esc(user(n.createdBy).name)}<span class="when">· ${fmt(n.createdAt)}</span></span></div>
   <div class="pr"><span class="pk">${ic('clock')}Изменил</span><span class="pv">${av(n.updatedBy)}${esc(user(n.updatedBy).name)}<span class="when">· ${fmt(n.updatedAt)}</span></span></div>
   <div class="pr"><span class="pk">${ic('tag')}Теги</span><span class="pv">${tg.map(t=>`<span class="pill" data-tag="${esc(t)}">${esc(t)}</span>`).join('')||'<span class="when">нет</span>'}</span></div>`:'')}

/* ---------- статья ---------- */
function renderDoc(){
  const n=cur(),el=$('#doc');
  if(!n){el.innerHTML=`<div class="empty"><div><b>${S.notes.length?'Выберите статью':'База знаний пуста'}</b><span>Статьи подставляются в подсказки композера.<br><span class="lnk" data-act="nn">Создать статью</span> <kbd>Alt+N</kbd> · <span class="lnk" data-act="quick">Быстрый переход</span> <kbd>Ctrl+O</kbd> · <span class="lnk" data-act="graph">Граф</span> <kbd>Ctrl+G</kbd></span></div></div>`;return}
  el.innerHTML=`<div class="page"><input id="title" class="ititle" spellcheck="false" placeholder="Название статьи"><div class="props" id="props"></div>${edit?'<textarea id="src" spellcheck="false" placeholder="Текст статьи. Ссылка на другую статью — [[Название]], тег — #тег"></textarea>':'<div class="rd" id="view"></div>'}${edit?'':'<div class="kb-backlinks" id="blHost"></div><div class="kb-editor-actions"><button class="pr" data-a-edit>Изменить</button><button class="kb-danger" data-a-del>Удалить</button><button data-a-hist>История</button></div>'}</div>`;
  $('#title').value=n.title;$('#props').innerHTML=propsHTML(n);
  if(edit){const s=$('#src');s.value=n.body;fit(s)}else $('#view').innerHTML=md(n.body);
}
const fit=s=>{s.style.height='auto';s.style.height=Math.max(s.scrollHeight,window.innerHeight*.5)+'px'};

/* ---------- связи и структура (внизу статьи) ---------- */
function renderRight(){
  const n=cur(),el=$('#blHost');
  if(!el)return;
  if(!n){el.innerHTML='';return}
  const bl=S.notes.filter(x=>x!==n&&links(x.body).some(t=>t.toLowerCase()===n.title.toLowerCase())),out=[...new Set(links(n.body))],hs=heads(n.body);
  const sec=(t,c,h)=>`<div class="rs"><div class="rh"><span>${t}</span><span>${c}</span></div>${h}</div>`;
  el.innerHTML=sec('Обратные ссылки',bl.length,bl.map(x=>`<div class="ri" data-n="${x.id}">${ic('file')}<span>${esc(x.title)}</span></div>`).join('')||'<div class="hint" style="padding:2px 8px">Сюда никто не ссылается</div>')
   +sec('Исходящие ссылки',out.length,out.map(t=>{const x=byTitle(t);return x?`<div class="ri" data-n="${x.id}">${ic('link')}<span>${esc(x.title)}</span></div>`:`<div class="ri dim" data-new="${esc(t)}">${ic('link')}<span>${esc(t)}</span></div>`}).join('')||'<div class="hint" style="padding:2px 8px">Ссылок нет. Добавьте [[Название]]</div>')
   +sec('Структура',hs.length,hs.map(h=>`<div class="ro" style="--l:${h.l-1}" data-h="${h.i}">${esc(h.t)}</div>`).join('')||'<div class="hint" style="padding:2px 8px">Заголовков нет</div>');
}

/* ---------- профиль ---------- */
function renderStatus(){
  const u=user(S.me);
  $('#status').innerHTML=`<button class="profile-button" id="usr" title="Сменить пользователя">${av(S.me)}<span class="profile-copy"><strong>${esc(u.name)}${badge(u.rating)}</strong><span><i class="presence-dot"></i>На линии</span></span></button>`;
}
function render(){renderLeft();renderTabs();renderNav();renderDoc();renderRight();renderStatus()}
let lt;const lite=()=>{clearTimeout(lt);lt=setTimeout(()=>{const n=cur();if(!n)return;$('#props').innerHTML=propsHTML(n);renderRight();renderStatus();renderLeft()},250)};

/* ---------- быстрый переход ---------- */
function quick(){
  const el=openModal('<div class="qs"><input id="qi" placeholder="Найти или создать статью…" autocomplete="off"></div><div class="ql" id="ql"></div>');let sel=0,list=[];
  const inp=$('#qi',el),ql=$('#ql',el);
  const sub=(h,q)=>{let i=0;for(const c of h){if(c===q[i])i++;if(i===q.length)return true}return !q};
  const draw=()=>{const q=inp.value.trim().toLowerCase();list=S.notes.filter(n=>n.title.toLowerCase().includes(q)||sub(n.title.toLowerCase(),q)).sort((a,b)=>(+b.title.toLowerCase().startsWith(q))-(+a.title.toLowerCase().startsWith(q))||(b.updatedAt>a.updatedAt?1:-1)).slice(0,30).map(n=>({n}));if(q&&!byTitle(q))list.push({create:inp.value.trim()});sel=Math.min(sel,Math.max(0,list.length-1));ql.innerHTML=list.map((x,i)=>`<div class="qi${i===sel?' sel':''}" data-i="${i}">${x.n?`<span>${esc(x.n.title)}</span><small>${esc(fpath(x.n.folder).join(' / ')||'Без папки')}</small>`:`<span>Создать «${esc(x.create)}»</span><small>Enter</small>`}</div>`).join('')||'<div class="hint" style="padding:10px">Ничего не найдено</div>'};
  const pick=i=>{const x=list[i];if(!x)return;closeModal();x.n?go(x.n.id):newNote(null,x.create)};
  inp.addEventListener('input',()=>{sel=0;draw()});
  inp.addEventListener('keydown',e=>{if(e.key==='ArrowDown'){e.preventDefault();sel=Math.min(sel+1,list.length-1);draw()}else if(e.key==='ArrowUp'){e.preventDefault();sel=Math.max(sel-1,list.length-1);draw()}else if(e.key==='Enter')pick(sel)});
  ql.addEventListener('click',e=>{const d=e.target.closest('[data-i]');d&&pick(+d.dataset.i)});
  draw();inp.focus();
}

/* ---------- граф ---------- */
function graph(){
  const el=openModal(`<div class="gh"><b>Граф связей</b><button class="st-btn" data-close>${ic('x')}</button></div><canvas id="gc"></canvas>`,'graph');
  $('[data-close]',el).onclick=closeModal;
  const c=$('#gc',el),dpr=window.devicePixelRatio||1,W=c.clientWidth,H=c.clientHeight;c.width=W*dpr;c.height=H*dpr;const x=c.getContext('2d');x.scale(dpr,dpr);
  const P=S.notes.map((n,i)=>({n,x:W/2+Math.cos(i*2.4)*120,y:H/2+Math.sin(i*2.4)*120,vx:0,vy:0,d:0})),ix=Object.fromEntries(P.map(p=>[p.n.id,p]));
  const E=[];P.forEach(p=>links(p.n.body).forEach(t=>{const q=byTitle(t);if(q&&q!==p.n){E.push([p,ix[q.id]]);p.d++;ix[q.id].d++}}));
  let hov=null,alpha=1;
  const step=()=>{for(const a of P){for(const b of P){if(a===b)continue;let dx=a.x-b.x,dy=a.y-b.y,d2=dx*dx+dy*dy+.1,f=2600/d2;a.vx+=dx*f*alpha*.02;a.vy+=dy*f*alpha*.02}a.vx+=(W/2-a.x)*.004*alpha;a.vy+=(H/2-a.y)*.004*alpha}
    for(const [a,b] of E){const dx=b.x-a.x,dy=b.y-a.y,d=Math.hypot(dx,dy)||1,f=(d-110)*.02*alpha;a.vx+=dx/d*f;a.vy+=dy/d*f;b.vx-=dx/d*f;b.vy-=dy/d*f}
    for(const a of P){a.vx*=.8;a.vy*=.8;a.x=Math.max(30,Math.min(W-30,a.x+a.vx));a.y=Math.max(20,Math.min(H-20,a.y+a.vy))}alpha*=.985};
  const draw=()=>{const dk=document.documentElement.dataset.theme==='dark';x.clearRect(0,0,W,H);x.strokeStyle=dk?'#3a4250':'#d5dae2';x.lineWidth=1;for(const [a,b] of E){x.beginPath();x.moveTo(a.x,a.y);x.lineTo(b.x,b.y);x.stroke()}
    x.font='12px '+getComputedStyle(document.body).fontFamily;x.textAlign='center';
    for(const p of P){const act=p.n.id===S.ui.active,r=4+Math.min(p.d,6);x.fillStyle=act?'#e2001a':(p===hov?(dk?'#e6e9f0':'#384356'):(dk?'#6d7684':'#8a94a4'));x.beginPath();x.arc(p.x,p.y,r,0,7);x.fill();x.fillStyle=(p===hov||act)?'#fff':(dk?'#a0a8b8':'#6d7684');x.fillText(p.n.title,p.x,p.y+r+13)}};
  const loop=()=>{if(!M||M.el!==el)return;if(alpha>.01)step();draw();requestAnimationFrame(loop)};loop();
  const at=e=>{const r=c.getBoundingClientRect(),mx=e.clientX-r.left,my=e.clientY-r.top;return P.find(p=>Math.hypot(p.x-mx,p.y-my)<12)||null};
  c.addEventListener('mousemove',e=>{hov=at(e);c.style.cursor=hov?'pointer':'default'});
  c.addEventListener('click',e=>{const p=at(e);if(p){closeModal();go(p.n.id)}});
}
