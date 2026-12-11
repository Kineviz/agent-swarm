"""Member console output: the store (append, read from an offset, paging, limits, ids) and what a demo run
writes there. Calls no model."""
import asyncio
import json
import os
import sys
import tempfile
from collections import Counter
from pathlib import Path

os.environ.setdefault("SWARM_DEMO_SPEED", "40")
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from swarm.console import Console  # noqa: E402
from swarm.orchestrator import Platform  # noqa: E402


def test_store() -> None:
    with tempfile.TemporaryDirectory() as d:
        c = Console(Path(d))
        assert c.read("run-1", "t1") == {"entries": [], "more": False}
        c.append("run-1", "t1", "turn", n=1, prompt="hello")
        c.append("run-1", "t1", "tool", tool="Bash", id="x", input={"command": "ls"})
        c.append("run-1", "t1", "result", id="x", ok=True, output="a\nb")
        c.append("run-1", "t1", "end", ok=True, text="done")
        r = c.read("run-1", "t1")
        assert [e["seq"] for e in r["entries"]] == [1, 2, 3, 4] and not r["more"]
        assert r["entries"][2]["output"] == "a\nb"                    # line breaks kept
        assert json.loads(r["entries"][1]["input"]) == {"command": "ls"}   # structured input stored as JSON text
        assert [e["seq"] for e in c.read("run-1", "t1", after=2)["entries"]] == [3, 4]
        page = c.read("run-1", "t1", limit=3)
        assert len(page["entries"]) == 3 and page["more"]
        # a new process continues the numbering after what is on disk
        c2 = Console(Path(d))
        assert c2.append("run-1", "t1", "text", text="again")["seq"] == 5
        # long values are cut with a note
        big = c2.append("run-1", "t2", "result", id="y", ok=True, output="x" * 9000)
        assert len(big["output"]) < 8100 and "more characters" in big["output"]
        for bad in (("../x", "t1"), ("run-1", "a/b"), ("", "t1")):
            try:
                c2.read(*bad)
            except ValueError:
                pass
            else:
                raise AssertionError(f"path not refused: {bad}")
        try:
            c2.append("run-1", "t1", "nonsense")
        except ValueError:
            pass
        else:
            raise AssertionError("unknown kind accepted")
    print("ok   console store")


async def test_demo_console() -> None:
    with tempfile.TemporaryDirectory() as d:
        p = Platform(Path(d))
        proj = await p.create_project("Demo", None, None)
        p.projects.set_policy(proj["id"], {"tasks": "agent", "gates": "auto", "requirements": "off"})
        run = await p.create_run("Comments support @mentions of members", None, "demo", 5.0, project_id=proj["id"], lang="en")
        for _ in range(600):
            await asyncio.sleep(0.05)
            if run.status == "idle" and any(t.role.key == "security" for t in run.threads.values()):
                break
        lead = run.lead().id
        entries = p.console.read(run.id, lead, limit=2000)["entries"]
        kinds = Counter(e["kind"] for e in entries)
        await p.shutdown()
    assert kinds["turn"] >= 2 and kinds["end"] == kinds["turn"], kinds
    assert kinds["tool"] and kinds["tool"] == kinds["result"], kinds
    assert kinds["text"], kinds
    first = entries[0]
    assert first["kind"] == "turn" and first["n"] == 1 and first["system"] and "<message" in first["prompt"]
    assert all(e.get("system") is None for e in entries[1:] if e["kind"] == "turn")   # the system prompt only once
    tools = {e["tool"] for e in entries if e["kind"] == "tool"}
    assert {"create_task", "spawn_agent", "request_approval"} <= tools, tools
    ends = [e for e in entries if e["kind"] == "end"]
    assert all(e["ok"] and e["text"] for e in ends)
    print("ok   demo run console:", dict(kinds))


test_store()
asyncio.run(test_demo_console())
print("OK")
