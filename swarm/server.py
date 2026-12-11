"""Web platform: start work in the browser, watch live progress, approve, message members.

Start: .venv/bin/uvicorn swarm.server:app --port 8700

Every request may carry ``X-Swarm-Lang`` (en / zh): error messages, role texts and labels come back in that
language, and a run created by the request keeps it for its agents and status lines.
"""
from __future__ import annotations

import asyncio
import os
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from . import i18n
from .ccwatch import CCWatch
from .orchestrator import AlreadyHandled, Platform, Run
from .runners import MODES, modes
from .stack import list_profiles

ROOT = Path(__file__).resolve().parent.parent
DATA = Path(os.environ.get("SWARM_DATA", ROOT / "data")).resolve()
platform = Platform(DATA)
cc = CCWatch(DATA, projects=lambda: platform.projects.all())


@asynccontextmanager
async def lifespan(app: FastAPI):
    # runs still open at the last shutdown or crash are resumed (SWARM_AUTO_RESUME=0 turns this off)
    if os.environ.get("SWARM_AUTO_RESUME", "1") != "0":
        await platform.auto_resume()
    yield
    await platform.shutdown()


app = FastAPI(title="Agent Swarm", lifespan=lifespan)


class LangMiddleware:
    """Sets the language of each request from the X-Swarm-Lang header (or a ?lang= query parameter)."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] not in ("http", "websocket"):
            return await self.app(scope, receive, send)
        headers = dict(scope.get("headers") or [])
        lang = headers.get(b"x-swarm-lang", b"").decode("latin-1")
        if not lang:
            from urllib.parse import parse_qs
            lang = (parse_qs(scope.get("query_string", b"").decode("latin-1")).get("lang") or [""])[0]
        token = i18n.use(lang)
        try:
            await self.app(scope, receive, send)
        finally:
            i18n.reset(token)


app.add_middleware(LangMiddleware)
t = i18n.t


def _bad(e: Exception) -> HTTPException:
    """A refused request: 409 when someone already acted on the item, otherwise 400."""
    return HTTPException(409 if isinstance(e, AlreadyHandled) else 400, str(e))


def _run(run_id: str) -> Run:
    try:
        return platform.get(run_id)
    except KeyError:
        raise HTTPException(404, t("This run is not in memory (perhaps a run from before a server restart); you can only view its record"))


def _guard(fn):
    try:
        return fn()
    except ValueError as e:
        raise _bad(e)


class NewRun(BaseModel):
    goal: str = Field(default="", max_length=4000)   # empty: only open the team, no task
    entry: str = "architect"                         # who gets the first task
    detail: str = Field(default="", max_length=8000)
    project_id: str | None = None
    workspace: str | None = None  # without project_id: find the project by workspace, or create one
    mode: str = "demo"
    budget_usd: float = Field(default=5.0, gt=0, le=500)
    stack: str | None = None


class NewProject(BaseModel):
    name: str = Field(min_length=1, max_length=40)
    workspace: str | None = None
    stack: str | None = None
    description: str = ""


class Policy(BaseModel):
    tasks: str | None = None   # agent / self / user
    gates: str | None = None   # agent / auto / user
    requirements: str | None = None   # analyst / off


class NewLink(BaseModel):
    a: str
    b: str
    relation: str = ""
    share_a: list[str] = []   # paths a shares with b
    share_b: list[str] = []   # paths b shares with a
    review: bool = False      # cross-project messages wait for the user to review them


class MemoryDecision(BaseModel):
    approved: bool
    content: str | None = None


class Text(BaseModel):
    text: str = Field(min_length=1)


class GateDecision(BaseModel):
    approved: bool
    comment: str = ""


class Budget(BaseModel):
    amount_usd: float = Field(gt=0, le=500)


@app.get("/api/meta")
def meta():
    from .runners.claude import auth_source
    from .runners.claude import auth_ok
    return {"modes": modes(), "auth": auth_source(), "auth_ok": auth_ok(), "lang": i18n.current(), "langs": i18n.langs(),
            "stacks": list_profiles(), "roles": {k: {"name": r.name, "description": r.description, "on_demand": r.on_demand,
                                          "model": r.model, "custom": r.custom, "enabled": platform.roles.is_enabled(k),
                                          "internal": r.internal, "permission": platform.roles.view(k)["permission"],
                                          # whether the user changed the description; if not, the UI may show the built-in one in its language
                                          "desc_custom": r.custom or r.description.strip() != platform.roles.base_spec(k).description.strip()}
                                      for k, r in ((k, platform.roles.spec(k)) for k in platform.roles.keys())}}


def _run_rows(project_id: str | None = None) -> list[dict]:
    rows = []
    for r in platform.bus.runs():
        created = platform.bus.latest(r["run_id"], "run.created") or {}
        if project_id and created.get("project_id") != project_id:
            continue
        status = platform.bus.latest(r["run_id"], "run.status") or {}
        run = platform.runs.get(r["run_id"])
        live = bool(run and not run.closed)
        rows.append({**r, "goal": created.get("goal", ""), "mode": created.get("mode", ""),
                     "project_id": created.get("project_id"), "project_name": created.get("project_name", ""),
                     "status": status.get("status", "") if run else "ended", "live": live})
    return rows


@app.get("/api/runs")
def list_runs():
    return _run_rows()


def _project_row(p: dict) -> dict:
    live = platform.live_run(p["id"])
    links = platform.projects.links_of(p["id"])
    msgs = platform.projects.msgs_of(p["id"])
    return {**p, "live_run": {"run_id": live.id, "goal": live.goal, "status": live.status} if live else None,
            "links": [{"id": l["id"], "other_id": l["other"]["id"], "other_name": l["other"]["name"],
                       "relation": l["relation"], "mine": l["mine"], "theirs": l["theirs"], "review": l["review"]}
                      for l in links],
            "pending_reviews": sum(1 for m in msgs if m["status"] == "review"),
            "pending_requirements": sum(1 for q in live.reqs.values() if q["state"] == "awaiting_user") if live else 0,
            "queued": sum(1 for m in msgs if m["status"] == "queued" and m["to_project"] == p["id"])}


@app.get("/api/projects")
def list_projects():
    return [_project_row(p) for p in platform.projects.all()]


@app.post("/api/projects")
async def create_project(body: NewProject):
    try:
        p = await platform.create_project(body.name, body.workspace or None, body.stack or None, body.description)
    except ValueError as e:
        raise _bad(e)
    return _project_row(p)


@app.get("/api/projects/{pid}")
def get_project(pid: str):
    try:
        p = platform.projects.get(pid)
    except KeyError:
        raise HTTPException(404, t("No such project"))
    names = {x["id"]: x["name"] for x in platform.projects.all()}
    msgs = [{**m, "from_name": names.get(m["frm"], m["frm"]), "to_name": names.get(m["to_project"], m["to_project"])}
            for m in platform.projects.msgs_of(pid)]
    row, live = _project_row(p), platform.live_run(pid)
    if live:
        row["live_run"].update(mode=live.mode, members=[{"id": t.id, "name": t.name, "role": t.role.key, "busy": t.busy,
                                                         "paused": t.paused, "paused_reason": t.paused_by if t.paused else None}
                                                        for t in live.threads.values()])
    return {**row, "runs": _run_rows(pid), "messages": msgs}


@app.post("/api/projects/{pid}/policy")
def set_policy(pid: str, body: Policy):
    """Acceptance policy: who reviews tasks, who approves gates. Applies at once to the active run."""
    try:
        return platform.projects.set_policy(pid, {k: v for k, v in body.model_dump().items() if v})
    except KeyError:
        raise HTTPException(404, t("No such project"))
    except ValueError as e:
        raise _bad(e)


@app.post("/api/links")
def create_link(body: NewLink):
    try:
        l = platform.projects.link(body.a, body.b, body.relation, body.share_a, body.share_b, body.review)
    except KeyError:
        raise HTTPException(404, t("No such project"))
    except ValueError as e:
        raise _bad(e)
    return l


@app.post("/api/links/{lid}/remove")
def remove_link(lid: str):
    platform.projects.unlink(lid)
    return {"ok": True}


@app.post("/api/xmsgs/{mid}")
async def decide_xmsg(mid: str, body: GateDecision):
    try:
        m = await platform.resolve_xmsg(mid, body.approved, body.comment)
    except ValueError as e:
        raise _bad(e)
    return m


@app.post("/api/runs")
async def create_run(body: NewRun):
    if body.mode not in MODES:
        raise HTTPException(400, t("Unknown run mode: {mode}", mode=body.mode))
    try:
        if body.goal.strip() and len(body.goal.strip()) < 2:
            raise ValueError(t("A task needs at least two characters"))
        run = await platform.create_run(body.goal.strip(), body.workspace or None, body.mode, body.budget_usd,
                                         body.stack or None, body.project_id or None, body.entry, body.detail)
    except ValueError as e:
        raise _bad(e)
    return {"run_id": run.id}


class Dispatch(BaseModel):
    target: str = Field(min_length=1)          # role key, or member id/name
    title: str = Field(min_length=2, max_length=200)
    detail: str = Field(default="", max_length=8000)
    mode: str = "demo"                         # only used when the project has no run and a team must be opened
    budget_usd: float = Field(default=5.0, gt=0, le=500)


@app.post("/api/runs/{run_id}/dispatch")
async def dispatch(run_id: str, body: Dispatch):
    run = _run(run_id)
    if run.closed:
        raise HTTPException(400, t("This run was stopped; go back to the project page and open the team again"))
    try:
        return {"run_id": run.id, **await run.dispatch(body.target, body.title, body.detail)}
    except ValueError as e:
        raise _bad(e)


@app.post("/api/projects/{pid}/dispatch")
async def dispatch_project(pid: str, body: Dispatch):
    if body.mode not in MODES:
        raise HTTPException(400, t("Unknown run mode: {mode}", mode=body.mode))
    try:
        run, res = await platform.dispatch_project(pid, body.target, body.title, body.detail, body.mode, body.budget_usd)
    except ValueError as e:
        raise _bad(e)
    return {"run_id": run.id, **res}


@app.get("/api/runs/{run_id}/events")
def events(run_id: str, after: int = 0):
    return platform.bus.history(run_id, after)


@app.get("/api/runs/{run_id}/threads/{tid}/console")
def console(run_id: str, tid: str, after: int = 0, limit: int = 500):
    """A member's console output (what it received, thought, wrote and every tool call), from entry ``after`` on."""
    try:
        return platform.console.read(run_id, tid, max(0, after), max(1, min(limit, 2000)))
    except ValueError:
        raise HTTPException(404)


