"""Runner registry. To add another model vendor, implement the AgentRunner protocol and add a line here."""
from __future__ import annotations

from ..i18n import t
from ..runner import AgentContext, AgentRunner, EmitFn, ToolSpec

MODES = {"claude": "Claude (real run, uses your quota)", "demo": "Demo mode (no model calls, no cost)"}


def modes(lang: str | None = None) -> dict[str, str]:
    """The run modes with their labels in ``lang`` (default: the current request)."""
    return {k: t(v, lang) for k, v in MODES.items()}


def make_runner(mode: str, ctx: AgentContext, tools: list[ToolSpec], emit: EmitFn) -> AgentRunner:
    if mode == "claude":
        from .claude import ClaudeRunner
        return ClaudeRunner(ctx, tools, emit)
    if mode == "demo":
        from .fake import FakeRunner
        return FakeRunner(ctx, tools, emit)
    raise ValueError(t("Unknown runner {mode}; choose one of: {modes}", ctx.lang, mode=mode, modes=", ".join(MODES)))
