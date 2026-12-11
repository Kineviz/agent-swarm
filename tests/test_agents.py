"""What the member panel relies on: editable role settings, members proposing role improvements, task owners,
the user assigning tasks directly, per-language role texts. Calls no model."""
import asyncio
import json
import os
import sys
import tempfile
from pathlib import Path

os.environ.setdefault("SWARM_DEMO_SPEED", "40")
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from swarm import i18n  # noqa: E402
from swarm.orchestrator import Platform  # noqa: E402
from swarm.roles import ROLES, builtin  # noqa: E402
from swarm.rolestore import RoleStore  # noqa: E402


def expect_error(fn, words: str) -> None:
    try:
        fn()
    except ValueError as e:
        assert words in str(e), e
        return
    raise AssertionError(f"expected an error: {words}")


async def until(cond, limit=600):
    for _ in range(limit):
        if cond():
            return
        await asyncio.sleep(0.05)
    raise AssertionError("timed out")


def test_store(root: Path) -> None:
    rs = RoleStore(root / "roles.json")
    rs.update("frontend", {"model": "claude-opus-5-5", "effort": "high"}, "test")
    fe = rs.spec("frontend")
    assert fe.model == "claude-opus-5-5" and fe.effort == "high"
    # every built-in role may write anywhere in the workspace and run any command (inside the sandbox)
    for key in ("frontend", "reviewer", "security", "analyst"):
        r = rs.spec(key)
        assert r.write_policy == "any" and r.bash_allow is None and {"Write", "Edit", "Bash"} <= set(r.builtin_tools), key
        assert rs.view(key)["permission"] == "open" and not hasattr(r, "default_write_paths"), key
    # model and effort are shared by every language; the built-in texts follow the language
    zh = rs.spec("frontend", "zh")
    assert zh.model == "claude-opus-5-5" and zh.effort == "high"
    assert zh.name == builtin("zh")["frontend"].name != ROLES["frontend"].name
    assert rs.view("frontend", "zh")["builtin"]["system"] == builtin("zh")["frontend"].system.strip()
    # persisted
    assert RoleStore(root / "roles.json").spec("frontend").model == "claude-opus-5-5"
    # permission fields, writable paths (gone) and invalid values cannot be changed
    expect_error(lambda: rs.update("frontend", {"write_policy": "readonly"}, "x"), "Cannot change write_policy")
    for key in ("frontend", "reviewer"):
        expect_error(lambda: rs.update(key, {"default_write_paths": ["src/"]}, "x"),
                     "Cannot change default_write_paths (editable: description, model, effort, prompt)")
    expect_error(lambda: rs.update("qa", {"model": "gpt-9"}, "x"), "The model must be one of")
    # setting a field back to its built-in value is not an override; restore the built-in settings
    rs.update("frontend", {"model": ROLES["frontend"].model}, "test")
    assert rs.view("frontend")["changed"] == ["effort"]
    rs.reset("frontend")
    assert rs.view("frontend")["changed"] == [] and len(rs.view("frontend")["history"]) == 3
    assert rs.spec("frontend").effort == ROLES["frontend"].effort
    print("role settings store OK")


