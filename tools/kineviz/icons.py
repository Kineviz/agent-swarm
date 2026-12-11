"""Subsets the icons the swarm graph uses from Tabler Icons (MIT) into web/vendor/role-icons.woff and the glyph map role-icons.json.

To change icons: edit ICONS below (keys are the names used by the graph, values are Tabler icon names, see https://tabler.io/icons), then run build.sh.
Requires fontTools: python3 -m pip install fonttools
"""
import json
import re
import sys
from pathlib import Path

from fontTools import subset

ICONS = {
    "user": "user",                    # you
    "architect": "hierarchy-2",        # org chart
    "ux": "palette",
    "backend": "server-2",
    "frontend": "browser",
    "qa": "test-pipe",
    "reviewer": "git-pull-request",
    "security": "shield-lock",
    "devops": "rocket",
    "docs": "file-text",
    "analyst": "zoom-question",        # Requirements Analyst: magnifier
    "custom": "puzzle",                # generic icon shared by custom roles
    "ext": "affiliate",                # linked project
    # Claude Code sessions page
    "folder": "folder",                # a project group
    "terminal": "terminal-2",          # a CLI session
    "vscode": "brand-vscode",          # a VS Code session
    "subagent": "robot",               # a subagent of a session
}

src = Path("node_modules/@tabler/icons-webfont")
vendor = Path(sys.argv[1] if len(sys.argv) > 1 else "../../web/vendor")
css = (src / "dist/tabler-icons.css").read_text()
glyphs = {}
for key, name in ICONS.items():
    m = re.search(r"\.ti-" + re.escape(name) + r':before\s*\{\s*content:\s*"\\([0-9a-f]+)"', css)
    if not m:
        sys.exit(f"Tabler has no icon named {name}")
    glyphs[key] = chr(int(m.group(1), 16))

opts = subset.Options()
opts.flavor = "woff"
opts.layout_features = []
opts.notdef_outline = True
font = subset.load_font(str(src / "dist/fonts/tabler-icons.ttf"), opts)
sub = subset.Subsetter(opts)
sub.populate(unicodes=[ord(c) for c in glyphs.values()])
sub.subset(font)
subset.save_font(font, str(vendor / "role-icons.woff"), opts)
(vendor / "role-icons.json").write_text(json.dumps(glyphs, ensure_ascii=False, indent=1) + "\n")
(vendor / "role-icons.LICENSE").write_text("Tabler Icons " + json.loads((src / "package.json").read_text())["version"]
                                           + " (https://tabler.io/icons)\n\n" + (src / "LICENSE").read_text())
print(f"Icon font: {len(glyphs)} icons, {(vendor / 'role-icons.woff').stat().st_size} bytes")
