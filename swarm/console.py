"""Console output of each member: what it received each turn, its thinking, its text, every tool call with
its input and output, and how each turn ended.

This is the raw stream, much larger than the board's events, so it is kept out of the event log: one JSONL
file per member at <data>/console/<run_id>/<thread_id>.jsonl. The member panel reads it on demand
(GET /api/runs/{run}/threads/{tid}/console?after=N) while it is open.
"""
from __future__ import annotations

import json
import re
import threading
import time
from pathlib import Path
from typing import Any

KINDS = ("turn", "thinking", "text", "tool", "result", "end")
LIMITS = {"system": 40_000, "prompt": 20_000, "text": 20_000, "input": 8_000, "output": 8_000}
SAFE = re.compile(r"[A-Za-z0-9_.-]{1,80}")


def cut(value: Any, limit: int) -> str:
    """Text for the console: keep line breaks, cut very long values."""
    s = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False, indent=1, default=str)
    return s if len(s) <= limit else s[:limit] + f"\n… ({len(s) - limit} more characters)"


class Console:
    def __init__(self, root: Path):
        self.root = Path(root)
        self._lock = threading.Lock()
        self._seq: dict[tuple[str, str], int] = {}

    def _path(self, run_id: str, tid: str) -> Path:
        if not SAFE.fullmatch(run_id) or not SAFE.fullmatch(tid):
            raise ValueError("bad id")
        return self.root / run_id / f"{tid}.jsonl"

    def append(self, run_id: str, tid: str, kind: str, **data: Any) -> dict[str, Any]:
        if kind not in KINDS:
            raise ValueError(f"unknown console kind {kind}")
        for f, limit in LIMITS.items():
            if f in data and data[f] is not None:
                data[f] = cut(data[f], limit)
        path = self._path(run_id, tid)
        with self._lock:
            key = (run_id, tid)
            if key not in self._seq:   # first write since start: continue after what is already on disk
                self._seq[key] = sum(1 for _ in path.open(encoding="utf-8")) if path.is_file() else 0
            self._seq[key] += 1
            entry = {"seq": self._seq[key], "ts": time.time(), "kind": kind, **data}
            path.parent.mkdir(parents=True, exist_ok=True)
            with path.open("a", encoding="utf-8") as f:
                f.write(json.dumps(entry, ensure_ascii=False, default=str) + "\n")
        return entry

    def read(self, run_id: str, tid: str, after: int = 0, limit: int = 500) -> dict[str, Any]:
        """Entries with seq > after, oldest first, at most ``limit``; ``more`` says whether more follow."""
        path = self._path(run_id, tid)
        out: list[dict[str, Any]] = []
        more = False
        if path.is_file():
            with path.open(encoding="utf-8") as f:
                for n, line in enumerate(f, 1):
                    if n <= after:
                        continue
                    if len(out) >= limit:
                        more = True
                        break
                    try:
                        out.append(json.loads(line))
                    except ValueError:
                        out.append({"seq": n, "ts": None, "kind": "text", "text": ""})   # a torn line keeps the numbering
        return {"entries": out, "more": more}
