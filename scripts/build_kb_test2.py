import re, pathlib

base = pathlib.Path(r"E:\Opencode\support-hub")
src = (base / "kb-1-obsidian.html").read_text(encoding="utf-8")
seed = (base / "scripts" / "kb_seed.js").read_text(encoding="utf-8")

out = src

# ---------- 1) seed: наша база знаний (контент) ----------
i1 = out.index("/* ---------- данные ---------- */")
i2 = out.index("function load()")
out = out[:i1] + "/* ---------- данные ---------- */\nfunction seed(){\n" + seed + "}\n" + out[i2:]

# ---------- 2) ключ хранилища и статья по умолчанию ----------
out = out.replace("const KEY='kb-obsidian-v1'", "const KEY='sh-kb-test-v3'", 1)
out = out.replace("n.title==='Чек-лист начала смены'", "n.title==='Жизненный цикл обращения'", 1)

# ---------- 3) бар приложения слева + лента инструментов наверх ----------
apprail = (
    '<nav id="apprail">\n'
    '      <div class="brand">s<span>&bull;</span></div>\n'
    '      <button class="ar" data-demo title="Очередь обращений"><svg viewBox="0 0 24 24"><path d="M3 13h4l2 3h6l2-3h4"/><path d="M5 5h14l2 8v6H3v-6l2-8Z"/></svg></button>\n'
    '      <button class="ar" data-demo title="История обращений"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/></svg></button>\n'
    '      <button class="ar on" title="База знаний"><svg viewBox="0 0 24 24"><path d="M4 19V6a2 2 0 0 1 2-2h13v15H6a2 2 0 0 0-2 2Zm0 0a2 2 0 0 0 2 2h13"/><path d="M9 8h6M9 11h6"/></svg></button>\n'
    '      <button class="ar" data-demo title="Панель управления"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3.2"/><path d="M19.4 13.5a7.6 7.6 0 0 0 0-3l2-1.5-2-3.4-2.3 1a7.6 7.6 0 0 0-2.6-1.5L14 2.6h-4L9.5 5a7.6 7.6 0 0 0-2.6 1.5l-2.3-1-2 3.4 2 1.5a7.6 7.6 0 0 0 0 3l-2 1.5 2 3.4 2.3-1a7.6 7.6 0 0 0 2.6 1.5l.5 2.7h4l.5-2.7a7.6 7.6 0 0 0 2.6-1.5l2.3 1 2-3.4-2-1.5Z"/></svg></button>\n'
    '    </nav>\n'
    '    <div id="frame">\n'
    '      <header id="topribbon">\n'
    '        <button class="ib" id="rbSide" title="Боковая панель"></button>\n'
    '        <button class="ib" id="rbNew" title="Новая заметка (Alt+N)"></button>\n'
    '        <button class="ib" id="rbQuick" title="Быстрый переход (Ctrl+O)"></button>\n'
    '        <button class="ib" id="rbGraph" title="Граф связей (Ctrl+G)"></button>\n'
    '        <div class="sp"></div>\n'
    '        <span id="tbTitle">Support Hub &middot; База знаний</span>\n'
    '      </header>\n'
)
out = out.replace('<div id="shell">', '<div id="shell">\n' + apprail, 1)

# убрать вертикальную ленту из #app
out = re.sub(r'<nav id="ribbon">.*?</nav>\s*', "", out, count=1, flags=re.S)

# закрыть #frame после статус-бара
old_close = '<div id="status"></div>\n</div>'
assert old_close in out, "close anchor not found"
out = out.replace(old_close, '<div id="status"></div>\n</div>\n</div>', 1)

# ---------- 4) CSS: каркас на бар + рамку, стили бара и верхней ленты ----------
out = out.replace(
    "#shell{display:flex;flex-direction:column;height:100vh}",
    "#shell{display:flex;height:100vh}\n"
    "#frame{flex:1;display:flex;flex-direction:column;min-width:0}",
    1,
)
old_ribbon_css = (
    "#ribbon{width:44px;background:var(--bg2);border-right:1px solid var(--bd);"
    "display:flex;flex-direction:column;align-items:center;gap:4px;padding:8px 0;flex:none}\n"
    "#ribbon .ib{width:34px;height:32px}"
)
assert old_ribbon_css in out, "ribbon css not found"
new_css = (
    "#apprail{width:60px;flex:none;background:#17191d;display:flex;flex-direction:column;align-items:center;gap:10px;padding:14px 0 12px;z-index:5}\n"
    "#apprail .brand{font:800 26px/1 Manrope,Inter,sans-serif;letter-spacing:-3px;color:#fff;margin-bottom:14px}\n"
    "#apprail .brand span{color:#e2001a;font-size:18px;vertical-align:top}\n"
    ".ar{width:40px;height:40px;border-radius:10px;color:#8a8a8a;display:grid;place-items:center}\n"
    ".ar:hover{color:#eaeaea;background:#ffffff14}\n"
    ".ar.on{color:#fff;background:#ffffff19}\n"
    ".ar svg{width:20px;height:20px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}\n"
    "#topribbon{height:38px;flex:none;background:var(--bg2);border-bottom:1px solid var(--bd);display:flex;align-items:center;gap:2px;padding:0 8px}\n"
    "#topribbon .ib{width:30px;height:26px}\n"
    "#tbTitle{color:var(--fa);font-size:12px;letter-spacing:.02em}"
)
out = out.replace(old_ribbon_css, new_css, 1)

# отступ левой панели в мобильном режиме: 44px -> 60px
out = out.replace("position:absolute;left:44px", "position:absolute;left:60px", 1)

# ---------- 5) JS: клики по разделам бара ----------
old_tail = "renderRibbon();render();"
new_tail = (
    "renderRibbon();render();\n"
    "$$('#apprail .ar[data-demo]').forEach(b=>b.onclick=()=>toast('В тестовой версии открыт только раздел «База знаний»'));"
)
assert old_tail in out, "tail not found"
out = out.replace(old_tail, new_tail, 1)

(base / "kb-test.html").write_text(out, encoding="utf-8")
print("kb-test.html written, bytes:", len(out.encode("utf-8")))
for token in ["apprail", "topribbon", "sh-kb-test-v3", "Жизненный цикл обращения", "tbTitle"]:
    assert token in out, "missing: " + token
assert 'id="ribbon"' not in out
print("checks OK")