@app.post("/api/runs/{run_id}/threads/{tid}/message")
async def send(run_id: str, tid: str, body: Text):
    run = _run(run_id)
    try:
        await run.user_message(tid, body.text)
    except ValueError as e:
        raise _bad(e)
    return {"ok": True}


class UserTask(BaseModel):
    title: str = Field(min_length=2, max_length=200)
    detail: str = Field(default="", max_length=4000)


class Refine(BaseModel):
    by: str = Field(default="self", pattern="^(self|lead)$")
    focus: str = Field(default="", max_length=1000)


class RoleChanges(BaseModel):
    model_config = {"extra": "allow"}   # permission and unknown fields are not silently ignored: callers of given() answer 400 "Cannot set X"
    name: str | None = None
    on_demand: bool | None = None
    description: str | None = None
    model: str | None = None
    effort: str | None = None
    system: str | None = None

    def given(self) -> dict:
        d = {k: v for k, v in self.model_dump(exclude_unset=True).items()}
        for f in d:
            if f not in ("name", "on_demand", "description", "model", "effort", "system"):
                raise ValueError(t("Cannot set {field}", field=f))
        return d


class ProposalDecision(BaseModel):
    approved: bool
    changes: RoleChanges | None = None


@app.post("/api/runs/{run_id}/threads/{tid}/task")
async def user_task(run_id: str, tid: str, body: UserTask):
    run = _run(run_id)
    try:
        return await run.submit_task(tid, body.title, body.detail)
    except ValueError as e:
        raise _bad(e)


