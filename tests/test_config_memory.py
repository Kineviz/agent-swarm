"""Checks of stack profiles, memory approval, the workspace boundary and the Bash allowlist. Calls no model."""
import asyncio
import json
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from swarm import i18n  # noqa: E402
from swarm.orchestrator import Platform  # noqa: E402
from swarm.roles import ROLES  # noqa: E402
from swarm.runner import AgentContext  # noqa: E402
from swarm.runners.claude import ClaudeRunner  # noqa: E402
from swarm.stack import load  # noqa: E402


def test_stack_layers(ws: Path) -> None:
    (ws / ".swarm").mkdir()
    (ws / ".swarm" / "stack.toml").write_text(   # [paths] is a legacy table: ignored
        'name = "Our repo"\n[roles]\nfrontend = "- use pnpm, never npm"\n[paths]\nfrontend = ["apps/web/"]\n', encoding="utf-8")
    st = load("react-fastapi", ws)
    assert st.name == "Our repo" and st.sources == ["stacks/react-fastapi.toml", ".swarm/stack.toml"]
    fe = st.prompt_for("frontend")
    assert "TanStack Query" in fe and "never npm" in fe and "uv run pytest" in fe
    assert not hasattr(st, "paths")                            # a legacy [paths] table is ignored, not an error
    assert "apps/web/" not in st.prompt_for("architect") and "apps/web/" not in fe
    zh = st.prompt_for("architect", "zh")                     # the frame of the prompt follows the run's language
    assert i18n.t("## Stack and conventions ({name})", "zh", name="Our repo") in zh
    assert i18n.t("Common commands:", "zh") in zh
    print("stack layers OK")


async def test_memory_and_defaults(data: Path, ws: Path) -> None:
    p = Platform(data)
    proj = await p.create_project("Memory", str(ws), "react-fastapi")
    p.projects.set_policy(proj["id"], {"requirements": "off"})   # requirement assessment has its own tests
    run = await p.create_run("Test memory", str(ws), "demo", 5.0, stack="react-fastapi", project_id=proj["id"])
    lead = run.threads["t1"]
    tools = {t.name: t for t in run._tools_for(lead)}
    await tools["propose_memory"].handler({"scope": "project", "content": "API errors always return {code, message}"})
    await tools["propose_memory"].handler({"scope": "project", "content": "this one gets rejected"})
    run.resolve_memory("m1", True, "API errors always return a {code, message} shape")
    run.resolve_memory("m2", False)
    mem = (ws / ".swarm" / "memory.md").read_text(encoding="utf-8")
    assert "{code, message} shape" in mem and "rejected" not in mem
    assert mem.startswith("# Project memory")
    fe = await run.spawn("frontend", parent="t1")
    assert not hasattr(fe, "write_paths")                      # no per-member writable paths any more
    ctx_prompt = run._context_prompt(fe)
    assert "{code, message} shape" in ctx_prompt and "never npm" in ctx_prompt
    rev = await run.spawn("reviewer", parent="t1")
    assert rev.role.write_policy == "any" and "Write" in rev.role.builtin_tools and rev.role.bash_allow is None
    rows = {r["id"]: r for r in json.loads(await tools["list_agents"].handler({}))}
    assert rows[rev.id]["access"] == "read-write" and "write_paths" not in rows[rev.id], rows[rev.id]
    created = [e for e in p.bus.history(run.id) if e["type"] == "thread.created"]
    assert created and not any("write_paths" in e for e in created), created
    await p.shutdown()
    print("memory approval and injection OK")


def test_guards(ws: Path) -> None:
    def runner(role: str, lang: str = "en") -> ClaudeRunner:
        ctx = AgentContext("r", "t9", ROLES[role].name, ROLES[role], str(ws), str(ws / "shots"), lang=lang)
        return ClaudeRunner(ctx, [], lambda *a, **k: None)

    # every built-in role may change any file inside the workspace; nothing outside it
    for key in ("frontend", "reviewer", "security", "analyst"):
        r = runner(key)
        for path in (str(ws / "web/src/a.tsx"), "api/main.py", "webapp/x", "README.md"):
            assert r._check("Write", {"file_path": path}) is None, (key, path)
            assert r._check("Edit", {"file_path": path}) is None, (key, path)
        assert "outside the workspace" in r._check("Write", {"file_path": "../../etc/passwd"}), key
        assert "outside the workspace" in r._check("Edit", {"file_path": "/etc/hosts"}), key
        assert "inside the workspace" in r._check("Read", {"file_path": "/etc/passwd"}), key
        assert r._check("Bash", {"command": "git diff; rm -rf web"}) is None, key   # no allowlist; the sandbox still applies
    fe_zh = runner("frontend", "zh")                           # the guards answer in the run's language
    assert fe_zh._check("Write", {"file_path": "../../etc/passwd"}) == i18n.t(
        "Writing outside the workspace is not allowed: {path}", "zh", path="../../etc/passwd")
    print("workspace boundary for every role OK")


with tempfile.TemporaryDirectory() as d:
    root = Path(d)
    (root / "ws").mkdir()
    test_stack_layers(root / "ws")
    asyncio.run(test_memory_and_defaults(root / "data", root / "ws"))
    test_guards(root / "ws")
