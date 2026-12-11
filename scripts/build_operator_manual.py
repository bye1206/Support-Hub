"""Build a self-contained HTML operator manual from the Markdown source."""

from pathlib import Path

import markdown

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "ИНСТРУКЦИЯ_ОПЕРАТОРА_SUPPORT_HUB.md"
TARGET = ROOT / "ИНСТРУКЦИЯ_ОПЕРАТОРА_SUPPORT_HUB.html"

STYLE = """
:root { color-scheme: light; --ink:#17202a; --muted:#5d6b7a; --line:#d9e0e7;
  --accent:#b42318; --soft:#f6f8fa; --card:#fff; }
* { box-sizing: border-box; }
body { margin:0; color:var(--ink); background:#eef2f5;
  font:16px/1.55 "Segoe UI", Arial, sans-serif; }
header { background:#1f2933; color:#fff; padding:28px 8vw 22px; }
header p { max-width:980px; color:#d5dde5; }
main { max-width:980px; margin:0 auto; padding:28px 22px 64px; }
h1 { font-size:30px; line-height:1.2; margin:0 0 8px; }
h2 { margin:34px 0 12px; padding-top:18px; border-top:2px solid var(--line);
  font-size:24px; scroll-margin-top:16px; }
h3 { margin:24px 0 8px; font-size:18px; }
p, li { overflow-wrap:anywhere; }
a { color:#9f1d14; }
blockquote { margin:14px 0; padding:10px 14px; border-left:4px solid var(--accent);
  background:#fff4f2; }
table { width:100%; border-collapse:collapse; margin:14px 0 22px; background:var(--card);
  box-shadow:0 1px 2px rgba(16,24,40,.06); }
th, td { border:1px solid var(--line); padding:8px 10px; vertical-align:top; text-align:left; }
th { background:#f3f6f8; }
code { font-family:Consolas, monospace; font-size:.92em; background:#f3f4f6; padding:1px 4px; }
pre { background:#17202a; color:#f8fafc; padding:14px; overflow:auto; border-radius:8px; }
pre code { background:transparent; color:inherit; padding:0; }
ul, ol { padding-left:1.3em; }
.note { color:var(--muted); }
@media print { body { background:#fff; } header { background:#fff; color:#000; }
  header p { color:#333; } a { color:#000; text-decoration:none; }
  h2 { break-after:avoid; } table, pre, blockquote { break-inside:avoid; } }
"""


def main() -> None:
    body = markdown.markdown(
        SOURCE.read_text(encoding="utf-8"),
        extensions=["tables", "fenced_code", "sane_lists", "toc"],
        extension_configs={"toc": {"permalink": False}},
    )
    html = f"""<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Support Hub — инструкция оператора</title>
<style>{STYLE}</style>
</head>
<body>
<header>
  <h1>Support Hub — инструкция оператора</h1>
  <p>Откройте этот файл в браузере. Для печати или PDF используйте меню браузера: Ctrl+P.</p>
</header>
<main>
{body}
</main>
</body>
</html>
"""
    TARGET.write_text(html, encoding="utf-8")
    print(TARGET)


if __name__ == "__main__":
    main()