class TaskReview(BaseModel):
    accept: bool
    note: str = Field("", max_length=4000)


@app.post("/api/runs/{run_id}/tasks/{key}")
async def review_task(run_id: str, key: str, body: TaskReview):
    run = _run(run_id)
    try:
        return {"status": await run.review_task(key, body.accept, body.note)}
    except ValueError as e:
        raise _bad(e)


@app.post("/api/runs/{run_id}/threads/{tid}/refine")
async def refine(run_id: str, tid: str, body: Refine):
    run = _run(run_id)
    try:
        return {"to": await run.refine_role(tid, body.by, body.focus)}
    except (ValueError, StopIteration) as e:
        raise HTTPException(400, str(e) or t("No architect found"))


@app.get("/api/roles")
def roles():
    from .rolestore import EFFORTS, MODELS, PERMISSIONS
    return {"models": MODELS, "efforts": EFFORTS, "permissions": {k: t(v) for k, v in PERMISSIONS.items()}, "limits": platform.roles.limits(), "roles": {k: platform.roles.view(k) for k in platform.roles.keys()}}


@app.get("/api/roles/{key}")
def role(key: str):
    return _guard(lambda: platform.roles.view(key))


class NewRole(BaseModel):
    model_config = {"extra": "allow"}   # extra fields are refused by RoleStore.create with "Cannot set X" (400)
    key: str = ""
    name: str = ""
    description: str = ""
    system: str = ""
    model: str = ""
    effort: str | None = None
    permission: str = ""
    on_demand: bool = False


