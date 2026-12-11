"""Claude Code session watcher: transcript parsing, live state, project grouping, merges, conflicts.

Uses synthetic transcripts in a temporary directory and a fake live-session list; never runs `claude`.
"""
import json
import os
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from swarm.ccwatch import CCWatch, summarize  # noqa: E402

NOW = time.time()


def iso(ts: float) -> str:
    return datetime.fromtimestamp(ts, timezone.utc).isoformat().replace("+00:00", "Z")


def rec(kind: str, ts: float, cwd: str, sid: str, content, **extra) -> dict:
    r = {"parentUuid": None, "isSidechain": False, "type": kind, "timestamp": iso(ts), "cwd": cwd, "sessionId": sid,
         "entrypoint": extra.pop("entrypoint", "cli"), "gitBranch": extra.pop("branch", "main"), "version": "2.1.0",
         "message": {"role": kind, "content": content, **extra.pop("msg", {})}}
    r.update(extra)
    return r


def tool_use(tid: str, name: str, inp: dict) -> dict:
    return {"type": "tool_use", "id": tid, "name": name, "input": inp}


def tool_result(tid: str, error: bool = False) -> dict:
    return {"type": "tool_result", "tool_use_id": tid, "content": "secret output", "is_error": error}


def write(path: Path, records, mode="w") -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, mode) as f:
        for r in records:
            f.write(json.dumps(r) + "\n")


def git_init(path: Path) -> None:
    path.mkdir(parents=True, exist_ok=True)
    subprocess.run(["git", "init", "-q", str(path)], check=True)


class Live:
    def __init__(self):
        self.rows = []

    def __call__(self):
        return list(self.rows)


passed = failed = 0


def check(name, fn):
    global passed, failed
    try:
        fn()
        passed += 1
        print("ok  ", name)
    except Exception as e:  # noqa: BLE001
        failed += 1
        import traceback
        traceback.print_exc()
        print("FAIL", name, e)


def setup(root: Path):
    root = Path(os.path.realpath(root))   # group paths are resolved (macOS temp dirs sit behind a symlink)
    projects = root / "projects"
    repo = root / "work" / "shop"
    git_init(repo)
    (repo / "api").mkdir()
    other = root / "work" / "notes"
    other.mkdir(parents=True)
    live = Live()
    w = CCWatch(root / "data", root=projects, live=live, projects=lambda: [])
    return w, live, projects, repo, other


def t_parse_and_state():
    with tempfile.TemporaryDirectory() as d:
        root = Path(os.path.realpath(d))
        w, live, projects, repo, other = setup(root)
        sid = "11111111-aaaa"
        f = projects / "-shop" / f"{sid}.jsonl"
        t0 = NOW - 600
        write(f, [
            {"type": "api-request-blob", "sessionId": sid, "payload": "x" * 1000},
            rec("user", t0, str(repo), sid, "Fix the checkout bug"),
            rec("assistant", t0 + 1, str(repo), sid, [tool_use("t1", "Bash", {"command": "pytest -q", "description": "Run tests"})],
                msg={"id": "m1", "model": "claude-opus-5-5", "usage": {"input_tokens": 10, "output_tokens": 5, "cache_read_input_tokens": 100, "cache_creation_input_tokens": 20}}),
            rec("assistant", t0 + 1, str(repo), sid, [tool_use("t2", "Edit", {"file_path": str(repo / "api" / "cart.py"), "old_string": "a", "new_string": "b"})],
                msg={"id": "m1", "model": "claude-opus-5-5", "usage": {"input_tokens": 10, "output_tokens": 5, "cache_read_input_tokens": 100, "cache_creation_input_tokens": 20}}),
            rec("user", t0 + 4, str(repo), sid, [tool_result("t1", error=True)]),
            rec("user", t0 + 5, str(repo), sid, [tool_result("t2")]),
            rec("assistant", t0 + 6, str(repo), sid, [tool_use("t3", "Skill", {"skill": "review"})], msg={"id": "m2"}),
            rec("user", t0 + 7, str(repo), sid, [tool_result("t3")]),
            rec("user", t0 + 8, str(repo), sid, "<command-name>/compact</command-name><command-message>compact</command-message>"),
            rec("user", t0 + 9, str(repo), sid, "<system-reminder>ignored</system-reminder>"),
            {"type": "ai-title", "aiTitle": "Checkout bug", "sessionId": sid},
        ])
        live.rows = [{"pid": 42, "sessionId": sid, "cwd": str(repo / "api"), "status": "busy", "waitingFor": None}]
        o = w.overview()
        assert len(o["groups"]) == 1, o["groups"]
        g = o["groups"][0]
        assert g["path"] == str(repo) and g["name"] == "shop", g
        s = g["sessions"][0]
        assert s["state"] == "busy" and s["pid"] == 42
        assert s["title"] == "Checkout bug"
        assert s["calls"] == 3 and s["errors"] == 1 and s["prompts"] == 1, s
        assert dict(s["skills"]) == {"review": 1}, s["skills"]
        assert dict(s["commands"]) == {"/compact": 1}
        assert s["tokens"]["out"] == 5, s["tokens"]   # one reply split over two records counts once
        assert s["context"] == 130
        assert s["doing"] == "review", s["doing"]
        d = w.session(sid)
        kinds = [e["kind"] for e in d["events"]]
        assert kinds == ["prompt", "tool", "tool", "skill", "command"], kinds
        bash = d["events"][1]
        assert bash["sum"] == "Run tests" and bash["ok"] is False and bash["dur"] == 3.0, bash
        assert d["events"][2]["sum"] == "api/cart.py"
        assert "text" not in d["events"][0], "prompt text must stay hidden unless asked for"
        assert w.session(sid, prompts=True)["events"][0]["text"] == "Fix the checkout bug"
        assert d["file_list"][0][0] == "api/cart.py"
        assert "secret output" not in json.dumps(d), "tool output must never be exposed"
        # waiting, then ended (gone from the live list, still today)
        w.live_at = 0
        live.rows = [{"pid": 42, "sessionId": sid, "cwd": str(repo), "status": "waiting", "waitingFor": "input needed"}]
        s = w.overview()["groups"][0]["sessions"][0]
        assert s["state"] == "waiting" and s["waiting_for"] == "input needed"
        w.live_at = 0
        live.rows = []
        g = w.overview()["groups"][0]
        assert g["sessions"][0]["state"] == "ended" and g["history"] == 0


