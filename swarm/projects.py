"""Projects and project links.

- Project: a workspace + a stack profile + a description. A project has at most one active run at a time;
  several projects can run at once.
- Link: a connection the user creates between two projects. Once linked:
  * members on each side can read the paths the other side shares (API docs, shared type definitions...);
  * the two architects can exchange info, suggestions, questions and replies. If the other project is running,
    the message goes straight to its architect; otherwise it is queued until its next run starts;
  * a link can require review: cross-project messages wait on the platform until the user approves them.
For the receiver a cross-project message is advice, not a command: its architect decides whether to act on it,
and scope changes still go through approval.

Vendor-neutral. Stored in its own SQLite file.
"""
from __future__ import annotations

import json
import re
import sqlite3
import time
import uuid
from pathlib import Path
from typing import Any

from .i18n import t

XKINDS = {"info": "Info", "suggestion": "Suggestion", "question": "Question", "reply": "Reply"}
# Acceptance policy (per project; changes apply at once to the active run)
TASK_MODES = {"agent": "Another member accepts", "self": "Members accept their own work", "user": "You accept"}
GATE_MODES = {"agent": "The reviewer approves for you", "auto": "Approve automatically", "user": "You approve"}
REQ_MODES = {"analyst": "Requirements analyst assesses", "off": "Off"}
DEFAULT_POLICY = {"tasks": "agent", "gates": "agent", "requirements": "analyst"}
SENSITIVE = re.compile(r"(^|/)(\.env[^/]*|\.git|[^/]*\.(pem|key|p12)|id_rsa[^/]*|secrets?[^/]*)(/|$)", re.I)


def norm_paths(paths: list[str] | str | None) -> list[str]:
    if isinstance(paths, str):
        paths = re.split(r"[,\uff0c\s]+", paths)
    out = []
    for p in paths or []:
        p = p.strip().lstrip("/")
        if not p:
            continue
        if ".." in Path(p).parts:
            raise ValueError(t("Shared paths cannot contain ..: {path}", path=p))
        out.append(p)
    return out


