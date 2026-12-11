
/* ---------- события ---------- */
const ACT={nn:()=>newNote(null),nf:()=>newFolder(null),quick,graph};
const act=a=>ACT[a]&&ACT[a]();
document.addEventListener('click',e=>{
  const t=e.target;let d;
  if(d=t.closest('[data-act]')){act(d.dataset.act);return}
  if(d=t.closest('[data-copy]')){copyText(d.parentElement.querySelector('pre').textContent);return}
  if(d=t.closest('a.wl')){e.preventDefault();openTitle(d.dataset.t.replace(/&#39;/g,"'"));return}
  if(d=t.closest('[data-tag]')){query='tag:'+d.dataset.tag;$('#q').value=query;renderLeft();return}
  if(d=t.closest('[data-new]')){openTitle(d.dataset.new);return}
  if(d=t.closest('[data-a-edit]')){edit=true;renderNav();renderDoc();const s=$('#src');s&&s.focus();return}
  if(d=t.closest('[data-a-del]')){const n=cur();n&&delNote(n);return}
  if(d=t.closest('[data-a-hist]')){toast('История правок — в рабочей версии');return}
  if(d=t.closest('[data-pp]')){S.ui.pp=S.ui.pp===false;save();$('#props').innerHTML=propsHTML(cur());return}
  if(d=t.closest('[data-x]')){e.stopPropagation();closeTab(d.dataset.x);return}
  if(d=t.closest('.tab')){go(d.dataset.t,edit);return}
  if(d=t.closest('[data-f]')){const id=d.dataset.f;S.ui.col[id]=!S.ui.col[id];if(!S.ui.col[id])delete S.ui.col[id];save();renderLeft();return}
  if(d=t.closest('[data-n]')){go(d.dataset.n);return}
  if(t.closest('#usr')){const r=$('#usr').getBoundingClientRect();menu(r.left-40,r.top-S.users.length*34-12,S.users.map(u=>({t:(u.id===S.me?'✓ ':'    ')+u.name+' · '+u.role,f:()=>{S.me=u.id;save();renderStatus();toast('Правки подписываются: '+u.name)}})));return}
});
document.addEventListener('change',e=>{
  const c=e.target.closest('input[data-line]');if(c){const n=cur(),L=n.body.split('\n'),i=+c.dataset.line;L[i]=L[i].replace(/\[( |x|X)\]/,c.checked?'[x]':'[ ]');n.body=L.join('\n');touch(n);lite()}
  if(e.target.id==='title'){const n=cur();if(e.target.value.trim())rename(n,e.target.value);else e.target.value=n.title}
});
document.addEventListener('input',e=>{
  if(e.target.id==='q'){query=e.target.value;renderLeft()}
  if(e.target.id==='src'){const n=cur();n.body=e.target.value;fit(e.target);touch(n);lite()}
});
document.addEventListener('keydown',e=>{
  const mod=e.ctrlKey||e.metaKey,k=e.key.toLowerCase();
  if(e.key==='Escape'){closeMenu();if(M)closeModal();return}
  if(mod&&k==='o'){e.preventDefault();quick();return}
  if(mod&&k==='g'){e.preventDefault();graph();return}
  if(mod&&k==='e'){e.preventDefault();if(cur()){edit=!edit;renderNav();renderDoc();if(edit)$('#src').focus()}return}
  if(e.altKey&&k==='n'){e.preventDefault();newNote(null);return}
  const s=e.target;
  if(s.id==='title'&&e.key==='Enter'){e.preventDefault();s.blur();if(!edit){edit=true;renderNav();renderDoc()}$('#src').focus();return}
  if(s.id==='src'){
    const put=t=>{s.setRangeText(t,s.selectionStart,s.selectionEnd,'end');s.dispatchEvent(new Event('input',{bubbles:true}))};
    if(e.key==='Tab'){e.preventDefault();put('  ');return}
    if(mod&&(k==='b'||k==='i')){e.preventDefault();const m=k==='b'?'**':'*',a=s.selectionStart,b=s.selectionEnd;s.setRangeText(m+s.value.slice(a,b)+m,a,b,'end');if(a===b)s.setSelectionRange(a+m.length,a+m.length);s.dispatchEvent(new Event('input',{bubbles:true}));return}
    if(e.key==='Enter'&&!e.shiftKey&&s.selectionStart===s.selectionEnd){
      const v=s.value,p=s.selectionStart,ls=v.lastIndexOf('\n',p-1)+1,line=v.slice(ls,p),m=line.match(/^(\s*)([-*]|(\d+)\.)\s(\[[ xX]\]\s)?/);
      if(m){e.preventDefault();if(line.length===m[0].length){s.setRangeText('',ls,p,'end');s.dispatchEvent(new Event('input',{bubbles:true}))}else put('\n'+m[1]+(m[3]?(+m[3]+1)+'. ':m[2]+' ')+(m[4]?'[ ] ':''))}
    }
  }
});
document.addEventListener('contextmenu',e=>{
  const n=e.target.closest('.row.n,[data-n].sr'),f=e.target.closest('.row.f'),tr=e.target.closest('#tree');
  if(n){e.preventDefault();const o=byId(n.dataset.n);menu(e.clientX,e.clientY,[{t:'Открыть',f:()=>go(o.id)},{t:'Переименовать',f:()=>{go(o.id);setTimeout(()=>{const t=$('#title');t.focus();t.select()},30)}},{t:'Дублировать',f:()=>dupNote(o)},'-',{t:'Удалить',d:1,f:()=>delNote(o)}])}
  else if(f){e.preventDefault();const o=S.folders.find(x=>x.id===f.dataset.f);menu(e.clientX,e.clientY,[{t:'Новая статья',f:()=>newNote(o.id)},{t:'Новая папка',f:()=>newFolder(o.id)},{t:'Переименовать',f:()=>renFolder(o)},'-',{t:'Удалить папку',d:1,f:()=>delFolder(o)}])}
  else if(tr){e.preventDefault();menu(e.clientX,e.clientY,[{t:'Новая статья',f:()=>newNote(null)},{t:'Новая папка',f:()=>newFolder(null)}])}
});
/* перетаскивание статей в папки */
let drag=null;
document.addEventListener('dragstart',e=>{const r=e.target.closest&&e.target.closest('.row.n');if(r){drag=r.dataset.n;r.classList.add('dragging');e.dataTransfer.setData('text/plain',drag);e.dataTransfer.effectAllowed='move'}});
document.addEventListener('dragend',()=>{drag=null;$$('.over,.dragging').forEach(x=>x.classList.remove('over','dragging'))});
document.addEventListener('dragover',e=>{if(!drag)return;const f=e.target.closest('.row.f'),tr=e.target.closest('#tree');if(f||tr){e.preventDefault();$$('.over').forEach(x=>x.classList.remove('over'));f&&f.classList.add('over')}});
document.addEventListener('drop',e=>{if(!drag)return;const f=e.target.closest('.row.f'),tr=e.target.closest('#tree');if(f||tr){e.preventDefault();const n=byId(drag);n.folder=f?f.dataset.f:null;save();render()}drag=null});

/* ---------- запуск ---------- */
document.documentElement.dataset.theme=localStorage.getItem('sh-kb-theme')||'';
$('#kbnew').onclick=()=>newNote(null);
$('#rbQuick').innerHTML=ic('search');$('#rbGraph').innerHTML=ic('graph');
$('.st-btn[data-act="nf"]').innerHTML=ic('folderPlus');
$('#modeBtn').onclick=()=>{edit=!edit;renderNav();renderDoc();if(edit)$('#src').focus()};
$$('#rail [data-demo]').forEach(b=>b.onclick=()=>toast('В тестовой странице открыт только раздел «База знаний»'));
const tb=$('#rbTheme');
const themeIcon=()=>{tb.innerHTML=ic(document.documentElement.dataset.theme==='dark'?'sun':'moon')};
tb.onclick=()=>{const d=document.documentElement.dataset.theme==='dark';document.documentElement.dataset.theme=d?'':'dark';localStorage.setItem('sh-kb-theme',d?'':'dark');themeIcon();toast(d?'Светлая тема':'Тёмная тема')};
themeIcon();
render();