def test_store_languages(root: Path) -> None:
    """Texts of built-in roles are edited per language; model and effort are shared; reset clears every language."""
    f = root / "langs.json"
    rs = RoleStore(f)
    en, zh = ROLES["backend"], builtin("zh")["backend"]
    rs.update("backend", {"description": "Backend, edited in English", "system": "English prompt"}, "test", lang="en")
    assert rs.spec("backend", "en").description == "Backend, edited in English" and rs.spec("backend", "en").system == "English prompt"
    assert rs.spec("backend", "zh").description == zh.description and rs.spec("backend", "zh").system == zh.system   # en edit not in zh
    assert rs.view("backend", "en")["changed"] == ["description", "system"] and rs.view("backend", "zh")["changed"] == []
    token = i18n.use("zh")             # without lang the request's language is used
    try:
        rs.update("backend", {"description": "Backend, edited in the Chinese UI", "model": "claude-haiku-5-5"}, "test")
        assert rs.view("backend")["changed"] == ["description", "model"]
    finally:
        i18n.reset(token)
    assert rs.spec("backend", "zh").description == "Backend, edited in the Chinese UI"
    assert rs.spec("backend", "en").description == "Backend, edited in English"                                       # zh edit not in en
    assert rs.spec("backend", "zh").system == zh.system and rs.spec("backend", "en").system == "English prompt"
    assert rs.spec("backend", "en").model == rs.spec("backend", "zh").model == "claude-haiku-5-5"                     # shared
    assert [h.get("lang") for h in rs.view("backend")["history"][:2]] == ["zh", "en"]
    # persisted per language
    again = RoleStore(f)
    assert again.spec("backend", "en").description == "Backend, edited in English"
    assert again.spec("backend", "zh").description == "Backend, edited in the Chinese UI"
    # setting the zh text back to the zh built-in removes only that override
    rs.update("backend", {"description": zh.description}, "test", lang="zh")
    assert rs.view("backend", "zh")["changed"] == ["model"] and rs.view("backend", "en")["changed"] == ["description", "model", "system"]
    rs.update("backend", {"description": "Backend, edited in the Chinese UI"}, "test", lang="zh")
    # reset clears every language, and the history keeps every text it dropped (one entry per language)
    n = len(rs.view("backend")["history"])
    rs.reset("backend")
    logged = rs.view("backend")["history"][:3]
    assert len(rs.view("backend")["history"]) == n + 3, rs.view("backend")["history"][:4]
    by_lang = {h.get("lang"): h["before"] for h in logged}
    assert by_lang[None] == {"model": "claude-haiku-5-5"}
    assert by_lang["en"] == {"description": "Backend, edited in English", "system": "English prompt"}
    assert by_lang["zh"] == {"description": "Backend, edited in the Chinese UI"}
    for lang, base in (("en", en), ("zh", zh)):
        r = rs.spec("backend", lang)
        assert (r.description, r.system, r.model) == (base.description, base.system, base.model), lang
        assert rs.view("backend", lang)["changed"] == [], lang
    assert RoleStore(f).spec("backend", "zh").description == zh.description
    print("per-language role texts OK")


def test_store_migration(root: Path) -> None:
    """A roles.json written before localization and before writable paths were dropped is brought up to date."""
    f = root / "legacy.json"
    custom = {"name": "Legacy role", "description": "Old custom role", "system": "You are an old role.", "model": "claude-sonnet-5-5",
              "effort": None, "permission": "scoped", "default_write_paths": ["web/"], "on_demand": False, "created": 1.0}
    prop = {"role": "qa", "reason": "r", "by": "QA", "run_id": "r1", "thread_id": "t2", "status": "pending", "ts": 1.0}
    f.write_text(json.dumps({
        "overrides": {"qa": {"effort": "low", "description": "Legacy description (was written in Chinese)", "default_write_paths": ["tests/"]},
                      "frontend": {"default_write_paths": ["web/"]}},
        "history": [], "disabled": {}, "custom": {"legacy": custom},
        "proposals": {"rp-1": {**prop, "id": "rp-1", "changes": {"default_write_paths": ["x/"]}, "before": {"default_write_paths": ["tests/"]}},
                      "rp-2": {**prop, "id": "rp-2", "changes": {"system": "Legacy proposed prompt", "default_write_paths": ["x/"]},
                               "before": {"system": "old", "default_write_paths": ["tests/"]}}}}), encoding="utf-8")
    rs = RoleStore(f)
    # legacy text overrides were Chinese: they move to the zh texts; shared fields stay
    assert rs.spec("qa", "zh").description == "Legacy description (was written in Chinese)"
    assert rs.spec("qa", "en").description == ROLES["qa"].description
    assert rs.spec("qa", "en").effort == rs.spec("qa", "zh").effort == "low"
    assert rs.view("qa", "zh")["changed"] == ["description", "effort"] and rs.view("qa", "en")["changed"] == ["effort"]
    # writable paths are dropped everywhere; an override left empty disappears
    assert rs.view("frontend")["changed"] == [] and "default_write_paths" not in json.dumps(rs._d)
    # a custom role limited to paths becomes read-write
    spec = rs.spec("legacy")
    assert spec.write_policy == "any" and spec.bash_allow is None and rs.view("legacy")["permission"] == "open"
    # a proposal of writable paths only is rejected; the other one keeps its prompt
    assert rs.get_proposal("rp-1")["status"] == "rejected" and [p["id"] for p in rs.pending()] == ["rp-2"]
    assert rs.get_proposal("rp-2")["changes"] == {"system": "Legacy proposed prompt"}
    # a legacy proposal has no language: approved, it applies to zh (it was written in Chinese)
    rs.resolve("rp-2", True)
    assert rs.spec("qa", "zh").system == "Legacy proposed prompt" and rs.spec("qa", "en").system == ROLES["qa"].system
    print("roles.json migration OK")