def t_incremental_and_partial_lines():
    with tempfile.TemporaryDirectory() as d:
        root = Path(os.path.realpath(d))
        w, live, projects, repo, _ = setup(root)
        sid = "22222222-bbbb"
        f = projects / "-shop" / f"{sid}.jsonl"
        write(f, [rec("assistant", NOW - 5, str(repo), sid, [tool_use("a", "Read", {"file_path": str(repo / "x.py")})], msg={"id": "1"})])
        w.refresh(force=True)
        assert w.sessions[sid].calls == 1
        line = json.dumps(rec("assistant", NOW - 4, str(repo), sid, [tool_use("b", "Grep", {"pattern": "TODO"})], msg={"id": "2"}))
        with open(f, "a") as fh:
            fh.write(line[:30])   # a line still being written
        w.refresh(force=True)
        assert w.sessions[sid].calls == 1
        with open(f, "a") as fh:
            fh.write(line[30:] + "\n")
        w.refresh(force=True)
        assert w.sessions[sid].calls == 2 and w.sessions[sid].tools["Grep"] == 1
        seq = w.sessions[sid].seq
        w.refresh(force=True)
        assert w.sessions[sid].seq == seq, "unchanged files are not parsed again"
        write(f, [rec("assistant", NOW - 1, str(repo), sid, [], msg={"id": "3"})])   # rewritten shorter: start over
        w.refresh(force=True)
        assert w.sessions[sid].calls == 0
        f.unlink()
        w.refresh(force=True)
        assert sid not in w.sessions


