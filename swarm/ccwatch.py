"""Read-only view of the Claude Code sessions on this machine that run outside agent-swarm.

Two sources, neither needs any configuration:

- `claude agents --json --all` lists the live sessions: pid, session id, working directory and
  busy / waiting / idle. It is the documented scripting interface for live status.
- The transcripts under ~/.claude/projects/<dir>/<session>.jsonl, plus
  <session>/subagents/agent-<id>.jsonl for subagents, give the tool calls, Skill invocations,
  slash commands, subagents and token usage. Their format is internal to Claude Code and can change
  between releases, so the parser reads only a few fields (type, timestamp, cwd, message content
  blocks, usage) and skips anything it does not recognise; a format change shows less, it does not break.

Files are read incrementally: each refresh parses only the bytes appended since the last one.

Sessions are grouped into projects: an agent-swarm project whose workspace contains the session's
directory, else the git repository (a worktree counts as its main repository), else the directory
itself. The user can rename groups and merge one group into another; those rules live in
<data>/cc_groups.json.

Sessions started by agent-swarm itself (the Agent SDK) are not listed; each project only counts them.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import threading
import time
from collections import Counter, deque
from datetime import datetime
from pathlib import Path
from typing import Any, Callable, Iterable

from .console import LIMITS, cut

EDIT_TOOLS = {"Edit", "Write", "MultiEdit", "NotebookEdit"}
AGENT_TOOLS = {"Agent", "Task"}
# Bookkeeping records start with their type ({"type":"api-request",...}) and hold most of the bytes.
# Only the few typed records used here are decoded; conversation records (user, assistant) start differently.
LEAD_TYPE = re.compile(rb'\{"type":"([a-z-]+)"')
KEEP_TYPED = {b"ai-title", b"custom-title", b"agent-name", b"cost-state", b"user", b"assistant"}
COMMAND_RE = re.compile(r"<command-name>/?([^<\s]+)</command-name>")
EVENT_CAP = 4000           # timeline items kept per session (oldest dropped first)
CONFLICT_WINDOW = 2 * 3600  # two sessions editing one file within this window count as a conflict
LIVE_TTL = 2.0             # seconds a `claude agents` answer is reused
SCAN_TTL = 1.5             # seconds between transcript scans
CONSOLE_TAIL = 2_000_000    # bytes of a long transcript read on first open
CONSOLE_CHUNK = 4_000_000   # bytes read per request at most
CONSOLE_LIMIT = 1000        # entries per request at most
INTERRUPTED = "[Request interrupted by user"


def _ts(v: Any) -> float | None:
    if isinstance(v, (int, float)):
        return v / 1000 if v > 1e11 else float(v)
    if isinstance(v, str) and v:
        try:
            return datetime.fromisoformat(v.replace("Z", "+00:00")).timestamp()
        except ValueError:
            return None
    return None


def _cut(s: Any, n: int) -> str:
    s = re.sub(r"\s+", " ", str(s or "")).strip()
    return s if len(s) <= n else s[: n - 1] + "…"


def _rel(path: str, base: str | None) -> str:
    if base and path.startswith(base.rstrip("/") + "/"):
        return path[len(base.rstrip("/")) + 1:]
    home = str(Path.home())
    return "~" + path[len(home):] if path.startswith(home + "/") else path


def summarize(name: str, inp: dict[str, Any], cwd: str | None) -> str:
    """A short, low-detail description of one tool call (no file contents, no full commands)."""
    if not isinstance(inp, dict):
        return ""
    if name == "Bash":
        return _cut(inp.get("description") or str(inp.get("command") or "").split("\n")[0], 70)
    if name in EDIT_TOOLS or name == "Read":
        p = inp.get("file_path") or inp.get("notebook_path") or ""
        p = _rel(str(p), cwd)
        return p if len(p) <= 70 else "…" + p[-69:]
    if name in ("Grep", "Glob"):
        return _cut(inp.get("pattern"), 50)
    if name == "WebFetch":
        m = re.match(r"https?://([^/]+)", str(inp.get("url") or ""))
        return m.group(1) if m else ""
    if name == "WebSearch":
        return _cut(inp.get("query"), 50)
    if name == "Skill":
        return str(inp.get("skill") or "")
    if name in AGENT_TOOLS:
        return _cut(f"{inp.get('subagent_type') or 'agent'}: {inp.get('description') or ''}", 70)
    return ""


class Sub:
    """One subagent of a session, read from <session>/subagents/agent-<id>.jsonl."""

    def __init__(self, aid: str, path: Path):
        self.id, self.path, self.offset = aid, path, 0
        self.type = self.desc = self.model = ""
        self.tool_use_id: str | None = None
        self.finished: bool | None = None
        self.meta_mtime = 0.0
        self.started: float | None = None
        self.last: float | None = None
        self.tools: Counter[str] = Counter()
        self.skills: Counter[str] = Counter()
        self.calls = self.errors = 0

    def view(self, now: float) -> dict[str, Any]:
        running = self.finished is False or (self.finished is None and self.last is not None and now - self.last < 120)
        return {"id": self.id, "type": self.type or "agent", "desc": self.desc, "model": self.model,
                "state": "running" if running else "done", "started": self.started, "last": self.last,
                "calls": self.calls, "errors": self.errors, "tools": self.tools.most_common(),
                "skills": self.skills.most_common()}


class Session:
    def __init__(self, sid: str, path: Path):
        self.id, self.path = sid, path
        self.offset = 0
        self.cwd: str | None = None
        self.branch = self.entrypoint = self.version = self.model = ""
        self.ai_title = self.custom_title = self.agent_name = ""
        self.started: float | None = None
        self.last: float | None = None
        self.seq = 0
        self.events: deque[dict[str, Any]] = deque(maxlen=EVENT_CAP)
        self.pending: dict[str, dict[str, Any]] = {}
        self.tools: Counter[str] = Counter()
        self.skills: Counter[str] = Counter()
        self.commands: Counter[str] = Counter()
        self.calls = self.errors = self.prompts = 0
        self.files: dict[str, float] = {}
        self.tok = {"in": 0, "out": 0, "cache_read": 0, "cache_write": 0}
        self.tok_day: Counter[str] = Counter()
        self.ctx = 0
        self.cost: float | None = None
        self.last_msg: str | None = None
        self.subs: dict[str, Sub] = {}
        self.has_subdir = False

    @property
    def sdk(self) -> bool:
        return self.entrypoint.startswith("sdk")

    @property
    def title(self) -> str:
        return self.custom_title or self.agent_name or self.ai_title or ""

    def touch(self, ts: float | None, sub: Sub | None = None) -> None:
        if ts is None:
            return
        for o in (self, sub) if sub else (self,):
            o.started = ts if o.started is None else min(o.started, ts)
            o.last = ts if o.last is None else max(o.last, ts)


class CCWatch:
    def __init__(self, data: Path, projects: Callable[[], Iterable[dict[str, Any]]] = lambda: [],
                 root: Path | None = None, live: Callable[[], list[dict[str, Any]] | None] | None = None,
                 clock: Callable[[], float] = time.time):
        base = Path(os.environ.get("CLAUDE_CONFIG_DIR") or Path.home() / ".claude").expanduser()
        self.root = Path(os.environ.get("SWARM_CC_DIR") or root or base / "projects")
        self.rules_path = Path(data) / "cc_groups.json"
        self.projects = projects
        self.live_fn = live or self._claude_agents
        self.clock = clock
        self.sessions: dict[str, Session] = {}
        self.lock = threading.RLock()
        self.scanned = 0.0
        self.live_at = 0.0
        self.live_cache: dict[str, dict[str, Any]] | None = None
        self.git_cache: dict[str, str] = {}
        self.rules = self._load_rules()

    # ------------------------------------------------------------------ live sessions
    def _claude_agents(self) -> list[dict[str, Any]] | None:
        exe = os.environ.get("SWARM_CLAUDE_BIN") or shutil.which("claude")
        if not exe:
            return None
        try:
            out = subprocess.run([exe, "agents", "--json", "--all"], capture_output=True, text=True, timeout=10)
            rows = json.loads(out.stdout)
        except (OSError, subprocess.SubprocessError, ValueError):
            return None
        if not isinstance(rows, list):
            return None
        # Sessions without a transcript yet: tell agent-swarm's own SDK processes apart by their command line.
        pids = [str(r["pid"]) for r in rows if isinstance(r, dict) and isinstance(r.get("pid"), int)]
        cmds: dict[int, str] = {}
        if pids:
            try:
                ps = subprocess.run(["ps", "-o", "pid=,command=", "-p", ",".join(pids)], capture_output=True, text=True, timeout=5)
                for line in ps.stdout.splitlines():
                    pid, _, cmd = line.strip().partition(" ")
                    if pid.isdigit():
                        cmds[int(pid)] = cmd
            except (OSError, subprocess.SubprocessError):
                pass
        for r in rows:
            if isinstance(r, dict):
                cmd = cmds.get(r.get("pid"), "")
                r["sdk"] = "claude_agent_sdk" in cmd or "--output-format" in cmd
        return rows

    def live(self) -> dict[str, dict[str, Any]] | None:
        now = self.clock()
        if self.live_cache is not None and now - self.live_at < LIVE_TTL:
            return self.live_cache
        rows = self.live_fn()
        self.live_at = now
        self.live_cache = None if rows is None else {r["sessionId"]: r for r in rows if isinstance(r, dict) and r.get("sessionId")}
        return self.live_cache

    # ------------------------------------------------------------------ transcripts
    def refresh(self, force: bool = False) -> None:
        with self.lock:
            now = self.clock()
            if not force and now - self.scanned < SCAN_TTL:
                return
            self.scanned = now
            if not self.root.is_dir():
                self.sessions.clear()
                return
            seen = set()
            for path in self.root.glob("*/*.jsonl"):
                sid = path.stem
                seen.add(sid)
                s = self.sessions.get(sid)
                if s is None or s.path != path:
                    s = self.sessions[sid] = Session(sid, path)
                subdir = path.with_suffix("") / "subagents"
                s.has_subdir = subdir.is_dir()   # known before the main file is read: it decides whether inline sidechain records count
                self._read(s, path, None)
                if s.has_subdir:
                    for sp in subdir.glob("agent-*.jsonl"):
                        aid = sp.stem[len("agent-"):]
                        sub = s.subs.get(aid) or s.subs.setdefault(aid, Sub(aid, sp))
                        self._meta(sub, sp.with_suffix(".meta.json"))
                        self._read(s, sp, sub)
            for sid in [k for k in self.sessions if k not in seen]:
                del self.sessions[sid]

    def _meta(self, sub: Sub, path: Path) -> None:
        try:
            mt = path.stat().st_mtime
        except OSError:
            return
        if mt == sub.meta_mtime:
            return
        sub.meta_mtime = mt
        try:
            m = json.loads(path.read_text())
        except (OSError, ValueError):
            return
        if isinstance(m, dict):
            sub.type = str(m.get("agentType") or sub.type)
            sub.desc = _cut(m.get("description") or sub.desc, 80)
            sub.model = str(m.get("model") or sub.model)
            sub.tool_use_id = m.get("toolUseId") or sub.tool_use_id
            if isinstance(m.get("finished"), bool):
                sub.finished = m["finished"]

    def _read(self, s: Session, path: Path, sub: Sub | None) -> None:
        holder = sub or s
        try:
            size = path.stat().st_size
        except OSError:
            return
        if size < holder.offset:   # rewritten or truncated: start over
            if sub is None:
                fresh = Session(s.id, s.path)
                s.__dict__.update(fresh.__dict__)
            else:
                sub.__dict__.update(Sub(sub.id, sub.path).__dict__)
            holder = sub or s
        if size == holder.offset:
            return
        try:
            with open(path, "rb") as fh:
                fh.seek(holder.offset)
                chunk = fh.read(size - holder.offset)
        except OSError:
            return
        end = chunk.rfind(b"\n")
        if end < 0:
            return   # a line still being written
        holder.offset += end + 1
        for line in chunk[: end + 1].splitlines():
            lead = LEAD_TYPE.match(line)
            if not line.strip() or (lead and lead.group(1) not in KEEP_TYPED):
                continue
            try:
                r = json.loads(line)
            except ValueError:
                continue
            if isinstance(r, dict):
                try:
                    self._record(s, r, sub)
                except Exception:   # an unexpected shape in one record must not stop the rest
                    continue

    def _record(self, s: Session, r: dict[str, Any], sub: Sub | None) -> None:
        t = r.get("type")
        if t == "ai-title":
            s.ai_title = _cut(r.get("aiTitle"), 80) or s.ai_title
            return
        if t == "custom-title":
            s.custom_title = _cut(r.get("customTitle"), 80) or s.custom_title
            return
        if t == "agent-name":
            s.agent_name = _cut(r.get("agentName"), 80) or s.agent_name
            return
        if t == "cost-state":
            if isinstance(r.get("totalCostUSD"), (int, float)):
                s.cost = float(r["totalCostUSD"])
            return
        if t not in ("user", "assistant"):
            return
        if sub is None and r.get("isSidechain") and s.has_subdir:
            return   # the same subagent turns are read from its own file
        ts = _ts(r.get("timestamp"))
        s.touch(ts, sub)
        if sub is None:
            s.cwd = r.get("cwd") or s.cwd
            s.branch = r.get("gitBranch") or s.branch
            s.entrypoint = r.get("entrypoint") or s.entrypoint
            s.version = r.get("version") or s.version
        aid = sub.id if sub else None
        msg = r.get("message") if isinstance(r.get("message"), dict) else {}
        content = msg.get("content")
        if t == "assistant":
            if sub is None and msg.get("model") and not str(msg["model"]).startswith("<"):
                s.model = msg["model"]
            u = msg.get("usage")
            mid = msg.get("id")
            if isinstance(u, dict) and mid != s.last_msg:   # one API reply is split over several records
                s.last_msg = mid
                tin, tout = int(u.get("input_tokens") or 0), int(u.get("output_tokens") or 0)
                cr, cw = int(u.get("cache_read_input_tokens") or 0), int(u.get("cache_creation_input_tokens") or 0)
                s.tok["in"] += tin; s.tok["out"] += tout; s.tok["cache_read"] += cr; s.tok["cache_write"] += cw
                if ts:   # cache reads are left out of the daily figure: they dwarf everything else and cost little
                    s.tok_day[datetime.fromtimestamp(ts).strftime("%Y-%m-%d")] += tin + tout + cw
                if sub is None:
                    s.ctx = tin + cr + cw
            if isinstance(content, list):
                for b in content:
                    if isinstance(b, dict) and b.get("type") == "tool_use":
                        self._call(s, sub, b, ts)
            return
        # user record: tool results, or something the person typed
        if isinstance(content, list):
            texts = []
            for b in content:
                if not isinstance(b, dict):
                    continue
                if b.get("type") == "tool_result":
                    self._result(s, sub, b, r.get("toolUseResult"), ts)
                elif b.get("type") == "text":
                    texts.append(str(b.get("text") or ""))
            if texts and sub is None and not r.get("isMeta"):
                self._prompt(s, "\n".join(texts), ts)
        elif isinstance(content, str) and sub is None and not r.get("isMeta"):
            self._prompt(s, content, ts)

    def _event(self, s: Session, ev: dict[str, Any]) -> dict[str, Any]:
        s.seq += 1
        ev["seq"] = s.seq
        s.events.append(ev)
        return ev

    def _call(self, s: Session, sub: Sub | None, b: dict[str, Any], ts: float | None) -> None:
        name = str(b.get("name") or "?")
        inp = b.get("input") if isinstance(b.get("input"), dict) else {}
        kind = "skill" if name == "Skill" else "agent" if name in AGENT_TOOLS else "tool"
        ev = self._event(s, {"ts": ts, "kind": kind, "name": name, "sum": summarize(name, inp, s.cwd),
                             "ok": None, "dur": None, "agent": sub.id if sub else None})
        s.calls += 1
        s.tools[name] += 1
        if sub:
            sub.calls += 1
            sub.tools[name] += 1
        if kind == "skill":
            skill = str(inp.get("skill") or "?")
            ev["skill"] = skill
            s.skills[skill] += 1
            if sub:
                sub.skills[skill] += 1
        if name in EDIT_TOOLS:
            p = inp.get("file_path") or inp.get("notebook_path")
            if p and ts:
                s.files[str(p)] = max(ts, s.files.get(str(p), 0))
        if b.get("id"):
            ev["tid"] = b["id"]
            s.pending[b["id"]] = ev
            if len(s.pending) > 500:   # results that never came (interrupted turns)
                for k in list(s.pending)[:250]:
                    del s.pending[k]

    def _result(self, s: Session, sub: Sub | None, b: dict[str, Any], extra: Any, ts: float | None) -> None:
        ev = s.pending.pop(b.get("tool_use_id"), None)
        if ev is None:
            return
        ok = not b.get("is_error")
        ev["ok"] = ok
        if ts and ev.get("ts"):
            ev["dur"] = round(max(0.0, ts - ev["ts"]), 2)
        if not ok:
            s.errors += 1
            if sub:
                sub.errors += 1
        if ev["kind"] == "agent" and isinstance(extra, dict) and extra.get("agentId"):
            ev["child"] = str(extra["agentId"])

    def _prompt(self, s: Session, text: str, ts: float | None) -> None:
        m = COMMAND_RE.search(text)
        if m:
            s.commands["/" + m.group(1)] += 1
            self._event(s, {"ts": ts, "kind": "command", "name": "/" + m.group(1), "sum": "", "ok": None, "dur": None, "agent": None})
            return
        if text.lstrip().startswith("<") or not text.strip():
            return   # notices and reminders the harness writes into the user turn
        s.prompts += 1
        self._event(s, {"ts": ts, "kind": "prompt", "name": "", "sum": "", "len": len(text),
                        "text": text[:400], "ok": None, "dur": None, "agent": None})

    # ------------------------------------------------------------------ grouping
    def _load_rules(self) -> dict[str, dict[str, str]]:
        try:
            r = json.loads(self.rules_path.read_text())
            return {"merge": dict(r.get("merge") or {}), "names": dict(r.get("names") or {})}
        except (OSError, ValueError, AttributeError):
            return {"merge": {}, "names": {}}

    def _save_rules(self) -> None:
        self.rules_path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.rules_path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self.rules, ensure_ascii=False, indent=1))
        tmp.replace(self.rules_path)

    def _git_root(self, cwd: str) -> str:
        """The repository a directory belongs to, else the directory. Paths are resolved (symlinks followed),
        so /tmp/x and /private/tmp/x, or a repository reached through a link, land in one group."""
        if cwd in self.git_cache:
            return self.git_cache[cwd]
        root = os.path.realpath(cwd)
        if Path(cwd).is_dir():
            try:
                out = subprocess.run(["git", "-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel"],
                                     capture_output=True, text=True, timeout=5)
                lines = out.stdout.split("\n")
                if out.returncode == 0 and len(lines) >= 2:
                    common, top = lines[0].strip(), lines[1].strip()
                    # A worktree's common dir is the main repository's .git: group it with the main repository.
                    root = os.path.realpath(str(Path(common).parent) if common.endswith("/.git") else (top or cwd))
            except (OSError, subprocess.SubprocessError):
                pass
        self.git_cache[cwd] = root
        return root

    def _swarm_projects(self) -> list[dict[str, Any]]:
        try:
            out = []
            for p in self.projects():
                ws = os.path.realpath(str(Path(p["workspace"]).expanduser()))
                out.append({"id": p["id"], "name": p["name"], "path": ws.rstrip("/") or "/"})
            return sorted(out, key=lambda p: -len(p["path"]))
        except Exception:
            return []

    def _natural(self, cwd: str, swarm: list[dict[str, Any]]) -> str:
        real = os.path.realpath(cwd)
        for p in swarm:
            if real == p["path"] or real.startswith(p["path"] + "/"):
                return p["path"]
        return self._git_root(cwd)

    def group_of(self, cwd: str | None, swarm: list[dict[str, Any]]) -> str:
        key = self._natural(cwd or "?", swarm)
        for _ in range(8):   # follow merges; a cycle stops after a few steps
            nxt = self.rules["merge"].get(key)
            if not nxt or nxt == key:
                break
            key = nxt
        return key

    def _group_name(self, key: str, swarm: list[dict[str, Any]]) -> str:
        if self.rules["names"].get(key):
            return self.rules["names"][key]
        for p in swarm:
            if p["path"] == key:
                return p["name"]
        if key == os.path.realpath(Path.home()):
            return "~"
        return Path(key).name or key

    def set_group(self, key: str, name: str | None = None, merge_into: str | None = None, unmerge: bool = False) -> dict[str, Any]:
        with self.lock:
            if name is not None:
                name = name.strip()[:60]
                if name:
                    self.rules["names"][key] = name
                else:
                    self.rules["names"].pop(key, None)
            if unmerge:
                self.rules["merge"].pop(key, None)
            elif merge_into:
                if merge_into == key:
                    raise ValueError("A group cannot be merged into itself")
                target = merge_into
                for _ in range(8):   # refuse a merge that would loop back to this group
                    if target == key:
                        raise ValueError("That merge would form a loop")
                    target = self.rules["merge"].get(target) or ""
                    if not target:
                        break
                self.rules["merge"][key] = merge_into
            self._save_rules()
            return self.rules

    # ------------------------------------------------------------------ views
    def _state(self, s: Session | None, lv: dict[str, Any] | None, live_known: bool, now: float) -> str:
        if lv:
            return {"busy": "busy", "waiting": "waiting"}.get(lv.get("status"), "idle")
        if not live_known and s and s.last and now - s.last < 90:
            return "busy"   # no live list: recent writes are the best guess
        return "ended"

    def _summary(self, s: Session | None, sid: str, lv: dict[str, Any] | None, live_known: bool, now: float, today: str) -> dict[str, Any]:
        state = self._state(s, lv, live_known, now)
        doing = ""
        if s and s.events:
            last = next((e for e in reversed(s.events) if e["kind"] in ("tool", "skill", "agent")), None)
            if last:
                doing = (last["skill"] if last["kind"] == "skill" else last["name"]) + (": " + last["sum"] if last["sum"] and last["kind"] != "skill" else "")
        subs = [x.view(now) for x in s.subs.values()] if s else []
        recent = [{k: e.get(k) for k in ("seq", "ts", "kind", "name", "skill", "agent", "ok", "child")}
                  for e in list(s.events)[-12:] if e["kind"] != "prompt"] if s else []
        started = s.started if s and s.started else (lv.get("startedAt") / 1000 if lv and isinstance(lv.get("startedAt"), (int, float)) else None)
        return {
            "id": sid, "title": (s.title if s else "") or (lv or {}).get("name") or "", "state": state,
            "waiting_for": (lv or {}).get("waitingFor") or "", "pid": (lv or {}).get("pid"),
            "entrypoint": (s.entrypoint if s else "") or "cli", "model": s.model if s else "", "branch": s.branch if s else "",
            "cwd": (s.cwd if s else None) or (lv or {}).get("cwd") or "", "started": started,
            "last": (s.last if s else None) or started, "doing": doing,
            "calls": s.calls if s else 0, "errors": s.errors if s else 0, "prompts": s.prompts if s else 0,
            "tools": s.tools.most_common(8) if s else [], "skills": s.skills.most_common() if s else [],
            "commands": s.commands.most_common() if s else [],
            "subagents": subs, "files": len(s.files) if s else 0,
            "tokens": dict(s.tok) if s else {}, "tokens_today": s.tok_day.get(today, 0) if s else 0,
            "context": s.ctx if s else 0, "cost": s.cost if s else None, "seq": s.seq if s else 0, "recent": recent,
        }

    def overview(self) -> dict[str, Any]:
        self.refresh()
        with self.lock:
            now = self.clock()
            live = self.live()
            live_known = live is not None
            live = live or {}
            midnight = datetime.fromtimestamp(now).replace(hour=0, minute=0, second=0, microsecond=0).timestamp()
            today = datetime.fromtimestamp(now).strftime("%Y-%m-%d")
            swarm = self._swarm_projects()
            groups: dict[str, dict[str, Any]] = {}

            def group(cwd: str | None) -> dict[str, Any]:
                key = self.group_of(cwd, swarm)
                g = groups.get(key)
                if g is None:
                    sp = next((p for p in swarm if p["path"] == key), None)
                    g = groups[key] = {"key": key, "name": self._group_name(key, swarm), "path": key,
                                       "swarm": {"id": sp["id"], "name": sp["name"]} if sp else None,
                                       "sessions": [], "history": 0, "sdk_live": 0, "last": None,
                                       "merged": sorted(k for k, v in self.rules["merge"].items() if v == key)}
                return g

            ids = set(self.sessions) | set(live)
            for sid in ids:
                s, lv = self.sessions.get(sid), live.get(sid)
                if (s and s.sdk) or (lv and lv.get("sdk")):
                    if lv:
                        group((s.cwd if s else None) or lv.get("cwd"))["sdk_live"] += 1
                    continue
                if s is None and lv is None:
                    continue
                if s is not None and s.last is None and not lv:
                    continue   # an empty transcript
                g = group((s.cwd if s else None) or (lv or {}).get("cwd"))
                last = (s.last if s else None) or 0
                g["last"] = max(g["last"] or 0, last) or g["last"]
                if lv or (last >= midnight):
                    g["sessions"].append((s, sid, lv))
                else:
                    g["history"] += 1
            out = []
            rank = {"waiting": 0, "busy": 1, "idle": 2, "ended": 3}
            for g in groups.values():
                if not g["sessions"] and not g["history"]:
                    continue   # only agent-swarm's own agents run here; they are shown in its runs
                rows = [self._summary(s, sid, lv, live_known, now, today) for s, sid, lv in g["sessions"]]
                rows.sort(key=lambda r: (rank[r["state"]], -(r["last"] or 0)))
                counts = Counter(r["state"] for r in rows)
                tools: Counter[str] = Counter()
                skills: Counter[str] = Counter()
                for s, _, _ in g["sessions"]:
                    if s:
                        tools.update(s.tools)
                        skills.update(s.skills)
                g.update(sessions=rows, counts={k: counts.get(k, 0) for k in rank}, tools=tools.most_common(8),
                         skills=skills.most_common(8), tokens_today=sum(r["tokens_today"] for r in rows),
                         conflicts=self._conflicts([(s, sid) for s, sid, _ in g["sessions"] if s], g["path"], now))
                out.append(g)
            out.sort(key=lambda g: (0 if g["counts"]["waiting"] else 1 if g["counts"]["busy"] else 2 if g["sessions"] else 3,
                                    -(g["last"] or 0)))
            totals = Counter()
            for g in out:
                totals.update(g["counts"])
            return {"now": now, "live_source": "agents" if live_known else "transcripts", "root": str(self.root),
                    "groups": out, "totals": dict(totals)}

    def _conflicts(self, sessions: list[tuple[Session, str]], base: str, now: float) -> list[dict[str, Any]]:
        by_file: dict[str, list[str]] = {}
        for s, sid in sessions:
            for f, ts in s.files.items():
                if now - ts < CONFLICT_WINDOW:
                    by_file.setdefault(f, []).append(sid)
        return [{"file": _rel(os.path.realpath(f), base), "sessions": ids} for f, ids in sorted(by_file.items()) if len(ids) > 1]

    def history(self, key: str, q: str = "", limit: int = 100) -> list[dict[str, Any]]:
        self.refresh()
        with self.lock:
            now = self.clock()
            live = self.live() or {}
            midnight = datetime.fromtimestamp(now).replace(hour=0, minute=0, second=0, microsecond=0).timestamp()
            swarm = self._swarm_projects()
            q = q.strip().lower()
            rows = []
            for sid, s in self.sessions.items():
                if s.sdk or sid in live or not s.last or s.last >= midnight or self.group_of(s.cwd, swarm) != key:
                    continue
                if q and q not in " ".join([s.title, s.branch, *s.skills, *s.commands, s.cwd or ""]).lower():
                    continue
                rows.append({"id": sid, "title": s.title, "started": s.started, "last": s.last, "entrypoint": s.entrypoint or "cli",
                             "branch": s.branch, "cwd": s.cwd, "calls": s.calls, "errors": s.errors, "prompts": s.prompts,
                             "skills": s.skills.most_common(), "subagents": len(s.subs), "model": s.model})
            rows.sort(key=lambda r: -(r["last"] or 0))
            return rows[: max(1, min(limit, 500))]

    def session(self, sid: str, prompts: bool = False) -> dict[str, Any]:
        self.refresh()
        with self.lock:
            now = self.clock()
            live = self.live()
            s, lv = self.sessions.get(sid), (live or {}).get(sid)
            if s is None and lv is None:
                raise KeyError(sid)
            today = datetime.fromtimestamp(now).strftime("%Y-%m-%d")
            out = self._summary(s, sid, lv, live is not None, now, today)
            swarm = self._swarm_projects()
            key = self.group_of(out["cwd"], swarm)
            out["group"] = {"key": key, "name": self._group_name(key, swarm)}
            out["tools"] = s.tools.most_common() if s else []
            events = []
            for e in (s.events if s else []):
                e = {k: v for k, v in e.items() if k != "tid"}
                if e["kind"] == "prompt" and not prompts:
                    e.pop("text", None)
                events.append(e)
            events.sort(key=lambda e: (e.get("ts") or 0, e["seq"]))
            out["events"] = events
            out["file_list"] = sorted(((_rel(f, out["cwd"]), ts) for f, ts in s.files.items()), key=lambda x: -x[1]) if s else []
            out["truncated"] = bool(s and s.seq > len(s.events))
            return out

    # ------------------------------------------------------------------ console
    def console(self, sid: str, after: int = 0, prompts: bool = False, agent: str | None = None,
                limit: int = CONSOLE_LIMIT) -> dict[str, Any]:
        """What the session's model wrote and ran, in the shape of a member console (see console.py), read
        straight from the transcript: text, thinking, each tool call with its input and its result, and a
        "turn" for each message the person sent (its text only with ``prompts``).

        ``after`` is a cursor: an entry's seq is (byte offset of the end of its line) * 100 + its index in the
        line, so reading resumes at ``after // 100``. On a first read (after=0) of a long transcript only its
        last CONSOLE_TAIL bytes are read, and ``partial`` says so. ``cursor`` is where the next read starts,
        also when the lines read gave no entries."""
        self.refresh()
        with self.lock:
            s = self.sessions.get(sid)
            if s is None:
                raise KeyError(sid)
            if agent:
                sub = s.subs.get(agent)
                if sub is None:
                    raise KeyError(agent)
                path, skip_side = sub.path, False
            else:
                path, skip_side = s.path, s.has_subdir
        try:
            size = path.stat().st_size
        except OSError:
            raise KeyError(sid)
        start, partial = max(0, int(after)) // 100, False
        if start > size:   # rewritten or truncated since: start over
            start = 0
        out: list[dict[str, Any]] = []
        with open(path, "rb") as fh:
            if after <= 0 and size > CONSOLE_TAIL:
                fh.seek(size - CONSOLE_TAIL)
                fh.readline()   # the rest of a line cut in the middle
                start, partial = fh.tell(), True
            pos = start
            fh.seek(pos)
            budget = CONSOLE_CHUNK
            for line in fh:
                if not line.endswith(b"\n"):
                    break   # a line still being written
                pos += len(line)
                budget -= len(line)
                lead = LEAD_TYPE.match(line)
                if lead and lead.group(1) not in (b"user", b"assistant"):
                    continue
                try:
                    r = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(r, dict):
                    continue
                try:
                    items = console_entries(r, prompts, skip_side)
                except Exception:   # an unexpected shape in one record must not stop the rest
                    continue
                for i, e in enumerate(items[:100]):
                    e["seq"] = pos * 100 + i
                    out.append(e)
                if len(out) >= limit or budget <= 0:
                    break
        more = pos < size and (len(out) >= limit or budget <= 0)
        return {"entries": out, "more": more, "partial": partial, "cursor": pos * 100}



def _block_text(content: Any) -> str:
    """The text of a tool result: a string, or a list of text / image blocks."""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for b in content:
            if isinstance(b, dict) and b.get("type") == "text":
                parts.append(str(b.get("text") or ""))
            elif isinstance(b, dict) and b.get("type") == "image":
                parts.append("[image]")
        return "\n".join(parts)
    return "" if content is None else str(content)


def console_entries(r: dict[str, Any], prompts: bool, skip_sidechain: bool) -> list[dict[str, Any]]:
    """The console entries one transcript record gives (kinds as in console.py)."""
    t = r.get("type")
    if t not in ("user", "assistant") or (skip_sidechain and r.get("isSidechain")):
        return []
    ts = _ts(r.get("timestamp"))
    msg = r.get("message") if isinstance(r.get("message"), dict) else {}
    content = msg.get("content")
    out: list[dict[str, Any]] = []
    if t == "assistant":
        for b in content if isinstance(content, list) else []:
            if not isinstance(b, dict):
                continue
            k = b.get("type")
            if k == "text" and str(b.get("text") or "").strip() not in ("", "(no content)"):
                out.append({"ts": ts, "kind": "text", "text": cut(b["text"], LIMITS["text"])})
            elif k == "thinking" and str(b.get("thinking") or "").strip():
                out.append({"ts": ts, "kind": "thinking", "text": cut(b["thinking"], LIMITS["text"])})
            elif k == "tool_use":
                name = str(b.get("name") or "?")
                if name.startswith("mcp__"):
                    name = name.rsplit("__", 1)[-1]
                out.append({"ts": ts, "kind": "tool", "tool": name, "id": str(b.get("id") or ""),
                            "input": cut(b.get("input") if b.get("input") is not None else {}, LIMITS["input"])})
        return out
    # user record: tool results, or a message the person sent
    texts: list[str] = []
    if isinstance(content, str):
        texts.append(content)
    for b in content if isinstance(content, list) else []:
        if not isinstance(b, dict):
            continue
        if b.get("type") == "tool_result":
            out.append({"ts": ts, "kind": "result", "id": str(b.get("tool_use_id") or ""), "ok": not b.get("is_error"),
                        "output": cut(_block_text(b.get("content")), LIMITS["output"])})
        elif b.get("type") == "text":
            texts.append(str(b.get("text") or ""))
    text = "\n".join(texts)
    if not text.strip() or r.get("isMeta"):
        return out
    if text.lstrip().startswith(INTERRUPTED):
        out.append({"ts": ts, "kind": "end", "ok": False, "reason": "interrupted"})
        return out
    m = COMMAND_RE.search(text)
    if m:
        out.append({"ts": ts, "kind": "turn", "command": "/" + m.group(1)})
        return out
    if text.lstrip().startswith("<"):
        return out   # notices and reminders the harness writes into the user turn
    e: dict[str, Any] = {"ts": ts, "kind": "turn", "len": len(text)}
    if prompts:
        e["prompt"] = cut(text, LIMITS["prompt"])
    out.append(e)
    return out
