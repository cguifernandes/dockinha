"""Gera ui/icons.js e ui/icons/preview.html a partir de ui/icons/*.svg.

Uso: python scripts/icons.py
"""
import json, pathlib, re

ROOT = pathlib.Path(__file__).resolve().parent.parent
ICONS = ROOT / "ui" / "icons"
TEMPLATE = ROOT / ".claude" / "skills" / "icon-set-generator" / "references" / "preview-template.md"

spec = json.loads((ICONS / "style-spec.json").read_text(encoding="utf-8"))
body = {n: re.search(r"<svg[^>]*>(.*)</svg>", (ICONS / f"{n}.svg").read_text(encoding="utf-8"), re.S)[1].strip()
        for n in spec["icons"]}

(ROOT / "ui" / "icons.js").write_text(
    "// Gerado por scripts/icons.py a partir de ui/icons/*.svg. Não editar à mão.\n"
    "const ICON_SET = " + json.dumps(body, indent=2, ensure_ascii=False) + ";\n", encoding="utf-8")

print(f"{len(body)} ícones -> ui/icons.js")

# A prévia usa o modelo da skill icon-set-generator, se ela estiver instalada.
if not TEMPLATE.exists():
    raise SystemExit("prévia pulada: skill icon-set-generator não instalada")

svg = lambda size, b: (f'<svg xmlns="http://www.w3.org/2000/svg" width="{size}" height="{size}" viewBox="0 0 24 24" fill="none" '
                       f'stroke="currentColor" stroke-width="{spec["strokeWidth"]}" stroke-linecap="round" stroke-linejoin="round">{b}</svg>')
cards = lambda size: "\n".join(f'  <div class="icon-card">{svg(size, b)}<span class="label">{n}</span></div>' for n, b in body.items())
html = TEMPLATE.read_text(encoding="utf-8").split("```html\n", 1)[1].split("\n```", 1)[0]
parts = re.split(r"  <!-- REPEAT FOR EACH ICON -->.*?<!-- END REPEAT -->", html, flags=re.S)
html = parts[0] + cards(24) + parts[1] + cards(48) + parts[2] + cards(48) + parts[3]
for k, v in {"PROJECT_NAME": "dockinha", "ICON_COUNT": len(body), "PRESET": spec["preset"], "DATE": spec["generated"],
             "GRID": 24, "GRID_2X": 48, "STROKE_WIDTH": spec["strokeWidth"], "STROKE_LINECAP": spec["strokeLinecap"],
             "STROKE_LINEJOIN": spec["strokeLinejoin"], "CORNER_RADIUS": spec["cornerRadius"], "PADDING": spec["padding"]}.items():
    html = html.replace("{{%s}}" % k, str(v))
(ICONS / "preview.html").write_text(html.replace('<html lang="en">', '<html lang="pt-BR">'), encoding="utf-8")
print("prévia -> ui/icons/preview.html")