@app.post("/api/roles")
async def create_role(body: NewRole):
    data = body.model_dump(exclude_unset=True)
    return _guard(lambda: platform.create_role(data))


@app.delete("/api/roles/{key}")
async def delete_role(key: str):
    _guard(lambda: platform.delete_role(key))
    return {"deleted": key}


class RoleEnabled(BaseModel):
    enabled: bool


@app.post("/api/roles/{key}/enabled")
async def set_role_enabled(key: str, body: RoleEnabled):
    try:
        return await platform.set_role_enabled(key, body.enabled)
    except ValueError as e:
        raise _bad(e)


@app.post("/api/roles/{key}")
async def update_role(key: str, body: RoleChanges):
    _guard(lambda: platform.update_role(key, body.given()))
    return platform.roles.view(key)


@app.post("/api/roles/{key}/reset")
async def reset_role(key: str):
    _guard(lambda: platform.reset_role(key))
    return platform.roles.view(key)


@app.post("/api/role-proposals/{pid}")
def decide_role_proposal(pid: str, body: ProposalDecision):
    p = _guard(lambda: platform.resolve_role_proposal(pid, body.approved, body.changes.given() if body.changes else None))
    return platform.roles.view(p["role"])


@app.post("/api/runs/{run_id}/threads/{tid}/interrupt")
async def interrupt(run_id: str, tid: str):
    await _run(run_id).interrupt(tid)
    return {"ok": True}


@app.post("/api/runs/{run_id}/threads/{tid}/resume")
async def resume(run_id: str, tid: str):
    try:
        await _run(run_id).resume_thread(tid)
    except ValueError as e:
        raise _bad(e)
    return {"ok": True}


class RequirementAction(BaseModel):
    action: str
    title: str = Field(default="", max_length=200)
    detail: str = Field(default="", max_length=8000)


@app.post("/api/runs/{run_id}/requirements/{rid}")
async def requirement_action(run_id: str, rid: str, body: RequirementAction):
    try:
        return await _run(run_id).resolve_requirement(rid, body.action, body.title, body.detail)
    except ValueError as e:
        raise _bad(e)


@app.post("/api/runs/{run_id}/gates/{gid}")
def decide(run_id: str, gid: str, body: GateDecision):
    run = _run(run_id)
    _guard(lambda: run.resolve_gate(gid, body.approved, body.comment))
    return {"ok": True}


@app.get("/api/runs/{run_id}/memory")
def memory(run_id: str):
    run = _run(run_id)
    return {"project_path": str(run.memory.project_path), "project": run.memory.read("project"),
            "roles": {k: run.memory.read("role", k) for k in platform.roles.keys()}}


@app.post("/api/runs/{run_id}/memory/{mid}")
def decide_memory(run_id: str, mid: str, body: MemoryDecision):
    run = _run(run_id)
    _guard(lambda: run.resolve_memory(mid, body.approved, body.content))
    return {"ok": True}


