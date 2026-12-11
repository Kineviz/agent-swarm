"""Several projects and project links: parallel runs, read-only shared paths, cross-project messages
(delivered directly / queued / reviewed by the user). Calls no model."""
import asyncio
import os
import sys
import tempfile
from pathlib import Path

os.environ.setdefault("SWARM_DEMO_SPEED", "40")
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from swarm.orchestrator import Platform  # noqa: E402
from swarm.roles import ROLES  # noqa: E402
from swarm.runner import AgentContext  # noqa: E402
from swarm.runners.claude import ClaudeRunner  # noqa: E402


async def drive(p: Platform, runs, until, limit=900):
    for _ in range(limit):
        await asyncio.sleep(0.05)
        for run in runs:
            for gid, fut in list(run.gates.items()):
                if not fut.done():
                    run.resolve_gate(gid, True)
        if until():
            return
    raise AssertionError("timed out")


async def main(root: Path) -> None:
    api_ws, web_ws = root / "api", root / "web"
    for ws in (api_ws, web_ws):
        (ws / "docs").mkdir(parents=True)
    (api_ws / "docs" / "openapi.md").write_text("GET /members?page=", encoding="utf-8")
    (api_ws / "src").mkdir()
    (api_ws / "src" / "secret.py").write_text("KEY=1", encoding="utf-8")
    (api_ws / "docs" / ".env").write_text("TOKEN=x", encoding="utf-8")

    p = Platform(root / "data")
    api = await p.create_project("Member service", str(api_ws), None, "Backend API")
    web = await p.create_project("Collab frontend", str(web_ws), None, "Web pages that call the member service")
    for proj in (api, web):   # only links are tested here; acceptance modes have their own tests
        p.projects.set_policy(proj["id"], {"tasks": "user", "gates": "user", "requirements": "off"})
    solo = await p.create_project("Unrelated project", None, None)
    link = p.projects.link(web["id"], api["id"], "the frontend calls the member service API", ["docs/"], ["docs/"], review=False)
    assert link["share_b"] == ["docs/"]
    try:
        p.projects.link(api["id"], web["id"], "", [], [], False)
        raise AssertionError("a duplicate link must be rejected")
    except ValueError:
        pass

    # 1. the other side is not running: the message is queued and delivered when its run starts
    r_web = await p.create_run("Comments support @mentions of members", None, "demo", 5.0, project_id=web["id"])
    await drive(p, [r_web], lambda: any(m["status"] == "queued" for m in p.projects.msgs_of(api["id"])))
    lead_tools = {t.name: t for t in r_web._tools_for(r_web.lead())}
    worker = await r_web.spawn("frontend", parent="t1")
    worker_tools = {t.name for t in r_web._tools_for(worker)}
    assert "send_to_project" in lead_tools and "send_to_project" not in worker_tools
    assert "read_linked_project" in worker_tools

    # read-only shared paths
    read = lead_tools["read_linked_project"].handler
    assert "page=" in await read({"project": "Member service", "path": "docs/openapi.md"})
    for bad in ("src/secret.py", "docs/.env", "../web/docs", "/etc/passwd"):
        try:
            await read({"project": "Member service", "path": bad})
            raise AssertionError(f"reading {bad} must be refused")
        except ValueError:
            pass
    try:
        await read({"project": "Unrelated project", "path": ""})
        raise AssertionError("a project without a link cannot be read")
    except ValueError:
        pass
    assert "## Linked projects" in r_web._context_prompt(r_web.lead()) and "Member service" in r_web._context_prompt(worker)

    # 2. both projects run at once: the queued message is delivered, the reply arrives directly
    r_api = await p.create_run("Add paging to the member API", None, "demo", 5.0, project_id=api["id"])
    assert r_api.workspace == api_ws.resolve() or r_api.workspace == api_ws
    await drive(p, [r_web, r_api], lambda: r_web.status == "idle" and r_api.status == "idle"
                and any(t.role.key == "security" for t in r_api.threads.values()))
    api_in = [e for e in p.bus.history(r_api.id) if e["type"] == "message" and e["kind"] == "xproject"]
    web_in = [e for e in p.bus.history(r_web.id) if e["type"] == "message" and e["kind"] == "xproject"]
    assert any(e["frm"] == f"project:{web['id']}" and "Type: Suggestion" in e["text"] for e in api_in), api_in
    assert any(e["frm"] == f"project:{api['id']}" and "Type: Reply" in e["text"] for e in web_in), web_in
    statuses = {m["status"] for m in p.projects.msgs_of(api["id"])}
    assert statuses == {"delivered"}, statuses

    # 3. a project has at most one active run at a time; a finished one is wrapped up
    r_web2 = await p.create_run("One more requirement", None, "demo", 5.0, project_id=web["id"])
    assert r_web.closed and p.live_run(web["id"]) is r_web2

    # 4. reviewed link: messages wait, are delivered after the user approves; a rejection notifies the sender
    p.projects.unlink(link["id"])
    p.projects.link(web["id"], api["id"], "needs review", [], [], review=True)
    send = {t.name: t for t in r_web2._tools_for(r_web2.lead())}["send_to_project"].handler
    assert "needs the user's review" in await send({"project": "Member service", "kind": "question", "content": "What is the page size limit?"})
    pending = [m for m in p.projects.pending_reviews()]
    assert len(pending) == 1
    m = await p.resolve_xmsg(pending[0]["id"], True)
    assert m["status"] == "delivered" and m["to_run"] == r_api.id
    await send({"project": "Member service", "kind": "suggestion", "content": "Switch to cursor paging"})
    m = await p.resolve_xmsg(p.projects.pending_reviews()[0]["id"], False, "Not yet")
    assert m["status"] == "rejected"
    assert any("I stopped your message" in e["text"] for e in p.bus.history(r_web2.id) if e["type"] == "message")

    # 5. message count limit
    for _ in range(10):
        try:
            await send({"project": "Member service", "kind": "info", "content": "x"})
        except ValueError as e:
            assert "you cannot send more" in str(e)
            break
    else:
        raise AssertionError("the cross-project message limit should trigger")

    errors = [e for r in (r_web, r_api, r_web2) for e in p.bus.history(r.id) if e["type"] == "error"]
    assert not errors, errors
    await p.shutdown()
    print("projects and project links OK")


def test_read_guard(root: Path) -> None:
    ws = root / "guard"
    ws.mkdir()
    ctx = AgentContext("r", "t9", "Frontend", ROLES["frontend"], str(ws), str(ws / "shots"))
    fe = ClaudeRunner(ctx, [], lambda *a, **k: None)
    assert fe._check("Read", {"file_path": str(ws / "web/a.ts")}) is None
    assert "read_linked_project" in fe._check("Read", {"file_path": str(root / "api" / "docs" / "openapi.md")})
    assert fe._check("Grep", {"pattern": "x", "path": "/etc"}) is not None
    assert fe._check("Glob", {"pattern": "**/*.ts"}) is None
    print("reads are limited to the workspace OK")


with tempfile.TemporaryDirectory() as d:
    asyncio.run(main(Path(d)))
    test_read_guard(Path(d))
