"""Localization checks.

1. Every English message id the backend translates has a Chinese entry with the same placeholders.
2. Built-in role resources exist for every language.
3. No CJK text outside the locale files (project rule: code and docs are English only).
"""
import ast
import re
import string
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from swarm import i18n  # noqa: E402
from swarm.roles import KEYS, builtin  # noqa: E402

CJK = re.compile(r"[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uff00-\uffef]")
# Files that may hold Chinese: locale data only.
ALLOWED = {"web/i18n.js"}
ALLOWED_DIRS = ("swarm/locales/zh/",)
SKIP_DIRS = {".venv", "data", "node_modules", "__pycache__", ".git", "archive", "vendor", ".claude", "media"}
TEXT_EXT = {".py", ".js", ".mjs", ".cjs", ".html", ".css", ".md", ".toml", ".json", ".sh", ".txt", ".yaml", ".yml"}
T_FUNCS = {"t", "t_"}


def fields(s: str) -> set[str]:
    return {f for _, f, _, _ in string.Formatter().parse(s) if f}


def msgids(path: Path) -> set[str]:
    """String literals passed to t()/self.t()/i18n.t()/t_(), constants named in such calls, and dict values
    looked up inside them."""
    tree = ast.parse(path.read_text(encoding="utf-8"))
    consts: dict[str, list[str]] = {}
    for node in ast.walk(tree):
        if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
            v, name = node.value, node.targets[0].id
            if isinstance(v, ast.Constant) and isinstance(v.value, str):
                consts.setdefault(name, []).append(v.value)
            elif isinstance(v, ast.Dict):
                consts.setdefault(name, []).extend(x.value for x in v.values if isinstance(x, ast.Constant) and isinstance(x.value, str))
            elif isinstance(v, (ast.Tuple, ast.List)):
                consts.setdefault(name, []).extend(x.value for x in v.elts if isinstance(x, ast.Constant) and isinstance(x.value, str))
    out: set[str] = set()
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call) or not node.args:
            continue
        f = node.func
        name = f.id if isinstance(f, ast.Name) else f.attr if isinstance(f, ast.Attribute) else None
        if name not in T_FUNCS and not (name == "pattern" and isinstance(f, ast.Attribute)):
            if not (isinstance(f, ast.Name) and f.id == "p"):
                continue
        a = node.args[0]
        if isinstance(a, ast.Constant) and isinstance(a.value, str):
            out.add(a.value)
        elif isinstance(a, ast.Name):
            out.update(consts.get(a.id, []))
        elif isinstance(a, ast.Subscript) and isinstance(a.value, ast.Name):
            out.update(consts.get(a.value.id, []))
        elif isinstance(a, ast.Call) and isinstance(a.func, ast.Attribute) and a.func.attr == "get" and isinstance(a.func.value, ast.Name):
            out.update(consts.get(a.func.value.id, []))
            out.update(x.value for x in a.args[1:] if isinstance(x, ast.Constant) and isinstance(x.value, str))
    return out


def test_catalog() -> None:
    ids: dict[str, str] = {}
    for f in sorted((ROOT / "swarm").rglob("*.py")):
        for m in msgids(f):
            ids.setdefault(m, str(f.relative_to(ROOT)))
    # ids used through loops the scan cannot see
    from swarm.orchestrator import FENCE_MARKERS, XKINDS
    from swarm.projects import GATE_MODES, REQ_MODES, TASK_MODES
    from swarm.rolestore import PERMISSIONS
    from swarm.runners import MODES
    from swarm.runners.fake import REFINE_RULES, VAGUE
    extra = [*FENCE_MARKERS, *XKINDS.values(), *GATE_MODES.values(), *REQ_MODES.values(), *TASK_MODES.values(),
             *PERMISSIONS.values(), *MODES.values(), *REFINE_RULES.values(), *VAGUE,
             "Interaction spec", "Interface contract", "Frontend implementation", "Backend implementation",
             "Acceptance tests", "Code and security review"]
    for m in extra:
        ids.setdefault(m, "(constant)")
    for lang in i18n.LANGS:
        if lang == "en":
            continue
        cat = i18n.catalog(lang)
        missing = [(m, src) for m, src in ids.items() if m not in cat]
        assert not missing, f"{lang}: {len(missing)} message ids have no translation, e.g. " + "; ".join(f"{s}: {m!r}" for m, s in missing[:8])
        wrong = [m for m in ids if fields(m) != fields(cat[m])]
        assert not wrong, f"{lang}: placeholders differ for {wrong[:5]}"
        unused = sorted(set(cat) - set(ids))
        if unused:
            print(f"note: {lang} has {len(unused)} catalog entries no code uses, e.g. {unused[:3]}")
    print(f"ok   catalog: {len(ids)} message ids translated")


def test_roles() -> None:
    for lang in i18n.LANGS:
        roles = builtin(lang)
        assert set(roles) == set(KEYS)
        for k, r in roles.items():
            assert r.name and r.description and r.system, (lang, k)
            assert (r.key == "architect") != ("list_agents" in r.system), (lang, k)   # the shared block goes to everyone but the architect
    assert builtin("zh")["architect"].name != builtin("en")["architect"].name
    print("ok   role texts in", ", ".join(i18n.LANGS))


def test_lang_helpers() -> None:
    assert i18n.norm("zh-CN") == "zh" and i18n.norm("EN") == "en" and i18n.norm(None) == "en" and i18n.norm("fr") == "en"
    s = i18n.t("Task {key}: {title}", "zh", key="T1", title="x")
    m = re.fullmatch(i18n.pattern("Task {key}: {title}", "zh", key=r"T\d+"), s)
    assert m and m.group("key") == "T1" and m.group("title") == "x"
    token = i18n.use("zh")
    try:
        assert i18n.t("Updated") == i18n.t("Updated", "zh") != "Updated"
    finally:
        i18n.reset(token)
    assert i18n.t("Updated") == "Updated"
    print("ok   language helpers")


def test_no_cjk() -> None:
    hits = []
    for f in ROOT.rglob("*"):
        rel = f.relative_to(ROOT).as_posix()
        if not f.is_file() or f.suffix not in TEXT_EXT or set(f.relative_to(ROOT).parts[:-1]) & SKIP_DIRS:
            continue
        if rel in ALLOWED or rel.startswith(ALLOWED_DIRS):
            continue
        for n, line in enumerate(f.read_text(encoding="utf-8", errors="replace").splitlines(), 1):
            if CJK.search(line):
                hits.append(f"{rel}:{n}")
    assert not hits, f"{len(hits)} lines with CJK text outside locale files: {hits[:10]}"
    print("ok   no CJK text outside locale files")


if __name__ == "__main__":
    test_lang_helpers()
    test_roles()
    test_catalog()
    test_no_cjk()
    print("OK")
