import re, pathlib

base = pathlib.Path(r"E:\Opencode\support-hub")
src = (base / "kb-1-obsidian.html").read_text(encoding="utf-8")
css = (base / "kb-test.css").read_text(encoding="utf-8")
seed = (base / "scripts" / "kb_seed.js").read_text(encoding="utf-8")

out = src

# 1) title
out = re.sub(r"<title>.*?</title>", "<title>База знаний — тест (стиль SUPPORT HUB)</title>", out, count=1)

# 2) swap the whole <style> block with our restyled css
out = re.sub(r"<style>.*?</style>", "<style>\n" + css.replace("\\", "\\\\") + "\n</style>", out, count=1, flags=re.S)

# 3) replace seed data with Support Hub content (between data marker and load())
i1 = out.index("/* ---------- данные ---------- */")
i2 = out.index("function load()")
out = out[:i1] + "/* ---------- данные: SUPPORT HUB ---------- */\nfunction seed(){\n" + seed + "}\n" + out[i2:]

# 4) new storage key so old demo data does not leak in
out = out.replace("const KEY='kb-obsidian-v1'", "const KEY='sh-kb-test-v1'", 1)

# 5) default open note
out = out.replace("n.title==='Чек-лист начала смены'", "n.title==='Жизненный цикл обращения'", 1)

# 6) app rail (как в SUPPORT HUB): разделы сверху, профиль внизу
def svg(paths):
    return ('<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" '
            'stroke-linecap="round" stroke-linejoin="round">' + paths + "</svg>")

FILE_IC = '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/>'
CLOCK_IC = '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'
BOOK_IC = '<path d="M4 5a2 2 0 0 1 2-2h13v16H6a2 2 0 0 0-2 2z"/><path d="M4 19V5"/>'
PANEL_IC = '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16"/>'

rail = (
    '<nav id="rail">\n'
    f'      <div class="rl-item" data-sec="queue">{svg(FILE_IC)}<span>Очередь обращений</span></div>\n'
    f'      <div class="rl-item" data-sec="history">{svg(CLOCK_IC)}<span>История обращений</span></div>\n'
    f'      <div class="rl-item act" data-sec="kb">{svg(BOOK_IC)}<span>База знаний</span></div>\n'
    f'      <div class="rl-item" data-sec="admin">{svg(PANEL_IC)}<span>Панель управления</span></div>\n'
    '      <div class="sp"></div>\n'
    '      <div class="rl-user" id="tbUser" title="Профиль"></div>\n'
    "    </nav>\n"
)
anchor = '<div id="app">'
assert anchor in out
out = out.replace(anchor, rail + anchor, 1)

# 7) remove the obsidian ribbon strip; its tools move into the KB panel
out = re.sub(r'<nav id="ribbon">.*?</nav>\s*', "", out, count=1, flags=re.S)

# 7a) tools row at the top of the KB panel (new note / quick switcher / graph / theme)
lhead = (
    '<div class="lhead">'
    '<button class="ib" id="rbNew" title="Новая заметка (Alt+N)"></button>'
    '<button class="ib" id="rbQuick" title="Быстрый переход (Ctrl+O)"></button>'
    '<button class="ib" id="rbGraph" title="Граф связей (Ctrl+G)"></button>'
    '<div class="sp"></div>'
    '<button class="ib" id="rbTheme" title="Светлая / тёмная тема"></button>'
    "</div>\n"
)
left_anchor = '<aside id="left">'
assert left_anchor in out
out = out.replace(left_anchor, left_anchor + "\n" + lhead, 1)

# 7b) sidebar toggle moves to the top nav bar of the doc area
out = out.replace(
    '<div id="nav"><div id="crumb"></div><div class="sp"></div><button class="ib" id="modeBtn"></button><button class="ib" id="rpBtn" title="Правая панель"></button></div>',
    '<div id="nav"><button class="ib" id="rbSide" title="Боковая панель"></button><div id="crumb"></div><div class="sp"></div><button class="ib" id="modeBtn"></button><button class="ib" id="rpBtn" title="Правая панель"></button></div>',
    1,
)

# 8) JS colors: avatar palette + graph node/stroke colors -> our palette
out = out.replace("'#8b6cef','#2fa39b','#d9822b','#d6578a'", "'#4f7fd9','#2fa39b','#d9822b','#d6578a'", 1)
out = out.replace("x.strokeStyle='#4a4a4a'", "x.strokeStyle='#9aa3b0'", 1)
out = out.replace("x.fillStyle=act?'#a48cf5'", "x.fillStyle=act?'#e2001a'", 1)

# 9) app chrome wiring: profile chip in rail, section clicks, theme toggle
old_tail = "renderRibbon();render();"
new_tail = (
    "document.body.dataset.theme=localStorage.getItem('sh-kb-theme')||'';\n"
    "const tbUser=$('#tbUser');\n"
    "if(tbUser){const uu=user(S.me);tbUser.innerHTML=`${av(S.me)}<b>${esc(uu.name)}</b><small>${esc(uu.role||'Оператор')}</small>`;tbUser.onclick=()=>toast('Профиль — в основном приложении')}\n"
    "$$('#rail .rl-item').forEach(el=>{if(!el.classList.contains('act'))el.onclick=()=>toast('В тестовой странице открыт только раздел «База знаний»')});\n"
    "renderRibbon();render();\n"
    "const tb=$('#rbTheme');if(tb)tb.onclick=()=>{const d=document.body.dataset.theme==='dark';document.body.dataset.theme=d?'':'dark';localStorage.setItem('sh-kb-theme',d?'':'dark');toast(d?'Светлая тема':'Тёмная тема')};"
)
assert old_tail in out, "tail not found"
out = out.replace(old_tail, new_tail, 1)

(base / "kb-test.html").write_text(out, encoding="utf-8")
print("kb-test.html written, bytes:", len(out.encode("utf-8")))
for token in ["rbTheme", "sh-kb-test-v1", "--ac:#e2001a", "Жизненный цикл обращения", "tbUser", "Павел Осипов", "Деплой обновлений"]:
    assert token in out, "missing: " + token
print("checks OK")