class ProjectStore:
    def __init__(self, db_path: Path):
        self._db = sqlite3.connect(str(db_path), check_same_thread=False)
        self._db.row_factory = sqlite3.Row
        self._db.executescript("""
            create table if not exists projects(
                id text primary key, name text unique not null, workspace text not null,
                stack text, description text not null default '', created real not null);
            create table if not exists links(
                id text primary key, a text not null, b text not null, relation text not null default '',
                share_a text not null, share_b text not null, review integer not null default 0,
                created real not null, unique(a, b));
            create table if not exists xmsgs(
                id text primary key, link_id text not null, frm text not null, to_project text not null,
                from_run text, to_run text, kind text not null, content text not null,
                status text not null, comment text not null default '', ts real not null);
        """)
        cols = {r[1] for r in self._db.execute("pragma table_info(projects)")}
        if "policy" not in cols:   # add the column to older databases; an empty object means all defaults
            self._db.execute("alter table projects add column policy text not null default '{}'")
        self._db.commit()

    # ---------- acceptance policy ----------
    def policy(self, pid: str) -> dict[str, str]:
        r = self._db.execute("select policy from projects where id = ?", (pid,)).fetchone()
        saved = json.loads(r[0] or "{}") if r else {}
        return {**DEFAULT_POLICY, **{k: v for k, v in saved.items() if k in DEFAULT_POLICY}}

    def set_policy(self, pid: str, patch: dict[str, str]) -> dict[str, str]:
        self.get(pid)
        cur = self.policy(pid)
        for k, v in patch.items():
            modes = {"tasks": TASK_MODES, "gates": GATE_MODES, "requirements": REQ_MODES}.get(k)
            if modes is None:
                raise ValueError(t("No such setting: {key}", key=k))
            if v not in modes:
                raise ValueError(t("{key} must be one of: {values}", key=k, values=", ".join(modes)))
            cur[k] = v
        self._db.execute("update projects set policy = ? where id = ?", (json.dumps(cur), pid))
        self._db.commit()
        return cur

    # ---------- projects ----------
    def create(self, name: str, workspace: Path, stack: str | None, description: str = "") -> dict[str, Any]:
        name = name.strip()
        if not name:
            raise ValueError(t("The project name cannot be empty"))
        if self.by_name(name):
            raise ValueError(t("A project with this name already exists: {name}", name=name))
        if self.by_workspace(workspace):
            raise ValueError(t("This workspace already belongs to project “{name}”", name=self.by_workspace(workspace)["name"]))
        pid = "p-" + uuid.uuid4().hex[:6]
        self._db.execute("insert into projects (id, name, workspace, stack, description, created) values (?,?,?,?,?,?)",
                         (pid, name, str(workspace), stack, description.strip(), time.time()))
        self._db.commit()
        return self.get(pid)

    def get(self, pid: str) -> dict[str, Any]:
        r = self._db.execute("select * from projects where id = ?", (pid,)).fetchone()
        if not r:
            raise KeyError(pid)
        return self._row(r)

    def _row(self, r: sqlite3.Row) -> dict[str, Any]:
        d = dict(r)
        d["policy"] = {**DEFAULT_POLICY, **json.loads(d.get("policy") or "{}")}
        return d

    def by_name(self, name: str) -> dict[str, Any] | None:
        r = self._db.execute("select * from projects where name = ?", (name.strip(),)).fetchone()
        return self._row(r) if r else None

    def by_workspace(self, ws: Path) -> dict[str, Any] | None:
        r = self._db.execute("select * from projects where workspace = ?", (str(ws),)).fetchone()
        return self._row(r) if r else None

    def all(self) -> list[dict[str, Any]]:
        return [self._row(r) for r in self._db.execute("select * from projects order by created desc")]

    def find(self, ref: str) -> dict[str, Any]:
        ref = ref.strip()
        try:
            return self.get(ref)
        except KeyError:
            p = self.by_name(ref)
            if not p:
                raise ValueError(t("Project not found: {ref}", ref=ref))
            return p

    # ---------- links ----------
    def link(self, a: str, b: str, relation: str, share_a: list[str], share_b: list[str], review: bool) -> dict[str, Any]:
        if a == b:
            raise ValueError(t("A project cannot link to itself"))
        self.get(a), self.get(b)
        if self.link_between(a, b):
            raise ValueError(t("These two projects are already linked"))
        lid = "l-" + uuid.uuid4().hex[:6]
        self._db.execute("insert into links values (?,?,?,?,?,?,?,?)",
                         (lid, a, b, relation.strip(), json.dumps(norm_paths(share_a)),
                          json.dumps(norm_paths(share_b)), int(review), time.time()))
        self._db.commit()
        return self.get_link(lid)

    def unlink(self, lid: str) -> None:
        self._db.execute("delete from links where id = ?", (lid,))
        self._db.commit()

    @staticmethod
    def _link(r: sqlite3.Row) -> dict[str, Any]:
        d = dict(r)
        d["share_a"], d["share_b"], d["review"] = json.loads(d["share_a"]), json.loads(d["share_b"]), bool(d["review"])
        return d

    def get_link(self, lid: str) -> dict[str, Any]:
        r = self._db.execute("select * from links where id = ?", (lid,)).fetchone()
        if not r:
            raise KeyError(lid)
        return self._link(r)

    def link_between(self, x: str, y: str) -> dict[str, Any] | None:
        r = self._db.execute("select * from links where (a=? and b=?) or (a=? and b=?)", (x, y, y, x)).fetchone()
        return self._link(r) if r else None

    def links_of(self, pid: str) -> list[dict[str, Any]]:
        """Links seen from pid: other is the other project, mine the paths pid shares, theirs the paths shared with pid."""
        out = []
        for r in self._db.execute("select * from links where a = ? or b = ? order by created", (pid, pid)):
            l = self._link(r)
            me_a = l["a"] == pid
            other = self.get(l["b"] if me_a else l["a"])
            out.append({**l, "other": other, "mine": l["share_a"] if me_a else l["share_b"],
                        "theirs": l["share_b"] if me_a else l["share_a"]})
        return out

    # ---------- cross-project messages ----------
    def add_msg(self, link_id: str, frm: str, to: str, from_run: str | None, kind: str, content: str,
                status: str) -> dict[str, Any]:
        mid = "x-" + uuid.uuid4().hex[:6]
        self._db.execute("insert into xmsgs values (?,?,?,?,?,?,?,?,?,?,?)",
                         (mid, link_id, frm, to, from_run, None, kind, content, status, "", time.time()))
        self._db.commit()
        return self.get_msg(mid)

    def get_msg(self, mid: str) -> dict[str, Any]:
        r = self._db.execute("select * from xmsgs where id = ?", (mid,)).fetchone()
        if not r:
            raise KeyError(mid)
        return dict(r)

    def set_msg(self, mid: str, **fields: Any) -> dict[str, Any]:
        sets = ", ".join(f"{k} = ?" for k in fields)
        self._db.execute(f"update xmsgs set {sets} where id = ?", (*fields.values(), mid))
        self._db.commit()
        return self.get_msg(mid)

    def msgs_of(self, pid: str, limit: int = 200) -> list[dict[str, Any]]:
        return [dict(r) for r in self._db.execute(
            "select * from xmsgs where frm = ? or to_project = ? order by ts desc limit ?", (pid, pid, limit))]

    def queued_for(self, pid: str) -> list[dict[str, Any]]:
        return [dict(r) for r in self._db.execute(
            "select * from xmsgs where to_project = ? and status = 'queued' order by ts", (pid,))]

    def pending_reviews(self) -> list[dict[str, Any]]:
        return [dict(r) for r in self._db.execute("select * from xmsgs where status = 'review' order by ts")]
