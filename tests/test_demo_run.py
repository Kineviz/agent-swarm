"""A whole demo-mode run, in every UI language: start members, exchange messages, approval (sent back once,
then approved), delivery. Calls no model."""
import asyncio
import os
import sys
import tempfile
from collections import Counter
from pathlib import Path

os.environ.setdefault("SWARM_DEMO_SPEED", "40")
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from swarm import i18n  # noqa: E402
from swarm.orchestrator import Platform  # noqa: E402
from swarm.roles import builtin  # noqa: E402


async def demo(lang: str) -> None:
    with tempfile.TemporaryDirectory() as d:
        p = Platform(Path(d))
        proj = await p.create_project("Demo", None, None)
        p.projects.set_policy(proj["id"], {"tasks": "user", "gates": "user", "requirements": "off"})   # "you approve": send back once, then approve
        run = await p.create_run("Comments support @mentions of members", None, "demo", 5.0, project_id=proj["id"], lang=lang)
        rejected = False
        for _ in range(600):
            await asyncio.sleep(0.05)
            for gid, fut in list(run.gates.items()):
                if not fut.done():
                    run.resolve_gate(gid, approved=rejected, comment="" if rejected else "Add the error states")
                    rejected = True
            if run.status == "idle" and any(t.role.key == "security" for t in run.threads.values()):
                break
        evs = p.bus.history(run.id)
        types = Counter(e["type"] for e in evs)
        names = sorted(t.name for t in run.threads.values())
        msgs = [(e["frm"], e["to"], e["kind"]) for e in evs if e["type"] == "message"]
        out = [e for e in evs if e["type"] == "run.output"]
        created = next(e for e in evs if e["type"] == "run.created")
        await p.shutdown()

        print(f"[{lang}] members:", names)
        print(f"[{lang}] messages:", len(msgs), " approvals:", types["gate.requested"])
        assert created["lang"] == lang
        assert run.status == "interrupted"   # platform shutdown: marked interrupted, resumed at the next start
        roles = builtin(lang)
        assert set(names) == {roles[k].name for k in ("architect", "ux", "backend", "frontend", "qa", "reviewer", "security")}
        assert types["gate.requested"] == 2 and types["gate.resolved"] == 2
        assert [e["by"] for e in evs if e["type"] == "gate.resolved"] == ["user", "user"]
        assert out and "AC-1" in out[-1]["text"] and "AC-4" in out[-1]["text"]   # the delivery summary
        assert types["error"] == 0


async def main() -> None:
    for lang in i18n.LANGS:
        await demo(lang)
    print("OK")


asyncio.run(main())
