"""Runner on the Claude Agent SDK: one agent = one long-lived ClaudeSDKClient session."""
from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

from claude_agent_sdk import (
    AssistantMessage,
    ClaudeAgentOptions,
    ClaudeSDKClient,
    HookMatcher,
    ResultMessage,
    TextBlock,
    ThinkingBlock,
    ToolResultBlock,
    ToolUseBlock,
    UserMessage,
    create_sdk_mcp_server,
    tool,
)

from ..i18n import t
from ..runner import AgentContext, EmitFn, ToolSpec, TurnResult, clip, summarize

SWARM = "swarm"          # MCP server that carries the orchestration tools
BROWSER = "playwright"   # browser MCP server
WRITE_TOOLS = {"Write", "Edit", "MultiEdit", "NotebookEdit"}
READ_TOOLS = {"Read", "Glob", "Grep", "NotebookRead"}
SHELL_META = (";", "&", "|", ">", "<", "`", "$", "\n", "\r", "\\", "\x00")   # "&" also covers "&&": background jobs and command chains are refused
# Dangerous arguments of allow-listed read-only commands: rg --pre runs any command, git --output writes files, -c injects config
DANGEROUS_ARGS = {"rg": ("--pre", "--pre-glob"), "grep": (), "git": ("--output", "--ext-diff", "--textconv", "-c", "--config", "--exec-path", "--git-dir", "--work-tree")}


def _short_tool(name: str) -> str:
    """mcp__swarm__send_message -> send_message; built-in tools keep their names."""
    return name.split("__", 2)[2] if name.startswith("mcp__") and name.count("__") >= 2 else name


def _result_text(content: Any) -> str:
    """A tool result as text: strings as they are, text parts joined, images noted."""
    if content is None:
        return ""
    if isinstance(content, str):
        return content
    parts = []
    for c in content if isinstance(content, list) else [content]:
        if isinstance(c, dict) and c.get("type") == "text":
            parts.append(str(c.get("text") or ""))
        elif isinstance(c, dict) and c.get("type") == "image":
            parts.append("[image]")
        else:
            parts.append(json.dumps(c, ensure_ascii=False, default=str))
    return "\n".join(parts)


def bash_allowed(cmd: str, allow: list[str], workspace: Path) -> bool:
    """Bash for read-only roles: no shell metacharacters; after tokenizing, the command (and subcommand) must
    match the allow list exactly (ls does not match lsof); no dangerous arguments; path arguments stay inside
    the workspace (~ and absolute paths outside it are refused)."""
    import shlex
    cmd = cmd.strip()
    if not cmd or any(m in cmd for m in SHELL_META):
        return False
    try:
        toks = shlex.split(cmd)
    except ValueError:
        return False
    if not any(toks[:len(a.split())] == a.split() for a in allow if a.split()):
        return False
    for bad in DANGEROUS_ARGS.get(toks[0], ()):
        if any(t == bad or t.startswith(bad + "=") or (bad.startswith("--") and t.startswith(bad)) for t in toks[1:]):
            return False
    for t in toks[1:]:
        if t.startswith("-"):
            continue
        if t.startswith("~"):
            return False
        if "/" in t or t == "..":
            q = (workspace / t).resolve()
            if workspace != q and workspace not in q.parents:
                return False
    return True
IMAGE_EXT = {".png", ".jpg", ".jpeg", ".webp"}


def _to_sdk_tool(spec: ToolSpec):
    async def handler(args: dict[str, Any]) -> dict[str, Any]:
        try:
            return {"content": [{"type": "text", "text": await spec.handler(args)}]}
        except Exception as e:  # a tool error goes back to the model instead of crashing the session
            return {"content": [{"type": "text", "text": f"Error: {e}"}], "is_error": True}

    return tool(spec.name, spec.description, spec.input_schema)(handler)


def auth_env() -> dict[str, str]:
    """Credentials for agent processes, in order:
    1. ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN already in the environment: inherited as is.
    2. Otherwise reuse the local Claude client login: only env.CLAUDE_CODE_OAUTH_TOKEN from settings.json
       (no other local settings are loaded, so plugins, default models etc. do not change agent behavior).
    Credentials are only passed to agent processes: never logged, never in the event stream.
    """
    if os.environ.get("ANTHROPIC_API_KEY") or os.environ.get("CLAUDE_CODE_OAUTH_TOKEN"):
        return {}
    cfg = Path(os.environ.get("CLAUDE_CONFIG_DIR") or Path.home() / ".claude") / "settings.json"
    try:
        token = (json.loads(cfg.read_text(encoding="utf-8")).get("env") or {}).get("CLAUDE_CODE_OAUTH_TOKEN")
    except (OSError, ValueError):
        token = None
    return {"CLAUDE_CODE_OAUTH_TOKEN": token} if token else {}


