# Agent Swarm

**Run a team of Claude agents on your codebase, and watch every step of their work live in the browser.**

You describe what to build. An architect agent breaks the goal down. It brings in UX, backend, frontend, QA, review and other specialists, assigns them tasks and asks for sign-off at the key points. Every agent shows on a live star map:

- what it is doing;
- who it is talking to;
- which tools it calls;
- what it has delivered.

You can step in at any time: message any agent, hand a task straight to one of them, or take over reviews and approvals yourself.

![A demo run: the architect brings in the team, tasks fly along the links, and the board fills up](media/demo.webp)

> The animation above is the built-in **demo mode**. It plays a scripted run without calling any model, so it costs nothing. Run it yourself in two commands: see [Quick start](#quick-start).

---

## Contents

- [Features](#features)
- [Screenshots](#screenshots)
- [Quick start](#quick-start)
- [How a run works](#how-a-run-works)
- [The team](#the-team)
- [Requirement review](#requirement-review)
- [Review and approval policies](#review-and-approval-policies)
- [Projects and project links](#projects-and-project-links)
- [Claude Code sessions view](#claude-code-sessions-view)
- [Stack profiles](#stack-profiles)
- [Memory](#memory)
- [Safety limits](#safety-limits)
- [Restarts and resuming](#restarts-and-resuming)
- [Configuration](#configuration)
- [Localization](#localization)
- [Architecture](#architecture)
- [Adding another model provider](#adding-another-model-provider)
- [Development](#development)

---

## Features

- **A real team, not one chat.** There are ten built-in roles:
  - Architect
  - Requirements Analyst
  - UX Designer
  - Backend
  - Frontend
  - QA
  - Code Reviewer
  - Security, DevOps and Docs, on demand

  Each role has its own prompt, model and thinking effort. Every role can change any file in the project's workspace; writes outside it are refused. You can add up to eight custom roles.
- **Live star map.** A WebGL graph built on [@kineviz/gl](https://www.npmjs.com/package/@kineviz/gl) by Kineviz:
  - every member is a node, colored by state;
  - working nodes spin a ring;
  - waiting nodes breathe amber;
  - every message flies along the link as an envelope, colored by kind.
- **Requirement review.** Tasks you submit go to a Requirements Analyst first. It accepts a task, or asks you to clarify one that is unclear or unreasonable before anyone starts work.
- **Requirements → tasks → status.** The Requirements tab shows each thing you asked for, the tasks it turned into, and how far each task has got.
- **Task board with reviews.** Members move tasks through to "in review". Another member, the task owner, or you accepts the task or sends it back with comments.
- **Approval gates.** The design sign-off and the pre-delivery sign-off can be approved:
  - by a Code Reviewer agent on your behalf;
  - automatically;
  - only by you.
- **Lead any member directly.** Skip the architect: give one member a task from the project page, the command bar or the star map's right-click menu.
- **Multiple projects, linked.** Projects can run side by side. Linked projects can:
  - read each other's shared paths;
  - message each other's architect, optionally only after you approve each message.
- **Agent console.** Click any member to see its raw output, the way it would appear in a terminal:
  - what it received each turn;
  - its thinking and text;
  - every tool call with its full input and output;
  - how each turn ended.
- **Claude Code sessions view.** A read-only map of the Claude Code sessions running on your machine outside this platform, grouped by project, with their tool calls, skills and subagents.
- **Survives restarts.** Runs are rebuilt from the event log. Claude agents resume their own sessions.
- **Demo mode.** A scripted run with no model calls, for trying the platform and for tests.
- **English and Chinese.** Both the interface and the agents' working language are localized. Each run keeps the language it was started in.

## Screenshots

| | |
|---|---|
| ![Home: projects and runs](media/home.jpg) | ![Project page: team, policies and tasks](media/project.jpg) |
| **Home**: projects, recent runs, roles | **Project**: the team, review policies, give any role a task |
| ![Run board: star map and members](media/run.jpg) | ![Requirements tab](media/requirements.jpg) |
| **Run board**: the live star map, members and activity | **Requirements**: what you asked for and the tasks it became |
| ![Member panel](media/member.jpg) | ![Roles](media/roles.jpg) |
| **Member panel**: the live console output of one agent | **Roles**: edit prompts and models, add custom roles |
| ![Claude Code sessions](media/sessions.jpg) | ![Approval gate](media/approval.jpg) |
| **Claude Code sessions** on this machine, by project | **Approval gate**, here set to be decided by you |

A short video of the same demo run is in [`media/demo.mp4`](media/demo.mp4).

## Quick start

You need Python 3.11+ and [uv](https://docs.astral.sh/uv/). Pip works too.

```bash
uv venv .venv && uv pip install --python .venv/bin/python -e .
.venv/bin/uvicorn swarm.server:app --port 8700
```

Open <http://localhost:8700>, describe what you want, and pick a mode:

| Mode | What it does |
|---|---|
| **Demo** | Plays a scripted run with no model calls and no cost. Good for a first look. |
| **Claude** | Real agents through the [Claude Agent SDK](https://github.com/anthropics/claude-agent-sdk-python). This costs money. |

For Claude mode, the platform looks for credentials in this order:

1. `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN` in the environment.
2. The `env` block of your Claude Code `settings.json`.

Screenshots taken by the UX Designer need Chrome. If you don't have it, run `npx playwright install chromium` and set `SWARM_PLAYWRIGHT_BROWSER=chromium`.

If you leave the working directory empty, the platform creates a fresh repository. **If you point it at an existing repository, the agents edit its files directly.** Commit first, or work on a separate branch.

## How a run works

```
requirement → design (UX + API contract in parallel) → approval → implementation
(backend + frontend in parallel, QA writes tests from the acceptance criteria)
→ verification (review, security, screenshots) → delivery
```

- The architect is the only member that can bring in other members and request approvals.
- It writes task ids such as `T3` into a task, or passes them to `spawn_agent`, to assign that task. A task with no owner goes to the first member that updates it.
- Each role normally has one member. The architect brings in a second member of the same role only when two independent jobs must run in parallel.
- Every turn ends with a summary. All summaries collect in the **Deliverables** tab. It is filtered to deliveries by default, with the architect's final summary pinned to the top.

On the board, click any node or member to open its **member panel**:

| Tab | What you can do |
|---|---|
| Tasks | See its tasks and their history; give it a new task. The architect's panel shows the whole board. |
| Deliverables | See every summary it has written. |
| Activity | See its tool calls, messages and errors; message it. |
| Console | See its raw output, live: the system prompt and what it received each turn, its thinking and text, every tool call with input and output, and how each turn ended (time, cost). |
| Settings | Edit its role's prompt, model and effort, which applies from the next spawn. |
| Improve | Ask it to review its own role, or ask the architect to improve the role. You review each proposed change line by line before approving it. |

## The team

Built-in roles are defined in [`swarm/roles.py`](swarm/roles.py). Their texts are in [`swarm/locales/<lang>/roles.toml`](swarm/locales/en/roles.toml).

| Role | Presence | Permissions |
|---|---|---|
| Architect (coordinator) | resident | the only role that can spawn members and request approvals |
| UX Designer | resident | browser screenshots through Playwright |
| Backend, Frontend, QA | resident | |
| Code Reviewer | resident | reviews; leaves fixes to the owner |
| Requirements Analyst | resident, appears on first review | assesses requirements only |
| Security | on demand | reviews; leaves fixes to the owner |
| DevOps, Docs | on demand | |
| Custom roles (up to 8) | your choice | read-write, or read-only with a read-only Bash allowlist |

Every built-in role can read and change any file in the workspace and run any Bash command. Who does what is agreed through tasks: the architect tells each member which files its task covers, and the prompts ask members to leave other members' work to them.

Open **Manage roles** on the home page to:

- edit any role's prompt, description, model and effort;
- restore a built-in role to its defaults;
- create, rename, disable or delete custom roles.

Overrides are stored in `data/roles.json` and apply the next time a role is spawned. A built-in role's description and prompt are kept per language: an edit made in the English interface applies to English runs, and the Chinese text stays as it was. Fields that touch permissions can only be changed in code. Agents can propose changes to their own role with `propose_role_update`, and you approve or rewrite each proposal.

> **Permission boundary.** Members are confined to the workspace: the Write and Edit tools refuse paths outside it, and Bash runs in a sandbox that keeps writes inside it. Inside the workspace nothing is off limits, so commit first or use a separate branch. When you need a role that cannot change anything, create a custom role with the read-only template.

## Requirement review

Tasks you submit go to the Requirements Analyst before they reach their target. That covers a run goal, a task from the project page or the command bar, and a task from a member panel.

| Verdict | What happens |
|---|---|
| **accept** | The task is forwarded with the analyst's tidy summary of the requirement. |
| **clarify** / **reject** | Nothing is forwarded. A card shows the verdict, the reasons, questions for you and a suggested rewrite. You can **revise and resubmit**, **go ahead anyway** (the analyst's notes are attached) or **cancel**. |

These are not reviewed:

- plain messages;
- tasks between members;
- tasks given to the analyst itself.

To skip review, turn it off in the project's review policy or disable the analyst role.

In demo mode the analyst does not call a model. It asks for clarification when a title is under 8 characters or says "whatever", and accepts everything else.

## Review and approval policies

Each project sets these on its page. Changes apply to a running run at once.

| When a member delivers a task | |
|---|---|
| **Another member reviews** (default) | The member that assigned the task reviews it with `review_task`. No member ever reviews its own task. After three send-backs, the task comes to you. |
| **Self-review** | Marking the task "in review" counts as done. |
| **You review** | You accept the task or send it back. |

| When an approval gate is reached | |
|---|---|
| **Code Reviewer approves for you** (default) | An idle reviewer, or a new one, reads the design and changes, then approves or sends back with `decide_gate`. |
| **Auto-approve** | The platform approves. |
| **You approve** | A banner waits for you. |

Whatever the policy, you can always decide first yourself.

## Projects and project links

- A **project** is a working directory, a stack profile and a one-line description. Projects can run in parallel, but each project has at most one run at a time.
- A **link** between two projects records how they relate and which paths each side shares, read-only. For example, `docs/` and `api/openapi.yaml`. Once linked:
  - Any member can call `read_linked_project` to read the paths the other project shares. Secrets, `.env` files and `.git` are never readable.
  - The architect can call `send_to_project` to send the other architect an update, suggestion, question or reply. If the other project is not running, the message waits for its next run.
  - The link can require your approval for each message.
  - A run sends at most 6 messages to the same linked project.

## Claude Code sessions view

**Claude Code sessions** on the home page shows the Claude Code sessions on this machine that run *outside* this platform. It is read-only.

![Claude Code sessions grouped by project](media/sessions.jpg)

- Live status comes from `claude agents --json --all`: working, waiting for you, or idle.
- Detail comes from the transcripts under `~/.claude/projects`:
  - tool calls;
  - skills and slash commands;
  - subagents;
  - files edited;
  - token usage.
- Click a session to open its panel. The **Console** tab shows the session's live output, read straight from its transcript: the model's text and thinking, and each tool call with its input and result. New output appears within a couple of seconds. You can switch to one subagent's output. Your own messages show only as a length, unless you turn on "Show the text of your messages". For a long transcript, only the last 2 MB is read when the tab opens. The **Overview** tab has the stats and the timeline.
- Sessions are grouped by project, in this order:
  1. the agent-swarm project whose workspace contains them;
  2. otherwise, the git repository (a worktree counts as its main repository);
  3. otherwise, the directory itself.

  You can rename groups and merge one group into another. Those rules are saved in `data/cc_groups.json`.
- The transcript format is internal to Claude Code. The parser reads only a few fields and skips anything it does not recognize, so a format change shows less instead of breaking the page.

## Stack profiles

A stack profile tells every agent the stack's conventions and commands. There are two layers, and the second overrides the first:

1. **Platform profiles**: `stacks/<name>.toml`. You pick one when starting a run. See [`stacks/react-fastapi.toml`](stacks/react-fastapi.toml).
2. **Repository config**: `<workspace>/.swarm/stack.toml`. It is versioned with the code.

```toml
name = "My stack"
common = """Conventions every role must follow"""

[roles]                       # keys are role ids: architect ux backend frontend qa reviewer security devops docs
frontend = """Extra rules for the frontend role"""

[commands]                    # agents use these to build, test and lint
"backend tests" = "uv run pytest -q"
```

## Memory

| Scope | Stored in | Used for |
|---|---|---|
| Project | `<workspace>/.swarm/memory.md` | Conventions, decisions and pitfalls of one repository, committed with the code |
| Role | `data/memory/roles/<role>.md` | Lessons for one role that apply across projects |
| Run log | `data/events.db` | The full event stream of every run, replayable at any time |

Agents can only **propose** memory, with `propose_memory`. You approve, rewrite or reject each proposal in the board's Memory tab. Newly spawned agents get the approved memory in their prompt: the latest 6000 characters of each file.

## Safety limits

- File writes are checked by a hook. These writes are refused and shown on the board:
  - writes outside the workspace;
  - any write by a custom read-only role.
- Bash runs in a sandbox that confines writes to the workspace. Set `SWARM_BASH_SANDBOX=0` to turn it off.
- Two members can exchange at most 8 direct messages back and forth. After that, the architect must decide.
- When the budget runs out, every member pauses until you add more.
- Concurrency:
  - at most 4 members calling the model at once per run;
  - at most 8 at once across the platform;
  - at most 12 members per run.
- Reads (Read, Glob, Grep) are confined to the project's workspace. Linked projects are readable only through `read_linked_project`, and only their shared paths.

## Restarts and resuming

Stopping or restarting the platform, even a crash, does not lose work in progress.

- On shutdown, each run is marked "interrupted by restart". A run only stops for good when you click **Stop run**.
- On the next start, each project's latest run that you did not stop is rebuilt from the event log with the same run id:
  - Members, tasks and pending memory proposals are restored.
  - Claude agents reattach to their sessions with the SDK's `resume`.
  - Interrupted work is sent to its member again, with a note asking it to check the workspace first.
  - Pending approvals are cancelled. The member that asked will ask again.
- Set `SWARM_AUTO_RESUME=0` to turn this off. A stopped run can still be resumed from its board, or with `POST /api/runs/{id}/resume`.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `SWARM_DATA` | `./data` | Where runs, projects, roles and memory are stored |
| `SWARM_AUTO_RESUME` | `1` | Resume unfinished runs on startup |
| `SWARM_DEMO_SPEED` | `1.0` | Demo mode speed factor; higher is faster |
| `SWARM_BASH_SANDBOX` | `1` | Run agents' Bash in a sandbox |
| `SWARM_PLAYWRIGHT_BROWSER` | (Chrome) | Browser for the UX Designer's screenshots, e.g. `chromium` |
| `ANTHROPIC_API_KEY` / `CLAUDE_CODE_OAUTH_TOKEN` | | Credentials for Claude mode |
| `CLAUDE_CONFIG_DIR` | `~/.claude` | Claude Code config: credentials, and transcripts for the sessions view |
| `SWARM_CC_DIR` | `$CLAUDE_CONFIG_DIR/projects` | Transcript folder for the sessions view |
| `SWARM_CLAUDE_BIN` | `claude` on `PATH` | The `claude` command used for live session status |

## Localization

The interface and the agents both speak **English** and **Chinese**.

- **Interface.** Use the language switch in the top bar. The choice is stored in the browser (`localStorage` key `swarm.lang`). On first visit it follows the browser's language. Interface strings live in [`web/i18n.js`](web/i18n.js).
- **Agents.** A run uses the interface language it was started in, and stores it with the run. These follow that language:
  - role prompts;
  - tool descriptions;
  - platform notices;
  - the demo script.

  The language of a run never changes, so switching the interface does not change the behavior of agents that are already working. Runs from before localization are treated as Chinese.
- **Backend strings.** These are written in English in the code, and the English text is the message id. Translations are flat TOML catalogs in [`swarm/locales/zh/`](swarm/locales/zh). Role texts are resources in `swarm/locales/<lang>/roles.toml`. The API picks the language from the `X-Swarm-Lang` header or a `?lang=` query.
- **Adding a language:**
  1. Add it to `LANGS` in [`swarm/i18n.py`](swarm/i18n.py).
  2. Copy `swarm/locales/zh/` to `swarm/locales/<lang>/` and translate the values.
  3. Add a table to `web/i18n.js`.

  `tests/test_i18n.py` fails if any message id in the code is missing from a catalog, or if a placeholder does not match.

Not translated: anything agents write, project names and descriptions, and custom roles.

## Architecture

```
swarm/
  server.py          FastAPI app: REST API, WebSocket event stream, language middleware
  orchestrator.py    Runs: threads, message delivery, task board, reviews, approvals, budget, concurrency, links
  runner.py          Model-agnostic runner protocol (AgentRunner, ToolSpec, AgentContext)
  runners/claude.py  Claude Agent SDK runner: workspace hooks, sandbox, Playwright screenshots, console output
  runners/fake.py    Demo runner: a scripted team, no model calls
  roles.py           Built-in role specs (permissions, models, tools)
  rolestore.py       Role overrides, custom roles, history and proposals (data/roles.json)
  projects.py        Projects, links and cross-project messages (data/projects.db)
  events.py          Event bus: SQLite log plus live subscribers
  memory.py          Project and role memory
  stack.py           Stack profile loading and merging
  console.py         Each member's raw console output (data/console/<run>/<member>.jsonl)
  ccwatch.py         Read-only watcher for local Claude Code sessions
  i18n.py            Message catalogs, per-run language, resource loading
  locales/           en/ and zh/ role texts and message catalogs
web/                 No-framework, no-build UI (index.html, app.js, cc.js, kgraph.js, i18n.js, style.css)
web/vendor/          Star map engine (official @kineviz/gl build), fallback renderer and role icons; no network needed
stacks/              Platform stack profiles
tools/kineviz/       Refreshes web/vendor from npm
tests/               Plain-Python test scripts
```

Everything the UI shows comes from one append-only event stream: `run.created`, `msg`, `tool`, `task`, `gate.*`, `status` and so on. The stream is stored in SQLite and pushed over a WebSocket. Opening an old run replays its events, and a restart rebuilds a run from them. The exception is each member's raw console output, which is much larger. It is written to one JSONL file per member and read on demand when you open that member's Console tab.

### Star map engine

The star map uses **[@kineviz/gl](https://www.npmjs.com/package/@kineviz/gl) 0.16.0**, the official browser build from npm (`dist/kineviz-gl.umd.js`, global `KinevizGL`, with React and three included), served unchanged from `web/vendor/`. `tools/kineviz/build.sh` pins the version, copies the build, its stylesheet and its license files, and subsets the role icons, a 3 KB subset of [Tabler Icons](https://tabler.io/icons) (MIT):

```bash
tools/kineviz/build.sh   # needs node and python3 with fonttools; to upgrade, bump the version in tools/kineviz/package.json
```

**License.** @kineviz/gl is not open source. It is © Kineviz, Inc. and free for **noncommercial use only**. Any commercial use, including use by or for a business, needs a separate written license from Kineviz (licensing@kineviz.com). The engine shows a Kineviz credit in a corner of the canvas, and the license does not allow you to remove or hide it. If you pass the engine on, include `web/vendor/kineviz-gl.LICENSE` and `web/vendor/kineviz-gl.THIRD_PARTY_LICENSES`. The rest of this repository does not depend on these terms, and the fallback renderer below is MIT.

Without WebGL2, the board falls back to a 2D [force-graph](https://github.com/vasturiano/force-graph) canvas (MIT).

## Adding another model provider

The orchestrator, event bus and UI do not depend on a model vendor. To add one:

1. Write a runner in `swarm/runners/` that implements the `AgentRunner` protocol from `swarm/runner.py`: `start`, `run_turn`, `interrupt`, `close`.
2. Convert each `ToolSpec` (JSON Schema) to the vendor's tool format.
3. Provide file, Bash and other base tools, or connect them over MCP.
4. Register the runner in `make_runner` in `swarm/runners/__init__.py`.

## Development

The tests are plain scripts. They need no model and no network:

```bash
for t in tests/test_*.py; do .venv/bin/python "$t" || break; done
```

| Test | Covers |
|---|---|
| `test_demo_run.py` | A full demo run in every language: members, tasks, approvals, deliverables |
| `test_agents.py` | Member panels: role settings, role proposals, task owners, direct tasks |
| `test_projects.py` | Projects, links, cross-project messages |
| `test_config_memory.py` | Stack profiles, memory approval, the workspace boundary, the read-only Bash allowlist |
| `test_console.py` | Member console output: the store and what a demo run writes |
| `test_roles_requirements.py` | Role management, custom roles, requirement review |
| `test_ccwatch.py` | The Claude Code sessions parser |
| `test_i18n.py` | Catalog completeness, placeholders, role resources, and no Chinese outside locale files |

The repository's rule is: **no Chinese in code or docs**. Every Chinese string belongs in `swarm/locales/zh/` or in the `zh` table of `web/i18n.js`. `test_i18n.py` enforces this.
