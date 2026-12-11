"""Event bus: every state change, message and tool call passes through here; it is persisted to SQLite and
pushed live to subscribers.

Vendor-neutral.
"""
from __future__ import annotations

import asyncio
import json
import sqlite3
import time
from pathlib import Path
from typing import Any


class EventBus:
    def __init__(self, db_path: str | Path):
        self._db = sqlite3.connect(str(db_path), check_same_thread=False)
        self._db.execute(
            """create table if not exists events(
                id integer primary key autoincrement,
                ts real not null,
                run_id text not null,
                type text not null,
                thread_id text,
                data text not null)"""
        )
        self._db.execute("create index if not exists idx_events_run on events(run_id, id)")
        self._db.commit()
        self._subs: set[asyncio.Queue[dict[str, Any]]] = set()

    def emit(self, run_id: str, type: str, thread_id: str | None = None, **data: Any) -> dict[str, Any]:
        ts = time.time()
        payload = json.dumps(data, ensure_ascii=False, default=str)
        cur = self._db.execute(
            "insert into events(ts, run_id, type, thread_id, data) values (?,?,?,?,?)",
            (ts, run_id, type, thread_id, payload),
        )
        self._db.commit()
        event = {"id": cur.lastrowid, "ts": ts, "run_id": run_id, "type": type,
                 "thread_id": thread_id, **json.loads(payload)}
        for q in list(self._subs):
            q.put_nowait(event)
        return event

    def history(self, run_id: str | None = None, after_id: int = 0) -> list[dict[str, Any]]:
        sql = "select id, ts, run_id, type, thread_id, data from events where id > ?"
        args: list[Any] = [after_id]
        if run_id:
            sql += " and run_id = ?"
            args.append(run_id)
        rows = self._db.execute(sql + " order by id", args).fetchall()
        return [{"id": r[0], "ts": r[1], "run_id": r[2], "type": r[3], "thread_id": r[4],
                 **json.loads(r[5])} for r in rows]

    def runs(self) -> list[dict[str, Any]]:
        rows = self._db.execute(
            "select run_id, min(ts), max(ts), count(*) from events group by run_id order by min(ts) desc"
        ).fetchall()
        return [{"run_id": r[0], "started": r[1], "last": r[2], "events": r[3]} for r in rows]

    def latest(self, run_id: str, type: str) -> dict[str, Any] | None:
        r = self._db.execute(
            "select id, ts, data from events where run_id = ? and type = ? order by id desc limit 1",
            (run_id, type)).fetchone()
        return {"id": r[0], "ts": r[1], **json.loads(r[2])} if r else None

    def subscribe(self) -> asyncio.Queue[dict[str, Any]]:
        q: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        self._subs.add(q)
        return q

    def unsubscribe(self, q: asyncio.Queue[dict[str, Any]]) -> None:
        self._subs.discard(q)