@app.post("/api/runs/{run_id}/budget")
def add_budget(run_id: str, body: Budget):
    _run(run_id).add_budget(body.amount_usd)
    return {"ok": True}


@app.post("/api/runs/{run_id}/resume")
async def resume_run(run_id: str):
    try:
        run = await platform.restore_run(run_id)
    except ValueError as e:
        raise _bad(e)
    return {"ok": True, "run_id": run.id, "status": run.status}


@app.post("/api/runs/{run_id}/stop")
async def stop(run_id: str):
    await _run(run_id).stop()
    return {"ok": True}


@app.get("/api/runs/{run_id}/screenshots/{tid}/{file:path}")
def screenshot(run_id: str, tid: str, file: str):
    base = (DATA / "screenshots").resolve()
    target = (base / run_id / tid / file).resolve()
    if base not in target.parents or not target.is_file():
        raise HTTPException(404)
    return FileResponse(target)


@app.websocket("/ws/runs/{run_id}")
async def stream(ws: WebSocket, run_id: str, after: int = 0):
    await ws.accept()
    q = platform.bus.subscribe()  # subscribe before reading history so no event is missed
    try:
        last = after
        for ev in platform.bus.history(run_id, after):
            await ws.send_json(ev)
            last = ev["id"]
        # wait for "new event" and "client gone" at once: this must end when the page closes or the server shuts down,
        # otherwise uvicorn waits for it forever, shutdown never runs, and runs are not marked interrupted
        gone = asyncio.create_task(_until_closed(ws))
        try:
            while True:
                get = asyncio.create_task(q.get())
                done, _ = await asyncio.wait({get, gone}, return_when=asyncio.FIRST_COMPLETED)
                if gone in done:
                    get.cancel()
                    return
                ev = get.result()
                if ev["run_id"] == run_id and ev["id"] > last:
                    await ws.send_json(ev)
                    last = ev["id"]
        finally:
            gone.cancel()
    except (WebSocketDisconnect, RuntimeError):
        pass
    finally:
        platform.bus.unsubscribe(q)


async def _until_closed(ws: WebSocket) -> None:
    while (await ws.receive())["type"] != "websocket.disconnect":
        pass


# ---------- Claude Code sessions outside agent-swarm (read-only) ----------
class CCGroup(BaseModel):
    key: str = Field(min_length=1, max_length=1000)
    name: str | None = Field(default=None, max_length=60)
    merge_into: str | None = Field(default=None, max_length=1000)
    unmerge: bool = False


@app.get("/api/cc")
async def cc_overview():
    return await asyncio.to_thread(cc.overview)


@app.get("/api/cc/history")
async def cc_history(group: str, q: str = "", limit: int = 100):
    return await asyncio.to_thread(cc.history, group, q, limit)


@app.get("/api/cc/sessions/{sid}")
async def cc_session(sid: str, prompts: bool = False):
    try:
        return await asyncio.to_thread(cc.session, sid, prompts)
    except KeyError:
        raise HTTPException(404, "No such Claude Code session (its transcript may have been cleaned up)")


@app.get("/api/cc/sessions/{sid}/console")
async def cc_console(sid: str, after: int = 0, prompts: bool = False, agent: str | None = None):
    try:
        return await asyncio.to_thread(cc.console, sid, after, prompts, agent)
    except KeyError:
        raise HTTPException(404, "No such Claude Code session or subagent (its transcript may have been cleaned up)")


@app.post("/api/cc/groups")
async def cc_group(body: CCGroup):
    try:
        return await asyncio.to_thread(cc.set_group, body.key, body.name, body.merge_into, body.unmerge)
    except ValueError as e:
        raise _bad(e)


class NoCacheStaticFiles(StaticFiles):
    """Static files that the browser must revalidate on every load.

    Without Cache-Control, browsers apply heuristic caching and can pair a fresh
    index.html with a stale app.js (or the reverse) after the UI changes.
    "no-cache" still allows cached copies, but only after an ETag check.
    """

    async def get_response(self, path, scope):
        response = await super().get_response(path, scope)
        response.headers["Cache-Control"] = "no-cache"
        return response


app.mount("/", NoCacheStaticFiles(directory=ROOT / "web", html=True), name="web")
