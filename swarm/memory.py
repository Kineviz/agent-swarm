"""Memory: agents can only propose; an entry is written after the user approves it.

Two scopes:
- project: conventions, decisions and pitfalls of this repository -> <workspace>/.swarm/memory.md
  (versioned with the code, editable by hand)
- role: lessons of one role that hold across projects -> <data dir>/memory/roles/<role>.md

Newly started agents read both in their prompt (the most recent part of each, to keep the context small).
"""
from __future__ import annotations

import time
from pathlib import Path

from .i18n import t

PROJECT_FILE = Path(".swarm") / "memory.md"
INJECT_LIMIT = 6000  # max characters of each memory injected into prompts (the newest part is kept)


class MemoryStore:
    def __init__(self, data_dir: Path, workspace: Path):
        self.project_path = workspace / PROJECT_FILE
        self.roles_dir = data_dir / "memory" / "roles"

    def role_path(self, role_key: str) -> Path:
        return self.roles_dir / f"{role_key}.md"

    def path_for(self, scope: str, role_key: str) -> Path:
        if scope == "project":
            return self.project_path
        if scope == "role":
            return self.role_path(role_key)
        raise ValueError(t("scope must be project or role"))

    @staticmethod
    def _read(p: Path) -> str:
        return p.read_text(encoding="utf-8") if p.is_file() else ""

    def read(self, scope: str, role_key: str = "") -> str:
        return self._read(self.path_for(scope, role_key))

    def append(self, scope: str, role_key: str, content: str, source: str, lang: str = "en") -> None:
        p = self.path_for(scope, role_key)
        p.parent.mkdir(parents=True, exist_ok=True)
        header = "" if p.exists() else (
            t("# Project memory\n\nProposed by agents and written after a person confirmed it. You can edit this file directly.\n\n", lang)
            if scope == "project" else
            t("# Role memory: {role}\n\nLessons that hold across projects, written after a person confirmed them.\n\n", lang, role=role_key))
        line = " ".join(content.split())
        with p.open("a", encoding="utf-8") as f:
            f.write(f"{header}- {line}" + t(" ({date}, {source})", lang, date=time.strftime('%Y-%m-%d'), source=source) + "\n")

    def prompt_for(self, role_key: str, lang: str = "en") -> str:
        parts = []
        for title, text in ((t("Project memory", lang), self.read("project")),
                            (t("Lessons for your role", lang), self.read("role", role_key))):
            text = text.strip()
            if text:
                parts.append(t("## {title} (confirmed by a person; follow it)", lang, title=title) + f"\n{text[-INJECT_LIMIT:]}")
        return "\n\n".join(parts)