def test_store_names(root: Path) -> None:
    """Role names are unique across languages: a custom role cannot take a built-in role's name in any language."""
    rs = RoleStore(root / "names.json")
    body = {"key": "mine", "description": "d", "system": "s", "model": "claude-sonnet-5-5", "permission": "readonly"}
    for lang in ("en", "zh"):
        for name in (builtin(lang)["backend"].name, " " + builtin(lang)["qa"].name.upper() + " "):
            expect_error(lambda: rs.create({**body, "name": name}), "is already used by another role")
    rs.create({**body, "name": "Mine"})
    expect_error(lambda: rs.update("mine", {"name": builtin("zh")["reviewer"].name}, "x"), "is already used by another role")
    rs.update("mine", {"name": "Mine"}, "x")                                   # its own name is fine
    rs.create({**body, "key": "mine2", "name": "Mine 2", "permission": "scoped"})   # legacy alias of "open"
    assert rs.spec("mine2").write_policy == "any" and rs.view("mine2")["permission"] == "open"
    expect_error(lambda: rs.create({**body, "key": "mine3", "name": "Mine 3", "default_write_paths": ["web/"]}),
                 "Cannot set default_write_paths")
    print("role names unique across languages OK")


async def test_run(root: Path) -> None:
    p = Platform(root / "data")
    p.update_role("qa", {"model": "claude-haiku-5-5"})
    proj = await p.create_project("Member panel", None, None)
    p.projects.set_policy(proj["id"], {"tasks": "user", "gates": "user", "requirements": "off"})   # requirement assessment has its own tests
    run = await p.create_run("Add search to the member list", None, "demo", 5.0, project_id=proj["id"])

    async def approve_gates():
        while not run.closed:
            for gid, fut in list(run.gates.items()):
                if not fut.done():
                    run.resolve_gate(gid, True)
            await asyncio.sleep(0.05)
    gates = asyncio.create_task(approve_gates())
    await until(lambda: run.status == "idle" and any(t.role.key == "security" for t in run.threads.values()))

    # newly started members use the changed settings
    qa = next(t for t in run.threads.values() if t.role.key == "qa")
    assert qa.role.model == "claude-haiku-5-5"
    # the architect put the task id in the task description, so the task got its owner automatically
    owners = {k: run.threads[v["owner"]].role.key for k, v in run.tasks.items() if v["owner"]}
    assert owners.get("T1") == "ux" and owners.get("T3") == "frontend" and owners.get("T5") == "qa", owners
    assert owners.get("T4") == "backend", owners  # handed to an existing member with send_message

    # the user assigns a task directly: on the board, delivered, the member moves it to review
    fe = next(t for t in run.threads.values() if t.role.key == "frontend")
    key = await run.user_task(fe.id, "Add an illustration to the empty state", "Show an illustration when the member list under web/ is empty")
    assert run.tasks[key]["owner"] == fe.id
    await until(lambda: run.tasks[key]["status"] == "review")

    # no per-member writable paths: every member, security review included, may write anywhere in the workspace
    assert not hasattr(run, "set_write_paths") and not hasattr(fe, "write_paths")
    sec = next(t for t in run.threads.values() if t.role.key == "security")
    assert sec.role.write_policy == "any" and not hasattr(sec.runner.ctx, "write_paths")

    # ask a member to look back at its role -> proposal -> the user edits and approves -> applies at the next start
    await run.refine_role(fe.id, "self", "narrow-screen issues")
    await until(lambda: any(x["role"] == "frontend" for x in p.roles.pending()))
    prop = next(x for x in p.roles.pending() if x["role"] == "frontend")
    assert "390px" in prop["changes"]["system"] and prop["by"] == "Frontend"
    edited = prop["changes"]["system"] + "\n- a rule I added"
    p.resolve_role_proposal(prop["id"], True, {"system": edited})
    assert p.roles.spec("frontend").system.endswith("a rule I added")
    fe2 = await run.spawn("frontend", parent=run.lead().id)
    assert fe2.role.system.endswith("a rule I added") and fe.role.system == ROLES["frontend"].system

    # the architect looks back at another role; ordinary members cannot propose changes to other roles
    await run.refine_role(qa.id, "lead")
    await until(lambda: any(x["role"] == "qa" for x in p.roles.pending()))
    p.resolve_role_proposal(next(x for x in p.roles.pending() if x["role"] == "qa")["id"], False)
    tool = {t.name: t for t in run._tools_for(fe)}["propose_role_update"].handler
    try:
        await tool({"role": "qa", "append": "x", "reason": "y"})
        raise AssertionError("ordinary members cannot propose changes to other roles")
    except ValueError as e:
        assert "your own role" in str(e)

    events = p.bus.history(run.id)
    assert any(e["type"] == "role.proposed" for e in events)
    assert any(e["type"] == "role.updated" and e.get("approved") for e in events)
    assert not [e for e in events if e["type"] == "error"]
    gates.cancel()
    await p.shutdown()
    print("member panel OK")


