import pathlib, re

t = pathlib.Path(r"scripts/kb_seed.js").read_text(encoding="utf-8")
titles = set(re.findall(r"N\('([^']+)'", t))
links = set(m.group(1).strip() for m in re.finditer(r"\[\[([^\]|]+)(?:\|[^\]]*)?\]\]", t))
bad = links - titles
print("titles:", len(titles), "| links:", len(links))
print("broken:", bad if bad else "none")

html = pathlib.Path("kb-test.html").read_text(encoding="utf-8")
assert html.count("function seed(){") == 1
assert "Чек-лист начала смены" not in html, "old seed leaked"
assert html.count("topbar") >= 2
print("html OK")
