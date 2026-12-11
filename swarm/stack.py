"""Stack profiles: tell every role which technologies to use, which conventions to follow, which
and which commands to run.

Two layers; the second overrides the first:
1. Platform profiles   stacks/<name>.toml          -- picked in the web UI when starting work
2. Repository config   <workspace>/.swarm/stack.toml -- versioned with the code; the team's agreements live here

See stacks/react-fastapi.toml for the format.
"""
from __future__ import annotations

import tomllib
from dataclasses import dataclass, field
from pathlib import Path

from .i18n import t

STACKS_DIR = Path(__file__).resolve().parent.parent / "stacks"
REPO_FILE = Path(".swarm") / "stack.toml"


@dataclass
class Stack:
    name: str = ""
    description: str = ""
    common: str = ""                                   # every role follows this
    roles: dict[str, str] = field(default_factory=dict)  # extra rules per role
    commands: dict[str, str] = field(default_factory=dict)  # build, test and lint commands
    sources: list[str] = field(default_factory=list)   # files the config came from

    def merge(self, other: dict, source: str) -> None:
        self.name = other.get("name", self.name)
        self.description = other.get("description", self.description)
        if other.get("common"):
            self.common = (self.common + "\n" + other["common"]).strip()
        for k, v in other.get("roles", {}).items():
            self.roles[k] = (self.roles.get(k, "") + "\n" + v).strip()
        self.commands.update(other.get("commands", {}))
        self.sources.append(source)

    def prompt_for(self, role_key: str, lang: str = "en") -> str:
        if not (self.common or self.roles.get(role_key) or self.commands):
            return ""
        sep = t(": ", lang)
        parts = [t("## Stack and conventions ({name})", lang, name=self.name or t("unspecified", lang)),
                 t("You must follow these; if you need to deviate, message the architect with your reasons first.", lang)]
        if self.common:
            parts.append(self.common)
        if self.roles.get(role_key):
            parts += [t("Extra rules for your role:", lang), self.roles[role_key]]
        if self.commands:
            parts.append(t("Common commands:", lang) + "\n" + "\n".join(f"- {k}{sep}`{v}`" for k, v in self.commands.items()))
        return "\n".join(parts)


def list_profiles() -> dict[str, dict[str, str]]:
    out = {}
    for f in sorted(STACKS_DIR.glob("*.toml")):
        data = tomllib.loads(f.read_text(encoding="utf-8"))
        out[f.stem] = {"name": data.get("name", f.stem), "description": data.get("description", "")}
    return out


def load(profile: str | None, workspace: Path) -> Stack:
    stack = Stack()
    if profile:
        f = STACKS_DIR / f"{profile}.toml"
        if f.parent != STACKS_DIR or not f.is_file():
            raise ValueError(t("No stack profile {name}", name=profile))
        stack.merge(tomllib.loads(f.read_text(encoding="utf-8")), f"stacks/{f.name}")
    repo = workspace / REPO_FILE
    if repo.is_file():
        try:
            stack.merge(tomllib.loads(repo.read_text(encoding="utf-8")), str(REPO_FILE))
        except tomllib.TOMLDecodeError as e:
            raise ValueError(t("{file} is not valid TOML: {error}", file=repo, error=e))
    return stack