async def test_zh_proposal(root: Path) -> None:
    """A role proposal from a run in Chinese applies to the Chinese texts only."""
    p = Platform(root / "data-zh")
    proj = await p.create_project("Proposal in zh", None, None)
    p.projects.set_policy(proj["id"], {"requirements": "off"})
    run = await p.create_run("", None, "demo", 5.0, project_id=proj["id"], lang="zh")
    fe = await run.spawn("frontend", parent="user")
    assert fe.name == builtin("zh")["frontend"].name
    await run.refine_role(fe.id, "self")
    await until(lambda: any(x["role"] == "frontend" for x in p.roles.pending()))
    prop = next(x for x in p.roles.pending() if x["role"] == "frontend")
    rule = i18n.t("Dropdowns and popovers must hug the edge and scroll at 390px width; take a screenshot yourself before submitting.", "zh")
    assert prop["lang"] == "zh" and prop["changes"]["system"].endswith(rule), prop
    p.resolve_role_proposal(prop["id"], True)
    assert p.roles.spec("frontend", "zh").system.endswith(rule)
    assert p.roles.spec("frontend", "en").system == ROLES["frontend"].system                # the English prompt is untouched
    assert p.roles.view("frontend", "zh")["changed"] == ["system"] and p.roles.view("frontend", "en")["changed"] == []
    await run.stop()
    await p.shutdown()
    print("proposal from a zh run applies to zh OK")


