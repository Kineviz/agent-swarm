"""Agent runner abstraction.

The orchestrator depends only on the `AgentRunner` protocol and `ToolSpec` here, never on a vendor SDK.
- ClaudeRunner (runners/claude.py): built on the Claude Agent SDK.
- FakeRunner (runners/fake.py): demo mode; calls no model, used to try the platform and to test orchestration.
- To support a non-Claude model, write another runner with the same protocol and register it in runners/__init__.py.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable, Literal, Protocol

# emit(type, **data): how a runner reports events; the orchestrator fills in run_id / thread_id
EmitFn = Callable[..., None]

# Tool handler: takes the arguments dict, returns a text result; raising means the tool failed
ToolHandler = Callable[[dict[str, Any]], Awaitable[str]]


@dataclass
class ToolSpec:
    """Vendor-neutral tool definition (JSON Schema); each runner converts it to its own format."""
    name: str
    description: str
    input_schema: dict[str, Any]
    handler: ToolHandler


@dataclass
class RoleSpec:
    key: str                       # role key: architect / ux / backend ...
    name: str                      # display name: Architect / UX Design ...
    description: str               # for the coordinator: what it is good at, what to give it
    system: str                    # role prompt
    model: str = "claude-sonnet-5-5"
    builtin_tools: list[str] = field(default_factory=lambda: ["Read", "Glob", "Grep"])
    # write policy: readonly cannot write; any may write anywhere inside the workspace
    write_policy: Literal["readonly", "any"] = "any"
    # Bash command prefix allow list; None means unrestricted (only matters when builtin_tools has Bash)
    bash_allow: list[str] | None = None
    browser: bool = False          # attach a Playwright browser (screenshot acceptance)
    on_demand: bool = False        # on-demand role: only started when a change touches its area
    is_lead: bool = False          # coordinator: the only role that can start other agents and request human approval
    effort: str | None = None
    custom: bool = False           # custom role created by the user
    internal: bool = False         # platform-internal role (requirements analyst): the architect cannot spawn it; the user can assign it tasks


@dataclass
class AgentContext:
    """The runtime environment of one agent thread, built by the orchestrator and handed to the runner."""
    run_id: str
    thread_id: str
    display_name: str              # e.g. "Backend", "Code Reviewer #2"
    role: RoleSpec
    workspace: str                 # shared workspace
    screenshot_dir: str            # screenshot output directory
    extra_system: str = ""         # context added by the orchestrator: team roster, collaboration rules
    resume_session: str | None = None   # reattach the old session after a platform restart (Claude Agent SDK session_id)
    lang: str = "en"               # language of the run: prompts, tool replies, status lines


@dataclass
class TurnResult:
    text: str                      # final reply of the turn (sent to the parent as a report)
    cost_usd: float | None = None  # cumulative cost of this agent session
    session_id: str | None = None  # session id used to reattach after a restart; empty for runners without sessions
    is_error: bool = False
    stop_reason: str | None = None


class AgentRunner(Protocol):
    async def start(self) -> None: ...
    async def run_turn(self, prompt: str) -> TurnResult: ...
    async def interrupt(self) -> None: ...
    async def close(self) -> None: ...


def clip(text: str, limit: int = 2000) -> str:
    """Cut long text but keep line breaks (Markdown lists and paragraphs need them)."""
    s = "\n".join(line.rstrip() for line in str(text).strip().splitlines())
    return s if len(s) <= limit else s[:limit] + "…"


def summarize(value: Any, limit: int = 300) -> str:
    s = value if isinstance(value, str) else repr(value)
    s = " ".join(s.split())
    return s if len(s) <= limit else s[:limit] + "…"