def auth_ok() -> bool:
    return bool(os.environ.get("ANTHROPIC_API_KEY") or os.environ.get("CLAUDE_CODE_OAUTH_TOKEN") or auth_env())


def auth_source() -> str:
    """Where agent credentials come from, for display (in the current request's language)."""
    if os.environ.get("ANTHROPIC_API_KEY"):
        return t("Environment variable {name}", name="ANTHROPIC_API_KEY")
    if os.environ.get("CLAUDE_CODE_OAUTH_TOKEN"):
        return t("Environment variable {name}", name="CLAUDE_CODE_OAUTH_TOKEN")
    return t("Local Claude client login") if auth_env() else t("No credentials found")


def _deny(reason: str) -> dict[str, Any]:
    return {"hookSpecificOutput": {"hookEventName": "PreToolUse",
                                   "permissionDecision": "deny",
                                   "permissionDecisionReason": reason}}


class ClaudeRunner:
    def __init__(self, ctx: AgentContext, tools: list[ToolSpec], emit: EmitFn):
        self.ctx = ctx
        self.role = ctx.role
        self.emit = emit
        self.workspace = Path(ctx.workspace).resolve()
        self.shot_dir = Path(ctx.screenshot_dir)
        self._seen_shots: set[str] = set()

        mcp: dict[str, Any] = {SWARM: create_sdk_mcp_server(name=SWARM, tools=[_to_sdk_tool(t) for t in tools])}
        allowed = list(self.role.builtin_tools) + [f"mcp__{SWARM}__{t.name}" for t in tools]
        if self.role.browser:
            self.shot_dir.mkdir(parents=True, exist_ok=True)
            args = ["-y", "@playwright/mcp@latest", "--headless", "--isolated", "--output-dir", str(self.shot_dir)]
            if os.environ.get("SWARM_PLAYWRIGHT_BROWSER"):
                args += ["--browser", os.environ["SWARM_PLAYWRIGHT_BROWSER"]]
            mcp[BROWSER] = {"type": "stdio", "command": "npx", "args": args}
            allowed.append(f"mcp__{BROWSER}")  # allow every browser tool of that server

        sandbox: Any = None
        if "Bash" in self.role.builtin_tools and os.environ.get("SWARM_BASH_SANDBOX", "1") == "1":
            # Bash runs in the sandbox: writes stay inside the workspace; local dev servers may bind ports
            sandbox = {"enabled": True, "autoAllowBashIfSandboxed": True,
                       "allowUnsandboxedCommands": False, "network": {"allowLocalBinding": True}}

        self.options = ClaudeAgentOptions(
            model=self.role.model,
            system_prompt={"type": "preset", "preset": "claude_code",
                           "append": self.role.system + "\n\n" + ctx.extra_system},
            tools=list(self.role.builtin_tools),
            allowed_tools=allowed,
            mcp_servers=mcp,
            permission_mode="acceptEdits",
            cwd=str(self.workspace),
            hooks={
                "PreToolUse": [HookMatcher(hooks=[self._on_pre_tool])],
                "PostToolUse": [HookMatcher(hooks=[self._on_post_tool])],
                "PostToolUseFailure": [HookMatcher(hooks=[self._on_tool_failure])],
            },
            effort=self.role.effort,  # type: ignore[arg-type]
            sandbox=sandbox,
            setting_sources=[],  # ignore the local ~/.claude settings so behavior is reproducible
            env=auth_env(),
            resume=ctx.resume_session,   # after a platform restart, reattach the old session so the member remembers where it was
        )
        self.client: ClaudeSDKClient | None = None

    # ---------- permissions: workspace boundary, read-only roles, Bash allow list ----------
    def _check(self, name: str, inp: dict[str, Any]) -> str | None:
        if name in READ_TOOLS:
            raw = inp.get("file_path") or inp.get("notebook_path") or inp.get("path") or ""
            if raw:
                target = (self.workspace / raw).resolve()
                if self.workspace not in target.parents and target != self.workspace:
                    return t("You can only read files inside the workspace: {path}. Read files of linked projects with "
                             "read_linked_project (only the paths they share).", self.ctx.lang, path=raw)
        if name in WRITE_TOOLS:
            raw = inp.get("file_path") or inp.get("notebook_path") or ""
            target = (self.workspace / raw).resolve()
            if self.workspace not in target.parents and target != self.workspace:
                return t("Writing outside the workspace is not allowed: {path}", self.ctx.lang, path=raw)
            if self.role.write_policy == "readonly":
                return t("{name} is a read-only role and cannot change files. Send your suggested changes to the owner.", self.ctx.lang, name=self.ctx.display_name)
        if name == "Bash" and self.role.bash_allow is not None:
            cmd = (inp.get("command") or "").strip()
            if not bash_allowed(cmd, self.role.bash_allow, self.workspace):
                return t("Only these read-only commands are allowed (no pipes or redirection): {cmds}", self.ctx.lang, cmds=", ".join(p.strip() for p in self.role.bash_allow))
        return None

    # ---------- hooks: tool calls are reported by the harness, not by what the model says ----------
    async def _on_pre_tool(self, inp, tool_use_id, ctx):
        name = inp["tool_name"]
        if name.startswith(f"mcp__{SWARM}__"):
            return {}  # orchestration tools are logged by the orchestrator itself
        reason = self._check(name, inp.get("tool_input") or {})
        self.emit("agent.tool_use", tool=name, tool_use_id=tool_use_id,
                  input=summarize(inp.get("tool_input")), denied=reason)
        return _deny(reason) if reason else {}

    async def _on_post_tool(self, inp, tool_use_id, ctx):
        name = inp["tool_name"]
        if name.startswith(f"mcp__{SWARM}__"):
            return {}
        self.emit("agent.tool_result", tool=name, tool_use_id=tool_use_id, ok=True,
                  output=summarize(inp.get("tool_response"), 240))
        if name.startswith(f"mcp__{BROWSER}__"):
            self._emit_new_screenshots()
        return {}

    async def _on_tool_failure(self, inp, tool_use_id, ctx):
        self.emit("agent.tool_result", tool=inp.get("tool_name"), tool_use_id=tool_use_id, ok=False,
                  output=summarize(inp.get("error"), 240))
        return {}

    def _emit_new_screenshots(self) -> None:
        if not self.shot_dir.exists():
            return
        for f in sorted(self.shot_dir.rglob("*")):
            if f.suffix.lower() in IMAGE_EXT and str(f) not in self._seen_shots:
                self._seen_shots.add(str(f))
                self.emit("agent.screenshot", file=f.relative_to(self.shot_dir).as_posix())

    # ---------- AgentRunner protocol ----------
    async def start(self) -> None:
        self.client = ClaudeSDKClient(options=self.options)
        await self.client.connect()

    async def run_turn(self, prompt: str) -> TurnResult:
        assert self.client is not None
        await self.client.query(prompt)
        texts: list[str] = []
        result: ResultMessage | None = None
        async for msg in self.client.receive_response():
            if isinstance(msg, AssistantMessage):
                for block in msg.content:
                    if isinstance(block, TextBlock) and block.text.strip():
                        texts.append(block.text)
                        self.emit("agent.text", text=clip(block.text, 2000))
                        self.emit("console", kind="text", text=block.text)
                    elif isinstance(block, ThinkingBlock) and block.thinking.strip():
                        self.emit("console", kind="thinking", text=block.thinking)
                    elif isinstance(block, ToolUseBlock):
                        self.emit("console", kind="tool", tool=_short_tool(block.name), id=block.id, input=block.input)
            elif isinstance(msg, UserMessage) and isinstance(msg.content, list):
                for block in msg.content:
                    if isinstance(block, ToolResultBlock):
                        self.emit("console", kind="result", id=block.tool_use_id, ok=not block.is_error,
                                  output=_result_text(block.content))
            elif isinstance(msg, ResultMessage):
                result = msg
        if result is None:
            return TurnResult(text="\n".join(texts), is_error=True, stop_reason="no_result")
        return TurnResult(text=result.result or "\n".join(texts), cost_usd=result.total_cost_usd,
                          is_error=result.is_error, stop_reason=result.stop_reason or result.subtype,
                          session_id=getattr(result, "session_id", None))

    async def interrupt(self) -> None:
        if self.client:
            await self.client.interrupt()

    async def close(self) -> None:
        if self.client:
            await self.client.disconnect()
            self.client = None