async def test_direct(root: Path) -> None:
    """Assign a task to a role without the architect; open the team without a task; every turn's result can be looked up."""
    p = Platform(root / "data2")
    proj = await p.create_project("Direct assignment", None, None)
    p.projects.set_policy(proj["id"], {"tasks": "user", "requirements": "off"})   # this tests "you accept"; requirement assessment has its own tests
    run = await p.create_run("", None, "demo", 5.0, project_id=proj["id"])
    assert run.status == "idle" and [t.role.key for t in run.threads.values()] == ["architect"]

    # a role not in the team yet: it is started and led by you directly
    r1 = await run.dispatch("backend", "Add paging to the member API", "page and size parameters")
    be = run.threads[r1["thread_id"]]
    assert be.role.key == "backend" and be.parent == "user" and run.tasks[r1["task_id"]]["owner"] == be.id
    await until(lambda: run.tasks[r1["task_id"]]["status"] == "review" and not be.busy and run.status == "idle")
    ev = p.bus.history(run.id)
    res = [e for e in ev if e["type"] == "thread.result" and e["thread_id"] == be.id]
    assert res and res[-1]["tasks"] == [r1["task_id"]] and res[-1]["trigger"] == "user", res
    assert any(e["type"] == "message" and e["frm"] == be.id and e["to"] == "user" and e["kind"] == "report" for e in ev)

    # an idle member exists: it gets the task, no second one is started
    r2 = await run.dispatch("backend", "Document the error codes")
    assert r2["thread_id"] == be.id
    # assign by member id
    r3 = await run.dispatch(be.id, "Take another look at the indexes")
    assert r3["thread_id"] == be.id
    await until(lambda: run.status == "idle" and all(run.tasks[k]["status"] == "review" for k in (r2["task_id"], r3["task_id"])))
    # you accept: accepted means done; sending back needs a note, the task goes back to in progress, the note goes to the owner, who hands it in for review again
    assert await run.review_task(r2["task_id"].lower(), True) == "done" and run.tasks[r2["task_id"]]["status"] == "done"
    try:
        await run.review_task(r3["task_id"], False, "")
        raise AssertionError("sending back needs a note")
    except ValueError as e:
        assert "when sending it back" in str(e)
    await run.review_task(r3["task_id"], False, "Index names need the table name as prefix")
    assert run.tasks[r3["task_id"]]["status"] == "in_progress"
    await until(lambda: run.tasks[r3["task_id"]]["status"] == "review" and run.status == "idle")
    assert any(e["type"] == "message" and e["to"] == be.id and "Index names need the table name as prefix" in e["text"] for e in p.bus.history(run.id))
    try:
        await run.dispatch("nobody", "x task")
        raise AssertionError("an unknown member must be an error")
    except ValueError:
        pass

    # assign from the project page: a running run gets it; with no run a team is opened first
    same, r4 = await p.dispatch_project(proj["id"], "qa", "Add paging tests", "", "demo", 5.0)
    assert same is run and run.threads[r4["thread_id"]].role.key == "qa"
    await until(lambda: run.status == "idle")
    await run.stop()
    run2, r5 = await p.dispatch_project(proj["id"], "frontend", "Add paging controls to the list", "", "demo", 5.0)
    assert run2 is not run and run2.goal == "Add paging controls to the list" and r5 == {}
    await until(lambda: any(t.role.key == "frontend" for t in run2.threads.values()) and run2.status == "idle")
    fe = next(t for t in run2.threads.values() if t.role.key == "frontend")
    assert fe.parent == "user" and any(v["owner"] == fe.id and v["status"] == "review" for v in run2.tasks.values())
    assert not [e for r in (run, run2) for e in p.bus.history(r.id) if e["type"] == "error"]
    await p.shutdown()
    print("direct assignment and results OK")