def t_subagents():
    with tempfile.TemporaryDirectory() as d:
        root = Path(os.path.realpath(d))
        w, live, projects, repo, _ = setup(root)
        sid = "33333333-cccc"
        f = projects / "-shop" / f"{sid}.jsonl"
        write(f, [
            rec("assistant", NOW - 50, str(repo), sid, [tool_use("ag", "Agent", {"subagent_type": "Explore", "description": "Find callers", "prompt": "..."})], msg={"id": "1"}),
            rec("user", NOW - 40, str(repo), sid, [tool_result("ag")], toolUseResult={"agentId": "abc", "status": "completed"}),
            # an inline sidechain record must not double count when the subagent has its own file
            rec("assistant", NOW - 45, str(repo), sid, [tool_use("x", "Read", {"file_path": "/tmp/y"})], msg={"id": "s0"}, isSidechain=True),
        ])
        sub = f.with_suffix("") / "subagents" / "agent-abc.jsonl"
        write(sub, [
            rec("assistant", NOW - 45, str(repo), sid, [tool_use("x", "Read", {"file_path": "/tmp/y"})], msg={"id": "s1"}, isSidechain=True),
            rec("user", NOW - 44, str(repo), sid, [tool_result("x")], isSidechain=True),
            rec("assistant", NOW - 43, str(repo), sid, [tool_use("z", "Skill", {"skill": "lint"})], msg={"id": "s2"}, isSidechain=True),
        ])
        (sub.with_suffix(".meta.json")).write_text(json.dumps({"agentType": "Explore", "description": "Find callers", "toolUseId": "ag", "finished": True}))
        w.refresh(force=True)
        s = w.sessions[sid]
        assert s.calls == 3, s.calls   # Agent + Read + Skill (the sidechain copy in the main file is skipped)
        assert s.skills["lint"] == 1
        a = s.subs["abc"].view(NOW)
        assert a["type"] == "Explore" and a["state"] == "done" and a["calls"] == 2, a
        d = w.session(sid)
        assert any(e.get("child") == "abc" for e in d["events"])
        assert sum(1 for e in d["events"] if e["agent"] == "abc") == 2
        assert d["subagents"][0]["id"] == "abc"
        (sub.with_suffix(".meta.json")).write_text(json.dumps({"agentType": "Explore", "finished": False}))
        w.refresh(force=True)
        assert w.sessions[sid].subs["abc"].view(NOW)["state"] == "running"


