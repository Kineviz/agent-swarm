"""Demo-mode runner: calls no model and walks through a whole scripted flow.

Use it to try the platform for free and to test the orchestrator and the board. It drives the orchestrator
through exactly the same tools as a real agent (spawn_agent, send_message, request_approval...), so the board
shows the same events as a real run.

The script's lines are English message ids translated through swarm/locales (demo.toml), and the platform
messages it reacts to are matched with regexes built from the same catalogs, so the demo works in every language.
"""
from __future__ import annotations

import asyncio
import json
import os
import random
import re
from typing import Any

from .. import i18n
from ..runner import AgentContext, EmitFn, ToolSpec, TurnResult

SPEED = float(os.environ.get("SWARM_DEMO_SPEED", "1.0"))  # higher is faster
VAGUE = ("whatever", "anything is fine")   # words that make the demo analyst ask for clarification
# demo: the rule each role proposes to append after looking back
REFINE_RULES = {
    "architect": "When assigning work, list the task ids in spawn_agent's task_ids; every task on the board needs an owner.",
    "ux": "Before taking acceptance screenshots, check the dev server is up on the right port; name screenshots after width and UI state.",
    "backend": "When writing an interface contract, list the paging parameters and every error code (including 403) so Frontend need not ask.",
    "frontend": "Dropdowns and popovers must hug the edge and scroll at 390px width; take a screenshot yourself before submitting.",
    "qa": "Test data must cover three edge cases: members removed from the project, empty lists, very long names.",
    "reviewer": "Attach a ready-to-apply fix to every review comment; when there are no issues, still list the files you read.",
    "security": "For endpoints touching member or project data, confirm one by one that the caller's permission check runs before the query.",
}
TASK_NO = "Task id {id}."
# Where each role makes its demo changes (a convention of the script; members may write anywhere in the workspace)
DEMO_DIRS = {"ux": "design/", "backend": "api/", "frontend": "web/", "qa": "tests/", "docs": "docs/", "devops": "deploy/"}