async def test_policy(root: Path) -> None:
    """Acceptance modes: another member accepts (default), members accept their own work; approvals by the code reviewer (default), automatic approval."""
    p = Platform(root / "data3")
    proj = await p.create_project("Relaxed acceptance", None, None)
    assert p.projects.policy(proj["id"]) == {"tasks": "agent", "gates": "agent", "requirements": "analyst"}
    p.projects.set_policy(proj["id"], {"requirements": "off"})   # requirement assessment has its own tests
    expect_error(lambda: p.projects.set_policy(proj["id"], {"tasks": "nobody"}), "must be one of")

    # 1. default: the architect leads the whole flow and nobody clicks a button. The code reviewer approves for you, the architect who assigned the tasks accepts them
    run = await p.create_run("Add search to the member list", None, "demo", 5.0, project_id=proj["id"])
    await until(lambda: run.status == "idle" and any(t.role.key == "security" for t in run.threads.values()), 1200)
    ev = p.bus.history(run.id)
    req = [e for e in ev if e["type"] == "gate.requested"]
    res = [e for e in ev if e["type"] == "gate.resolved"]
    assert req and req[0]["mode"] == "agent" and res and res[0]["approved"] and res[0]["by"] == "Code Reviewer", (req, res)
    reviewed = [k for k, t in run.tasks.items() if t["status"] == "done"]
    assert reviewed, run.tasks
    notes = [e["note"] for e in ev if e["type"] == "task.updated" and e["status"] == "done"]
    assert any(n.startswith("Accepted by Architect") for n in notes), notes
    assert not [k for k, t in run.tasks.items() if t["status"] == "review"], run.tasks
    assert any(e["type"] == "message" and e["kind"] == "review" for e in ev)
    # one member per role: the code reviewer that approved is reused when a review is assigned later
    roles = [t.role.key for t in run.threads.values()]
    assert roles.count("reviewer") == 1 and roles.count("backend") == 1, roles
    # the architect "starts" the backend again: the existing backend gets it; only an explicit parallel starts a new one
    lead = run.lead()
    tools = {t.name: t.handler for t in run._tools_for(lead)}
    be = next(t for t in run.threads.values() if t.role.key == "backend")
    out = await tools["spawn_agent"]({"role": "backend", "task": "Implement the API"})
    assert "The team already has" in out and be.role.key == "backend", out
    assert [t.role.key for t in run.threads.values()].count("backend") == 1
    await tools["spawn_agent"]({"role": "backend", "task": "Another independent job", "parallel": True})
    assert [t.role.key for t in run.threads.values()].count("backend") == 2
    # you approved a gate given to the code reviewer first: the reviewer then gets the outcome, not an error
    rev = next(t for t in run.threads.values() if t.role.key == "reviewer")
    gid = "g99"
    run.gates[gid] = asyncio.get_running_loop().create_future()
    run.gate_reviewer[gid] = rev.id
    run.resolve_gate(gid, True)
    rtools = {t.name: t.handler for t in run._tools_for(rev)}
    msg = await rtools["decide_gate"]({"gate_id": gid, "approve": True})
    assert "The user already approved approval g99" in msg, msg
    # members cannot accept tasks they own
    be = next(t for t in run.threads.values() if t.role.key == "backend")
    k = run.new_task("Self check", be.id, run.lead().id)
    run.tasks[k]["status"] = "review"
    try:
        await run.review_task(k, True, by=be.id)
        raise AssertionError("cannot accept your own task")
    except ValueError as e:
        assert "a task you own" in str(e)
    await run.stop()

    # 2. members accept their own work + automatic approval; a task you assigned is done once marked review
    p.projects.set_policy(proj["id"], {"tasks": "self", "gates": "auto"})
    run2, r = await p.dispatch_project(proj["id"], "backend", "Add paging to the API", "", "demo", 5.0)
    await until(lambda: run2.status == "idle" and any(v["status"] == "done" for v in run2.tasks.values()))
    ev2 = p.bus.history(run2.id)
    assert any(e["type"] == "task.updated" and "Accepted by its owner" in e.get("note", "") for e in ev2)

    # 3. another member accepts: a task you gave the backend is accepted by the architect; after 3 send-backs it goes to you
    p.projects.set_policy(proj["id"], {"tasks": "agent"})
    r3 = await run2.dispatch("backend", "Document the error codes")
    key = r3["task_id"]
    await until(lambda: run2.tasks[key]["status"] == "done" and run2.status == "idle")
    assert any(e["type"] == "task.updated" and e["task_id"] == key and e.get("note") == "Accepted by Architect: Read the change; tests pass"
               for e in p.bus.history(run2.id))
    run2.tasks[key].update(status="in_progress", rejects=3)
    tool = {t.name: t for t in run2._tools_for(run2.threads[r3["thread_id"]])}["update_task"].handler
    assert "the user reviews it now" in await tool({"task_id": key, "status": "review"})
    assert run2.tasks[key]["status"] == "review"

    # 4. automatically approved gates do not block; the code reviewer can only decide gates given to it
    lead = run2.lead()
    ans = await {t.name: t for t in run2._tools_for(lead)}["request_approval"].handler({"title": "Delivery", "summary": "Have a look"})
    assert ans.startswith("Platform approved.")
    p.projects.set_policy(proj["id"], {"gates": "user"})
    task = asyncio.create_task({t.name: t for t in run2._tools_for(lead)}["request_approval"].handler({"title": "Delivery 2", "summary": "x"}))
    await until(lambda: any(not f.done() for f in run2.gates.values()))
    gid = next(g for g, f in run2.gates.items() if not f.done())
    try:
        await {t.name: t for t in run2._tools_for(run2.threads[r3["thread_id"]])}["decide_gate"].handler({"gate_id": gid, "approve": True})
        raise AssertionError("cannot decide an approval not given to it")
    except ValueError as e:
        assert "was not given to you" in str(e)
    run2.resolve_gate(gid, False, "Revise it a bit more")
    assert (await task).startswith("The user sent it back: Revise it a bit more.")
    assert not [e for r in (run, run2) for e in p.bus.history(r.id) if e["type"] == "error"]
    await p.shutdown()
    print("acceptance modes OK")


