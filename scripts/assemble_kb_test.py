import pathlib

base = pathlib.Path(r"E:\Opencode\support-hub")

shell = (base / "scripts" / "kb_test_shell.html").read_text(encoding="utf-8")
css = (base / "kb-test.css").read_text(encoding="utf-8")
seed = (base / "scripts" / "kb_seed.js").read_text(encoding="utf-8")
app = ""
for part in ["kb_test_app1.js", "kb_test_app2.js", "kb_test_app3.js"]:
    app += (base / "scripts" / part).read_text(encoding="utf-8")

out = shell
out = out.replace("/*__CSS__*/", css)
out = out.replace("/*__SEED__*/", seed)
out = out.replace("/*__APP__*/", app)

(base / "kb-test.html").write_text(out, encoding="utf-8")
print("kb-test.html written, bytes:", len(out.encode("utf-8")))

# sanity
assert "/*__" not in out, "placeholder left"
assert out.count("function seed(){") == 1
assert "Жизненный цикл обращения" in out
assert "sh-kb-test-v2" in out
assert "rating-badge gold" in out
assert "data-theme=dark] .kb-sidebar" in out
print("checks OK")