class FakeRunner:
    def __init__(self, ctx: AgentContext, tools: list[ToolSpec], emit: EmitFn):
        self.ctx = ctx
        self.lang = i18n.norm(ctx.lang)
        self.emit = emit
        self.tools = {t.name: t for t in tools}
        self.cost = 0.0
        self.turns = 0
        self.phase = 0
        self.reported: set[str] = set()
        self.task_no: str | None = None   # latest task id received ("Task id T3" or "Task T3: ...")
        self.ids: dict[str, str] = {}
        self._interrupted = False
        self._tool_ids = 0
        self._compile()

    def t(self, msg: str, **kw: Any) -> str:
        return i18n.t(msg, self.lang, **kw)

    def _compile(self) -> None:
        """Regexes for the platform messages this script reacts to, in the run's language."""
        p = lambda msg, **g: i18n.pattern(msg, self.lang, **g)  # noqa: E731
        user = re.escape(self.t("User"))
        self.req_re = re.compile(
            p("Assessment id: {rid} (revision {revision})", rid=r"q\d+", revision=r"\d+")
            + r"\n[^\n]*\n[^\n]*\n[^\n]*\n<user_requirement>\n" + p("Title: {title}", title=r"[^\n]*") + r"\n"
            + p("Details: {detail}", detail=r"(?s:.*?)") + r"\n</user_requirement>")
        self.xfrom_re = re.compile(r'<message from="' + p("Linked project “{name}”", name=r'[^"]+?') + r'" kind="xproject">\n'
                                   + p("Type: {kind}", kind=r"\S+"))
        self.refine_re = re.compile(rf'<message from="{user}" kind="user">\n'
                                    + p("Please look back at whether the settings of {whose} need improving (role={role}). "
                                        "Base it on what actually happened in this run: which missing rules caused rework, "
                                        "which unclear descriptions caused misunderstandings, whether the model and effort fit.", whose=r"[^\n]*?", role=r"\w+"))
        self.user_task_re = re.compile(rf'<message from="{user}" kind="task">\n' + p("Task {key}: {title}", key=r"T\d+", title=r"[^\n]*"))
        self.returned_re = re.compile(r'<message from="[^"]*" kind="task">\n'
                                      + p("Task {key} “{title}” was sent back: {note}", key=r"T\d+", title=r"[^\n]*?", note=r"[^\n]*"))
        # review requests: tasks someone handed me to review, approvals on the user's behalf
        self.review_block_re = re.compile(r'<message from="[^"]*" kind="review">\n.*?\n</message>', re.S)
        self.task_review_re = re.compile(p("Task {key} “{title}” was delivered; please review it.", key=r"T\d+", title=r"[^\n]*?"))
        self.gate_review_re = re.compile(p("Please approve {gid} “{title}” on the user's behalf.", gid=r"g\d+", title=r"[^\n]*?"))
        self.from_re = re.compile(r'<message from="' + p("{name} ({id})", name=r'[^"]*?', id=r"t\d+")
                                  + r'" kind="(?P<kind>\w+)">\n(?P<body>.*?)\n</message>', re.S)
        self.task_no_re = re.compile(p(TASK_NO, id=r"T\d+") + "|" + p("Task {key}: {title}", key=r"T\d+", title=r"[^\n]*"))
        self.approved_re = re.compile(p("{who} approved.", who=r"[^\n]*?") + r"(\s|$)")

    def _role_name(self, key: str) -> str:
        return i18n.resource("roles", self.lang)["role"][key]["name"]

    # ---------- small helpers ----------
    async def _sleep(self, lo: float = 0.8, hi: float = 2.0) -> None:
        await asyncio.sleep(random.uniform(lo, hi) / SPEED)
        if self._interrupted:
            raise _Interrupted

    def _console_tool(self, name: str, args: dict[str, Any]) -> str:
        self._tool_ids += 1
        tid = f"demo-{self._tool_ids}"
        self.emit("console", kind="tool", tool=name, id=tid, input=args)
        return tid

    async def _tool(self, name: str, detail: str, ok: bool = True, output: str = "") -> None:
        self.emit("agent.tool_use", tool=name, input=detail, denied=None)
        cid = self._console_tool(name, {"command" if name == "Bash" else "file_path": detail})
        await self._sleep(0.6, 1.6)
        output = output or (self.t("done") if ok else self.t("failed"))
        self.emit("agent.tool_result", tool=name, ok=ok, output=output)
        self.emit("console", kind="result", id=cid, ok=ok, output=output)
        self.cost += random.uniform(0.02, 0.09)

    async def _call(self, name: str, **args: Any) -> str:
        cid = self._console_tool(name, args)
        try:
            out = await self.tools[name].handler(args)
        except Exception as e:
            self.emit("console", kind="result", id=cid, ok=False, output=str(e))
            raise
        self.emit("console", kind="result", id=cid, ok=True, output=out)
        return out

    async def _find(self, role: str) -> str | None:
        rows = json.loads(await self._call("list_agents"))
        hits = [r["id"] for r in rows if r["role"] == role]
        return hits[-1] if hits else None

    def _task(self, fallback: str) -> str:
        return self.task_no or fallback

    def _say(self, text: str) -> None:
        self.emit("agent.text", text=text)
        self.emit("console", kind="text", text=text)

    def _msgs(self, prompt: str) -> list[tuple[str, str, str, str]]:
        return [(m.group("name"), m.group("id"), m.group("kind"), m.group("body")) for m in self.from_re.finditer(prompt)]

    # ---------- AgentRunner protocol ----------
    async def start(self) -> None:
        await asyncio.sleep(0.2)

    async def interrupt(self) -> None:
        self._interrupted = True

    async def close(self) -> None:
        pass

    async def run_turn(self, prompt: str) -> TurnResult:
        self.turns += 1
        self._interrupted = False
        msgs = self._msgs(prompt)
        found = list(self.task_no_re.finditer(prompt))
        if found:
            self.task_no = found[-1].group("id") or found[-1].group("key")
        try:
            reviewed = await self._reviews(prompt)
            if reviewed:
                prompt = self.review_block_re.sub("", prompt)
                msgs = [m for m in msgs if m[2] != "review"]
                if "<message" not in prompt:      # this turn only had review requests
                    self.cost += 0.02
                    return TurnResult(text=reviewed, cost_usd=round(self.cost, 4), stop_reason="end_turn")
            special = await self._from_user(prompt)
            if self.ctx.role.key == "analyst" and self.req_re.search(prompt):   # assessments first; other tasks of the batch are ignored
                special = await self._analyst(prompt, msgs)
            if special:
                self.cost += 0.02
                return TurnResult(text=special, cost_usd=round(self.cost, 4), stop_reason="end_turn")
            role = self.ctx.role.key
            if role == "architect":
                text = await self._lead(prompt, msgs)
            else:
                text = await getattr(self, f"_{role}", self._generic)(prompt, msgs)
            if reviewed:
                text = reviewed + "\n\n" + text
        except _Interrupted:
            return TurnResult(text=self.t("(interrupted)"), cost_usd=self.cost, stop_reason="interrupted")
        self.cost += 0.03
        return TurnResult(text=text, cost_usd=round(self.cost, 4), stop_reason="end_turn")

    async def _reviews(self, prompt: str) -> str | None:
        """Tasks handed to me for review and approvals on the user's behalf: in the demo, a quick look and a pass."""
        t = self.t
        lines = []
        for block in self.review_block_re.findall(prompt):
            for m in self.gate_review_re.finditer(block):
                gid, title = m.group("gid"), m.group("title")
                self._say(t("Approving {gid} for the user: reading the design and the contract first.", gid=gid))
                await self._tool("Read", "design/flow.md")
                await self._tool("Read", "api/contract.yaml")
                try:
                    await self._call("decide_gate", gate_id=gid, approve=True,
                                     comment=t("The design covers every acceptance criterion and the contract has all error codes and paging; implementation can start."))
                    lines.append(t("- Approved {gid} “{title}” for you: design and contract are complete", gid=gid, title=title))
                except ValueError as e:
                    lines.append(t("- {gid} not handled: {error}", gid=gid, error=e))
            for m in self.task_review_re.finditer(block):
                tid, title = m.group("key"), m.group("title")
                await self._tool("Read", t("delivered files"))
                await self._tool("Bash", "pytest -q")
                try:
                    await self._call("review_task", task_id=tid, accept=True, note=t("Read the change; tests pass"))
                    lines.append(t("- Reviewed {key} “{title}”: accepted", key=tid, title=title))
                except ValueError as e:
                    lines.append(t("- {key} not reviewed: {error}", key=tid, error=e))
        return "\n".join(lines) or None

    async def _from_user(self, prompt: str) -> str | None:
        """Two actions from a member's panel: assign a task directly, or ask the member to look back at its role."""
        t = self.t
        m = self.refine_re.search(prompt)
        if m and "propose_role_update" in self.tools:
            role = m.group("role")
            self._say(t("Looking back at the problems this role ran into during this run."))
            await self._sleep()
            rule = t(REFINE_RULES[role]) if role in REFINE_RULES else t("When done, list the changed files and the remaining risks in the report.")
            try:
                await self._call("propose_role_update", role=role, append=f"- {rule}",
                                 reason=t("This caused rework in this run; as a role rule it will not happen again"))
            except ValueError as e:
                return t("No proposal: {error}", error=e)
            return t("Proposed appending a rule to the role: {rule}", rule=rule)
        back = [(x.group("key"), x.group("title"), x.group("note")) for x in self.returned_re.finditer(prompt)]
        if back and not self.ctx.role.is_lead:      # a task you sent back: fix it as asked and hand it in again
            for tid, _title, note in back:
                await self._tool("Edit", DEMO_DIRS.get(self.ctx.role.key, "notes/") + "change.md")
                await self._call("update_task", task_id=tid, status="review", note=t("Changed as asked: {note}", note=note))
            return ("\n".join(t("- {key} “{title}” is fixed as you asked: {note}", key=tid, title=title, note=note) for tid, title, note in back)
                    + "\n\n" + t("Please take another look."))
        tasks = [(x.group("key"), x.group("title")) for x in self.user_task_re.finditer(prompt)]
        if tasks and not self.ctx.role.is_lead:   # the architect coordinates the team as usual
            done = []
            path = DEMO_DIRS.get(self.ctx.role.key, "notes/") + "change.md"
            for tid, title in tasks:              # one turn may bring several tasks
                await self._call("update_task", task_id=tid, status="in_progress")
                await self._tool("Read", "README.md")
                await self._tool("Edit", path)
                await self._call("update_task", task_id=tid, status="review", note=t("Done; waiting for your confirmation"))
                done.append(t("{id} “{title}”", id=tid, title=title))
            return t("{tasks} done; waiting for your confirmation.\nChanges: {path}; self-tested.", tasks=t(", ").join(done), path=path)
        return None

    # ---------- architect ----------
    async def _lead(self, prompt: str, msgs: list[tuple[str, str, str, str]]) -> str:
        t, rn = self.t, self._role_name
        for name, _tid, kind, _ in msgs:
            if kind == "report":
                self.reported.add(name.split("#")[0])
        await self._cross_project(prompt)
        task_no = lambda key: " " + t(TASK_NO, id=self.ids[key])  # noqa: E731
        if self.phase == 0:
            self._say(t("Reading the requirement and the codebase first, then writing acceptance criteria and a design note."))
            await self._tool("Read", "README.md")
            await self._tool("Write", "docs/adr/001-plan.md")
            self.ids = {}
            for key, title in [("spec", "Interaction spec"), ("contract", "Interface contract"), ("fe", "Frontend implementation"),
                               ("be", "Backend implementation"), ("tests", "Acceptance tests"), ("review", "Code and security review")]:
                self.ids[key] = re.search(r"T\d+", await self._call("create_task", title=t(title))).group(0)
            await self._call("spawn_agent", role="ux",
                             task=t("Write the interaction spec for the requirement to design/flow.md: flow, every UI state, keyboard use, narrow-screen behavior.") + task_no("spec"))
            await self._call("spawn_agent", role="backend",
                             task=t("Only write the interface contract to api/contract.yaml for now (requests, responses, error codes); do not implement it.") + task_no("contract"))
            self.phase, self.reported = 1, set()
            return t("Started UX Design and Backend on the design and the contract; waiting for their reports.")
        if self.phase == 1 and {rn("ux"), rn("backend")} <= self.reported:
            while True:
                ans = await self._call("request_approval", title=t("Design and interface contract final"),
                                       summary=t("Interaction spec design/flow.md, interface contract api/contract.yaml. Implementation starts after approval."))
                if self.approved_re.match(ans):
                    break
                self._say(t("Revising the design note as the user asked."))
                await self._tool("Edit", "docs/adr/001-plan.md")
            fe = await self._call("spawn_agent", role="frontend",
                                  task=t("Implement the UI from design/flow.md and api/contract.yaml; only change web/.") + task_no("fe"))
            be = await self._find("backend")
            await self._call("send_message", to=be, content=t("The design is approved: implement the API from api/contract.yaml; only change api/ and db/.") + task_no("be"))
            await self._call("spawn_agent", role="qa",
                             task=t("Write tests in tests/ from acceptance criteria AC-1 to AC-4 and the interface contract, and run them; do not change business code.") + task_no("tests"))
            self.phase, self.reported = 2, set()
            return t("The design is approved; implementation starts. {detail}", detail=fe)
        if self.phase == 2 and {rn("frontend"), rn("qa")} <= self.reported:
            await self._call("spawn_agent", role="reviewer",
                             task=t("Review this git diff: correctness, maintainability, accessibility. Send issues straight to the owner.") + task_no("review"))
            await self._call("spawn_agent", role="security",
                             task=t("The change touches user input and permissions: check for privilege escalation and injection; send issues to Backend."))
            ux = await self._find("ux")
            await self._call("send_message", to=ux, content=t("Implementation is done. Start the dev server, take acceptance screenshots at 1280px and 390px width, and send issues to Frontend."))
            self.phase, self.reported = 3, set()
            return t("Verification phase: code review, security review and screenshot acceptance in parallel.")
        if self.phase == 3 and {rn("reviewer"), rn("security"), rn("ux")} <= self.reported:
            await self._tool("Bash", "pytest && npm test")
            await self._call("propose_memory", scope="project",
                             content=t("Member search endpoints must check that the caller belongs to the project before returning results"),
                             reason=t("The security review found member enumeration across projects this time; similar endpoints must all do this"))
            self.phase = 4
        if self.phase == 4:
            return t("Delivered:\n- UI and API are implemented; acceptance criteria AC-1 to AC-4 all pass\n"
                     "- The accessibility issue from code review and the privilege issue from security review are fixed\n"
                     "- Screenshot acceptance passed\nOpen issues: none.")
        return t("Got it; waiting for the other members' reports.")

    async def _cross_project(self, prompt: str) -> None:
        """Demo of project links: in the first turn read the docs a linked project shares and send it a note;
        answer each suggestion or question from the other side once."""
        if "send_to_project" not in self.tools:
            return
        for m in self.xfrom_re.finditer(prompt):
            if m.group("kind") != self.t("Reply"):
                await self._sleep()
                await self._call("send_to_project", project=m.group("name"), kind="reply",
                                 content=self.t("Got it. We will consider this suggestion in our design; contract changes go to the user for approval first, and we will share the outcome."))
        if self.turns != 1:
            return
        rows = await self._call("list_linked_projects")
        if not rows.startswith("["):
            return
        for p in json.loads(rows):
            if p["readable_paths"]:
                path = p["readable_paths"][0]
                try:
                    await self._call("read_linked_project", project=p["name"], path=path)
                except ValueError:
                    pass
            await self._call("send_to_project", project=p["name"], kind="suggestion",
                             content=self.t("Our new requirement will call your member query API. Please add paging parameters "
                                            "and a 403 error code to the interface contract so we can align."))

    # ---------- roles ----------
    async def _ux(self, prompt: str, msgs) -> str:
        t = self.t
        if self.turns == 1:
            await self._call("update_task", task_id=self._task("T1"), status="in_progress")
            await self._tool("mcp__playwright__browser_take_screenshot", t("current pages, 1280px and 390px"))
            await self._tool("Write", "design/flow.md")
            await self._call("update_task", task_id=self._task("T1"), status="review")
            return t("Interaction spec done: design/flow.md, with 4 states, keyboard use and narrow-screen rules.")
        await self._tool("Bash", "npm run dev")
        await self._tool("mcp__playwright__browser_navigate", "http://localhost:5173")
        await self._tool("mcp__playwright__browser_take_screenshot", "1280px")
        await self._tool("mcp__playwright__browser_resize", "390x844")
        await self._tool("mcp__playwright__browser_take_screenshot", "390px")
        fe = await self._find("frontend")
        if fe:
            await self._call("send_message", to=fe, content=t("Screenshot acceptance: at 390px the dropdown overflows the right edge; it should hug the edge and scroll. See the 390px screenshot."))
        return t("Screenshot acceptance done: 1 narrow-screen issue sent to Frontend; the rest matches the spec.")

    async def _backend(self, prompt: str, msgs) -> str:
        t, rn = self.t, self._role_name
        if self.turns == 1:
            await self._tool("Read", "db/schema.sql")
            await self._tool("Write", "api/contract.yaml")
            return t("Interface contract draft done: api/contract.yaml.")
        done = []
        for frm, tid, _kind, _text in msgs or [("", "", "", "")]:  # one turn may bring several messages; handle each
            if frm.startswith(rn("frontend")):
                await self._tool("Edit", "api/contract.yaml")
                await self._call("send_message", to=tid, content=t("Added cursor paging; the contract is now v2."))
                done.append(t("Answered Frontend: added paging"))
            elif frm.startswith(rn("qa")) or frm.startswith(rn("security")):
                await self._tool("Edit", "api/handlers.py")
                await self._tool("Bash", "pytest tests/api -q")
                await self._call("send_message", to=tid, content=t("Fixed; please check again."))
                done.append(t("Fixed the issue raised by {who}", who=frm))
            else:
                await self._call("update_task", task_id=self._task("T4"), status="in_progress")
                await self._tool("Edit", "api/handlers.py")
                await self._tool("Edit", "db/migrations/002.sql")
                await self._tool("Bash", "pytest tests/api -q")
                await self._call("update_task", task_id=self._task("T4"), status="review")
                done.append(t("API implemented; unit tests pass"))
        return t("; ").join(done) + t(".")

    async def _frontend(self, prompt: str, msgs) -> str:
        t = self.t
        if self.turns == 1:
            await self._call("update_task", task_id=self._task("T3"), status="in_progress")
            be = await self._find("backend")
            await self._call("send_message", to=be, content=t("Does the search API need paging? There may be thousands of rows."))
            await self._tool("Edit", "web/src/Feature.tsx")
            await self._tool("Bash", "npm run build")
            await self._call("update_task", task_id=self._task("T3"), status="review")
            return t("UI implemented; the build passes.")
        await self._tool("Edit", "web/src/Feature.tsx")
        await self._tool("Bash", "npm run build")
        return t("Changed as {who} suggested.", who=msgs[0][0] if msgs else t("the feedback"))

    async def _qa(self, prompt: str, msgs) -> str:
        t = self.t
        if self.turns == 1:
            await self._call("update_task", task_id=self._task("T5"), status="in_progress")
            await self._tool("Write", "tests/test_feature.py")
            await self._tool("Bash", "pytest tests -q", ok=False, output="2 failed, 12 passed")
            be = await self._find("backend")
            await self._call("send_message", to=be, content=t("AC-3 fails: members removed from the project still show up in search. Repro: tests/test_feature.py::test_removed_member"))
            return t("Tests written; 2 failures sent to Backend. Rerunning after the fix.")
        await self._tool("Bash", "pytest tests -q", output="14 passed")
        await self._call("propose_memory", scope="role",
                         content=t("For features with member lists, tests must cover members removed from the project"),
                         reason=t("AC-3 slipped through exactly here this time"))
        await self._call("update_task", task_id=self._task("T5"), status="done")
        return t("Rerun passes: AC-1 to AC-4 all pass, 14 tests in total.")

    async def _reviewer(self, prompt: str, msgs) -> str:
        t = self.t
        if self.turns > 1:
            return t("Re-check passed.")
        await self._tool("Bash", "git diff --stat")
        await self._tool("Read", "web/src/Feature.tsx")
        fe = await self._find("frontend")
        await self._call("send_message", to=fe, content=t("web/src/Feature.tsx:42 the dropdown lacks aria-activedescendant, so screen readers cannot read the current item."))
        return t("Review done: 1 accessibility issue sent to Frontend; nothing else.")

    async def _security(self, prompt: str, msgs) -> str:
        t = self.t
        if self.turns > 1:
            await self._tool("Read", "api/handlers.py")
            return t("Re-check passed: the privilege issue is fixed.")
        await self._tool("Bash", "git diff api/")
        await self._tool("Grep", "permission")
        be = await self._find("backend")
        await self._call("send_message", to=be, content=t("The search endpoint in api/handlers.py does not check that the caller belongs to the project, so members can be enumerated."))
        return t("Security review done: 1 privilege issue sent to Backend.")

    async def _analyst(self, prompt: str, msgs) -> str:
        """Demo requirements analyst: fewer than 8 characters or a vague word -> clarify, otherwise accept. Never rejects."""
        t = self.t
        vague = {i18n.t(w, lang) for w in VAGUE for lang in i18n.LANGS}
        out = []
        for m in self.req_re.finditer(prompt):
            rid, title, detail = m.group("rid"), m.group("title").strip(), m.group("detail").strip()
            await self._tool("Read", "README.md")
            if len(title) < 8 or any(w in title + detail for w in vague):
                await self._call("assess_requirement", requirement_id=rid, verdict="clarify", summary="",
                                 reasons=[t("The requirement is too short or too vague")],
                                 questions=[t("Please describe the result you want and how to tell it is done")],
                                 suggested_goal=t("{title} (please add: what to build, and when it counts as done)", title=title))
                out.append(f"{rid}: clarify")
            else:
                await self._call("assess_requirement", requirement_id=rid, verdict="accept",
                                 summary=t("Goal: {title}\nScope: implement as described, no unrelated changes\nAcceptance: list the changes and self-test results when done", title=title))
                out.append(f"{rid}: accept")
        return t("Assessed: {list}", list=t("; ").join(out)) if out else t("Nothing to assess.")

    async def _generic(self, prompt: str, msgs) -> str:
        await self._tool("Read", "README.md")
        return self.t("Done.")


class _Interrupted(Exception):
    pass