async def test_restore(root: Path) -> None:
    """Carry on after a platform restart: shutdown marks the run "interrupted"; the next start restores members, tasks
and costs from the event log and delivers unfinished messages again."""
    p = Platform(root / "data4")
    proj = await p.create_project("Restart recovery", None, None)
    p.projects.set_policy(proj["id"], {"tasks": "user", "gates": "user", "requirements": "off"})
    run = await p.create_run("", None, "demo", 5.0, project_id=proj["id"])
    r1 = await run.dispatch("backend", "Add paging to the member API", "page and size parameters")
    be = run.threads[r1["thread_id"]]
    await until(lambda: run.tasks[r1["task_id"]]["status"] == "review" and not be.busy and run.status == "idle")
    run.threads[be.id].session_id = "sess-demo"      # the demo runner has no session id; record one by hand to see that it comes back
    run.emit("thread.session", be.id, session_id="sess-demo")
    before = {k: dict(v) for k, v in run.tasks.items()}
    cost = be.cost
    # the platform shuts down while the backend handles a message
    await run.deliver("user", be.id, "Cap size at 100")
    await until(lambda: be.busy)
    await p.shutdown()
    assert p.bus.latest(run.id, "run.status")["status"] == "interrupted"
    assert p.resumable() == [run.id]

    # start again: it carries on automatically under the same run id
    p2 = Platform(root / "data4")
    await p2.auto_resume()
    run2 = p2.runs[run.id]
    assert [(t.id, t.name, t.role.key) for t in run2.threads.values()] == [(t.id, t.name, t.role.key) for t in run.threads.values()]
    be2 = run2.threads[be.id]
    assert be2.session_id == "sess-demo" and be2.cost_base == be2.cost >= cost > 0, (be2.session_id, be2.cost, cost)
    assert {k: (v["status"], v["owner"]) for k, v in run2.tasks.items()} == {k: (v["status"], v["owner"]) for k, v in run.tasks.items()}
    restored = p2.bus.latest(run.id, "run.restored")
    assert restored and restored["resumed_work"] == 1 and restored["sessions"] == 1, restored
    # the interrupted message is delivered again after a platform note; no duplicate message event
    await until(lambda: any(e["type"] == "thread.result" and e["thread_id"] == be.id and e["id"] > restored["id"]
                            for e in p2.bus.history(run.id)) and run2.status == "idle")
    res = [e for e in p2.bus.history(run.id) if e["type"] == "thread.result" and e["id"] > restored["id"]]
    assert res[0]["trigger"] == "platform", res
    assert sum(1 for e in p2.bus.history(run.id) if e["type"] == "message" and e.get("text") == "Cap size at 100") == 1
    # new member ids continue after the old ones, no clashes
    r2 = await run2.dispatch("qa", "Write tests for paging")
    assert r2["thread_id"] not in run.threads and r2["task_id"] not in before, r2
    await until(lambda: run2.tasks[r2["task_id"]]["status"] == "review" and run2.status == "idle")
    # a run you stopped is not resumed automatically but can be continued by hand
    await run2.stop()
    assert p2.resumable() == []
    run3 = await p2.restore_run(run.id)
    assert run3 is not run2 and run3.status == "idle" and len(run3.threads) == len(run2.threads)
    assert all(t.state == "idle" for t in run3.threads.values())
    try:
        await p2.restore_run(run.id + "x")
        raise AssertionError("a run that does not exist cannot be restored")
    except ValueError:
        pass
    assert not [e for e in p2.bus.history(run.id) if e["type"] == "error"]
    await p2.shutdown()
    print("restart recovery OK")


async def test_resume_latest(root: Path) -> None:
    """Two open runs in one project: a restart resumes the newer one, not the older one."""
    p = Platform(root / "data5")
    proj = await p.create_project("resume-latest", None, None)
    old = await p.create_run("", None, "demo", 5.0, project_id=proj["id"])
    old.emit("run.status", None, status="idle")
    await asyncio.sleep(0.05)
    new = await p.create_run("", None, "demo", 5.0, project_id=proj["id"])
    new.emit("run.status", None, status="idle")
    old.emit("run.status", None, status="idle")   # the older run was touched last
    assert p.resumable() == [new.id], (p.resumable(), old.id, new.id)
    await p.shutdown()
    print("resume latest OK")


with tempfile.TemporaryDirectory() as d:
    test_store(Path(d))
    test_store_languages(Path(d))
    test_store_migration(Path(d))
    test_store_names(Path(d))
    asyncio.run(test_zh_proposal(Path(d)))
    asyncio.run(test_run(Path(d)))
    asyncio.run(test_direct(Path(d)))
    asyncio.run(test_policy(Path(d)))
    asyncio.run(test_restore(Path(d)))
    asyncio.run(test_resume_latest(Path(d)))
