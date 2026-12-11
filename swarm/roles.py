"""Built-in roles: 7 resident (including the requirements analyst) and 3 on demand.

Models, tools and permissions are defined here; names, descriptions and prompts are per-language
texts in swarm/locales/<lang>/roles.toml. Custom roles are stored in data/roles.json.
"""
from __future__ import annotations

from functools import lru_cache

from .i18n import norm, resource
from .runner import RoleSpec

EDIT_TOOLS = ["Read", "Glob", "Grep", "Write", "Edit"]
READ_TOOLS = ["Read", "Glob", "Grep"]
ALL_TOOLS = EDIT_TOOLS + ["Bash"]
# Bash command prefixes a read-only custom role may run (look at diffs, run static checks); everything else is refused
READONLY_BASH = ["git diff", "git log", "git show", "git status", "ls", "rg ", "grep ", "cat ", "wc "]

# Everything except the texts. `common` says whether the shared "how you work" block is appended to the prompt.
# Every built-in role may change any file in the workspace and run any Bash command (inside the sandbox);
# who does what is agreed through tasks, not enforced per folder.
SPECS: dict[str, dict] = {
    "architect": dict(is_lead=True, model="claude-opus-5-5", builtin_tools=ALL_TOOLS, common=False),
    "ux": dict(browser=True, builtin_tools=ALL_TOOLS),
    "backend": dict(builtin_tools=ALL_TOOLS),
    "frontend": dict(builtin_tools=ALL_TOOLS),
    "qa": dict(builtin_tools=ALL_TOOLS),
    "reviewer": dict(builtin_tools=ALL_TOOLS),
    "analyst": dict(model="claude-sonnet-5-5", effort="medium", internal=True, builtin_tools=ALL_TOOLS),
    "security": dict(on_demand=True, builtin_tools=ALL_TOOLS),
    "devops": dict(on_demand=True, builtin_tools=ALL_TOOLS),
    "docs": dict(on_demand=True, builtin_tools=ALL_TOOLS),
}
KEYS = list(SPECS)
RESIDENT = [k for k, s in SPECS.items() if not s.get("on_demand")]
ON_DEMAND = [k for k, s in SPECS.items() if s.get("on_demand")]


def common(lang: str = "en") -> str:
    """The shared "how you work" block appended to every member's prompt."""
    return "\n" + resource("roles", norm(lang))["common"].strip() + "\n"


@lru_cache(maxsize=None)
def builtin(lang: str = "en") -> dict[str, RoleSpec]:
    """The built-in roles with their texts in ``lang``."""
    lang = norm(lang)
    texts = resource("roles", lang)["role"]
    out = {}
    for key, s in SPECS.items():
        s = dict(s)
        with_common = s.pop("common", True)
        txt = texts[key]
        system = txt["system"].strip() + (common(lang) if with_common else "")
        out[key] = RoleSpec(key=key, name=txt["name"], description=txt["description"], system=system, **s)
    return out


ROLES = builtin("en")
COMMON = common("en")