def t_grouping_merge_and_history():
    with tempfile.TemporaryDirectory() as d:
        root = Path(os.path.realpath(d))
        w, live, projects, repo, other = setup(root)
        wt = root / "work" / "shop-wt"
        subprocess.run(["git", "-C", str(repo), "-c", "user.email=a@b", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"], check=True)
        subprocess.run(["git", "-C", str(repo), "worktree", "add", "-q", str(wt)], check=True)
        old = NOW - 3 * 86400
        write(projects / "-a" / "s-main.jsonl", [rec("user", NOW - 30, str(repo / "api"), "s-main", "hi")])
        write(projects / "-b" / "s-wt.jsonl", [rec("user", NOW - 20, str(wt), "s-wt", "hi")])
        write(projects / "-c" / "s-notes.jsonl", [rec("user", NOW - 10, str(other), "s-notes", "hi")])
        write(projects / "-c" / "s-old.jsonl", [rec("user", old, str(other), "s-old", "hi"), {"type": "custom-title", "customTitle": "Old notes", "sessionId": "s-old"}])
        write(projects / "-d" / "s-sdk.jsonl", [rec("user", NOW - 10, str(repo), "s-sdk", "hi", entrypoint="sdk-py")])
        live.rows = [{"pid": 7, "sessionId": "s-sdk", "cwd": str(repo), "status": "busy"},
                     {"pid": 8, "sessionId": "s-new", "cwd": str(repo), "status": "idle", "sdk": True}]
        o = w.overview()
        by = {g["path"]: g for g in o["groups"]}
        assert set(by) == {str(repo), str(other)}, list(by)   # the worktree joins its main repository
        shop = by[str(repo)]
        assert sorted(s["id"] for s in shop["sessions"]) == ["s-main", "s-wt"], shop["sessions"]
        assert shop["sdk_live"] == 2, "agent-swarm's own agents are counted, not listed"
        notes = by[str(other)]
        assert [s["id"] for s in notes["sessions"]] == ["s-notes"] and notes["history"] == 1
        h = w.history(str(other))
        assert [r["id"] for r in h] == ["s-old"] and h[0]["title"] == "Old notes"
        assert w.history(str(other), q="nothing") == []
        assert w.history(str(other), q="old")[0]["id"] == "s-old"
        # rename and merge, persisted
        w.set_group(str(other), name="Notes")
        w.set_group(str(other), merge_into=str(repo))
        o = w.overview()
        assert len(o["groups"]) == 1 and o["groups"][0]["merged"] == [str(other)]
        assert sorted(s["id"] for s in o["groups"][0]["sessions"]) == ["s-main", "s-notes", "s-wt"]
        try:
            w.set_group(str(repo), merge_into=str(other))
            raise AssertionError("a merge loop was accepted")
        except ValueError:
            pass
        w2 = CCWatch(root / "data", root=projects, live=live)
        assert w2.rules["names"][str(other)] == "Notes" and w2.rules["merge"][str(other)] == str(repo)
        w.set_group(str(other), unmerge=True)
        assert len(w.overview()["groups"]) == 2


def t_swarm_project_and_conflicts():
    with tempfile.TemporaryDirectory() as d:
        root = Path(os.path.realpath(d))
        projects = root / "projects"
        ws = root / "work" / "member-api"
        (ws / "src").mkdir(parents=True)
        live = Live()
        w = CCWatch(root / "data", root=projects, live=live,
                    projects=lambda: [{"id": "p-1", "name": "Member API", "workspace": str(ws)}])
        for sid, t in (("s1", NOW - 300), ("s2", NOW - 100)):
            write(projects / "-m" / f"{sid}.jsonl", [rec("assistant", t, str(ws / "src"), sid,
                  [tool_use("e" + sid, "Write", {"file_path": str(ws / "src" / "app.py"), "content": "x"})], msg={"id": sid})])
        o = w.overview()
        g = o["groups"][0]
        assert g["swarm"] == {"id": "p-1", "name": "Member API"} and g["name"] == "Member API", g
        assert len(g["conflicts"]) == 1, g["conflicts"]
        assert sorted(g["conflicts"][0]["sessions"]) == ["s1", "s2"] and g["conflicts"][0]["file"] == "src/app.py"
        assert o["live_source"] == "agents"


def t_no_live_list():
    with tempfile.TemporaryDirectory() as d:
        root = Path(os.path.realpath(d))
        projects = root / "projects"
        w = CCWatch(root / "data", root=projects, live=lambda: None)
        write(projects / "-x" / "s.jsonl", [rec("user", time.time() - 5, str(root), "s", "hi")])
        o = w.overview()
        assert o["live_source"] == "transcripts"
        assert o["groups"][0]["sessions"][0]["state"] == "busy"


def t_summaries():
    assert summarize("Bash", {"command": "ls -la\nrm x"}, None) == "ls -la"
    assert summarize("WebFetch", {"url": "https://example.com/a?b=1"}, None) == "example.com"
    assert summarize("Agent", {"subagent_type": "Explore", "description": "Find"}, None) == "Explore: Find"
    assert summarize("mcp__srv__tool", {"secret": "x"}, None) == ""
    long = summarize("Read", {"file_path": "/a/" + "b" * 100}, "/a")
    assert len(long) == 70 and long.startswith("…")


def t_console():
    with tempfile.TemporaryDirectory() as d:
        root = Path(os.path.realpath(d))
        w, live, projects, repo, _ = setup(root)
        sid = "44444444-dddd"
        f = projects / "-shop" / f"{sid}.jsonl"
        write(f, [
            {"type": "api-request-blob", "sessionId": sid, "payload": "x" * 100},
            rec("user", NOW - 60, str(repo), sid, "Fix the checkout bug"),
            rec("user", NOW - 59, str(repo), sid, "<system-reminder>hidden</system-reminder>"),
            rec("user", NOW - 59, str(repo), sid, "Caveat: meta", isMeta=True),
            rec("assistant", NOW - 58, str(repo), sid, [{"type": "thinking", "thinking": "Look at cart.py", "signature": "s"}], msg={"id": "1"}),
            rec("assistant", NOW - 57, str(repo), sid, [{"type": "text", "text": "Running the tests."}], msg={"id": "1"}),
            rec("assistant", NOW - 56, str(repo), sid, [tool_use("t1", "Bash", {"command": "pytest -q"}),
                                                         tool_use("t2", "mcp__srv__lookup", {"q": "x"})], msg={"id": "1"}),
            rec("user", NOW - 50, str(repo), sid, [tool_result("t1", error=True)]),
            rec("user", NOW - 49, str(repo), sid, [{"type": "tool_result", "tool_use_id": "t2", "content": [{"type": "text", "text": "found"}, {"type": "image"}]}]),
            rec("user", NOW - 40, str(repo), sid, [{"type": "text", "text": "[Request interrupted by user]"}]),
            rec("user", NOW - 30, str(repo), sid, "<command-name>/review</command-name><command-args></command-args>"),
            rec("assistant", NOW - 29, str(repo), sid, [tool_use("x", "Read", {"file_path": "/tmp/y"})], msg={"id": "s"}, isSidechain=True),
        ])
        w.refresh(force=True)
        r = w.console(sid)
        kinds = [e["kind"] for e in r["entries"]]
        assert kinds == ["turn", "thinking", "text", "tool", "tool", "result", "result", "end", "turn", "tool"], kinds
        e = r["entries"]
        assert e[0]["len"] == len("Fix the checkout bug") and "prompt" not in e[0]   # the text only on request
        assert e[3]["tool"] == "Bash" and json.loads(e[3]["input"]) == {"command": "pytest -q"} and e[4]["tool"] == "lookup"
        assert e[5] == {**e[5], "id": "t1", "ok": False, "output": "secret output"}
        assert e[6]["output"] == "found\n[image]" and e[6]["ok"] is True
        assert e[7]["reason"] == "interrupted" and e[8]["command"] == "/review"
        seqs = [x["seq"] for x in e]
        assert seqs == sorted(seqs) and len(set(seqs)) == len(seqs) and seqs[3] + 1 == seqs[4]   # two calls in one record
        assert not r["more"] and not r["partial"] and r["cursor"] == f.stat().st_size * 100
        assert w.console(sid, prompts=True)["entries"][0]["prompt"] == "Fix the checkout bug"
        # with its own subagent folder the inline sidechain copy is skipped, and the subagent is read from its file
        sub = f.with_suffix("") / "subagents" / "agent-abc.jsonl"
        write(sub, [rec("user", NOW - 29, str(repo), sid, "Find callers", isSidechain=True),
                    rec("assistant", NOW - 28, str(repo), sid, [{"type": "text", "text": "Two callers."}], msg={"id": "s1"}, isSidechain=True)])
        w.refresh(force=True)
        assert [x["kind"] for x in w.console(sid)["entries"]][-1] == "turn"
        assert [x["kind"] for x in w.console(sid, agent="abc")["entries"]] == ["turn", "text"]
        # incremental: only what was appended, and nothing from a line still being written
        cur = r["cursor"]
        with open(f, "a") as fh:
            fh.write(json.dumps(rec("assistant", NOW - 5, str(repo), sid, [{"type": "text", "text": "Done."}], msg={"id": "2"})) + "\n")
            fh.write('{"type": "user", "mess')
        n = w.console(sid, after=cur)
        assert [x["text"] for x in n["entries"]] == ["Done."] and n["entries"][0]["seq"] > cur
        assert w.console(sid, after=n["cursor"])["entries"] == []
        # paging: a small limit gives more=True and the rest follows from the cursor
        p1 = w.console(sid, limit=4)   # a record's entries are never split over two pages
        assert p1["more"] and [x["kind"] for x in p1["entries"]][-2:] == ["tool", "tool"], p1
        p2 = w.console(sid, after=p1["entries"][-1]["seq"])
        assert p2["entries"][0]["kind"] == "result" and p2["entries"][0]["id"] == "t1"
        for bad in (lambda: w.console("nope"), lambda: w.console(sid, agent="nope")):
            try:
                bad()
                raise AssertionError("expected KeyError")
            except KeyError:
                pass


def t_console_tail():
    import swarm.ccwatch as ccw
    with tempfile.TemporaryDirectory() as d:
        root = Path(os.path.realpath(d))
        w, live, projects, repo, _ = setup(root)
        sid = "55555555-eeee"
        f = projects / "-shop" / f"{sid}.jsonl"
        write(f, [rec("assistant", NOW - 100 + i, str(repo), sid, [{"type": "text", "text": f"line {i} " + "y" * 200}], msg={"id": str(i)}) for i in range(60)])
        w.refresh(force=True)
        old = ccw.CONSOLE_TAIL
        ccw.CONSOLE_TAIL = 5000
        try:
            r = w.console(sid)
        finally:
            ccw.CONSOLE_TAIL = old
        assert r["partial"] and 0 < len(r["entries"]) < 60
        assert r["entries"][-1]["text"].startswith("line 59 ")   # starts at a whole line and ends at the last one
        assert all(x["text"].startswith("line ") for x in r["entries"])
        assert not w.console(sid, after=r["cursor"])["partial"]


for name, fn in [("parse and live state", t_parse_and_state), ("incremental reads", t_incremental_and_partial_lines),
                 ("subagents", t_subagents), ("grouping, merge, history", t_grouping_merge_and_history),
                 ("agent-swarm project and conflicts", t_swarm_project_and_conflicts), ("no live list", t_no_live_list),
                 ("tool summaries", t_summaries), ("console", t_console), ("console tail", t_console_tail)]:
    check(name, fn)
print(f"{passed} passed, {failed} failed")
sys.exit(1 if failed else 0)
