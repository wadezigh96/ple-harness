"""Local tests for guards.py + harness.solve() with a fake Pi and session.

Run: python3 test_guards.py   (no network, no model, no kit code)
Each guard is shown firing, with negative controls on a healthy run.
"""

from __future__ import annotations

import asyncio
import os
import pathlib
import stat
import subprocess
import sys
import tempfile

sys.path.insert(0, str(pathlib.Path(__file__).parent))
import guards  # noqa: E402
import harness  # noqa: E402
import taskbridge  # noqa: E402

PASS = []


def check(name: str, cond: bool, detail: str = "") -> None:
  PASS.append(cond)
  print(f"{'PASS' if cond else 'FAIL'}  {name}  {detail}")


# ---------- unit: manifest diff / gate / fallback honesty ----------
before = {"output/report.md": (50, "aaa"), "input.csv": (900, "bbb")}
stub_only = dict(before)
ok, reason = guards.gate_verdict(before, stub_only)
check("gate fails on untouched stubs", not ok, reason)
msg = guards.fallback_message(before, stub_only)
check(
    "fallback does not call stubs Delivered",
    "No deliverable was produced" in msg and "unchanged" in msg,
)
after = dict(before, **{"output/report.md": (4000, "ccc")})
ok, reason = guards.gate_verdict(before, after)
check("gate passes on real deliverable", ok, reason)
msg = guards.fallback_message(before, after)
check(
    "fallback lists produced, names unchanged separately",
    "output/report.md (4000 bytes)" in msg and "input.csv" in msg.split("unchanged")[1],
)
tiny = dict(before, **{"output/report.md": (60, "ddd")})
ok, reason = guards.gate_verdict(before, tiny)
check("gate fails on trivial stub rewrite", not ok, reason)
check(
    "checkpoint score prefers bigger submission",
    guards.checkpoint_score(before, after)
    > guards.checkpoint_score(before, tiny),
)
check(
    "manifest parse round-trip",
    guards.parse_manifest('noise\n{"a.txt": [3, "abc"]}') == {"a.txt": (3, "abc")},
)

# ---------- unit: loop guard ----------
loop = guards.LoopGuard()
tripped_at = None
for i in range(1, 20):
  if loop.observe("bash", {"command": "make"}):
    tripped_at = i
    break
check("loop guard trips on identical calls", tripped_at == 6, f"at {tripped_at}")
loop2 = guards.LoopGuard()
check(
    "loop guard silent on varied calls (negative control)",
    not any(loop2.observe("bash", {"command": f"step {i}"}) for i in range(30)),
)

# ---------- unit: mandatory checklist / zip validation ----------
req = guards.required_paths(
    "Read inputs/data.csv. Produce submission.zip containing report.pdf"
    " and output/results.xlsx. See template.docx for format.")
check("required paths extracted, inputs/templates excluded",
      req == ["submission.zip", "report.pdf", "output/results.xlsx"], str(req))
fails = guards.checklist_failures(
    {"missing": ["submission.zip"], "zip_errors": ["submission.zip: bad"],
     "placeholders": ["report.md"]})
check("checklist failures named", len(fails) == 3, "; ".join(fails))
import subprocess as _sp, tempfile as _tf, os as _os, zipfile as _zf
with _tf.TemporaryDirectory() as _d:
  with _zf.ZipFile(_os.path.join(_d, "submission.zip"), "w") as z:
    z.writestr("report.md", "TODO fill this")
  _r = _sp.run(guards.validate_cmd(["submission.zip", "nope.pdf"]),
               shell=True, cwd=_d, capture_output=True, text=True)
  _v = guards.parse_validation(_r.stdout)
  check("zip validation catches placeholder + missing",
        _v.get("missing") == ["nope.pdf"]
        and _v.get("placeholders") == ["submission.zip!report.md"], str(_v))

# ---------- simulated solve() ----------
FAKE_PI = """#!/usr/bin/env python3
import json, os, pathlib, sys, time
instruction = sys.stdin.read()
workdir = pathlib.Path(os.environ["TASK_WORKDIR"])
def emit(obj): print(json.dumps(obj), flush=True)
def reply(text):
    emit({"type": "message_end", "message": {"role": "assistant",
          "content": [{"type": "text", "text": text}], "usage": {}}})
if "MODE=loop" in instruction and "repair attempt" not in instruction:
    for _ in range(12):
        emit({"type": "tool_execution_start", "toolName": "bash",
              "args": {"command": "make"}})
        time.sleep(0.05)
    time.sleep(30)  # would burn the budget without the breaker
elif "MODE=nodeleiver" in instruction and "repair attempt" not in instruction:
    reply("All done, trust me.")  # claims done, writes nothing
elif "MODE=degrade" in instruction:
    out = workdir / "output"; out.mkdir(exist_ok=True)
    (out / "submission.txt").write_text("x" * 5000)
    time.sleep(1.2)  # let the checkpoint poller snapshot the good state
    (out / "submission.txt").write_text("y" * 300)
    reply("Done (degraded).")
elif "MODE=healthy" in instruction:
    out = workdir / "output"; out.mkdir(exist_ok=True)
    (out / "submission.txt").write_text("result " * 500)
    emit({"type": "tool_execution_start", "toolName": "bash",
          "args": {"command": "ls output"}})
    reply("Delivered output/submission.txt")
else:  # repair continuation: actually produce the deliverable
    out = workdir / "output"; out.mkdir(exist_ok=True)
    (out / "submission.txt").write_text("repaired " * 500)
    reply("Repaired: wrote output/submission.txt")
"""


class FakeSession:
  def __init__(self, instruction: str, workdir: str):
    self.instruction, self.workdir = instruction, workdir
    self.final_message, self.mcp_servers, self.logs = "", [], []

  def time_left(self):
    return 3600.0

  async def exec(self, command, timeout_sec=120):
    proc = await asyncio.create_subprocess_shell(
        command,
        cwd=self.workdir,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.STDOUT,
    )
    out, _ = await asyncio.wait_for(proc.communicate(), timeout_sec)
    return {"output": out.decode(), "exit_code": proc.returncode}

  async def log(self, text):
    self.logs.append(text)

  async def usage(self, *a, **k):
    pass


class FakeRelay:
  def __init__(self, session):
    pass

  async def __aenter__(self):
    return self

  async def __aexit__(self, *a):
    pass

  def env(self):
    return dict(os.environ)


async def run_case(mode: str) -> tuple[FakeSession, str, pathlib.Path]:
  tmp = pathlib.Path(tempfile.mkdtemp(prefix="ple-test-"))
  (tmp / "output").mkdir()
  (tmp / "output" / "submission.txt").write_text("STUB")  # pre-existing stub
  (tmp / "input.csv").write_text("a,b\n1,2\n")
  session = FakeSession(f"Write output/submission.txt. MODE={mode}", str(tmp))
  result = await asyncio.wait_for(harness.solve(session), timeout=60)
  return session, result, tmp


async def main() -> None:
  fake = pathlib.Path(tempfile.mkdtemp()) / "pi"
  fake.write_text(FAKE_PI)
  fake.chmod(fake.stat().st_mode | stat.S_IEXEC)
  harness.PI = str(fake)
  harness.CHECKPOINT_POLL_SEC = 0.2
  harness.configure = lambda *a: ("model", "fake")
  taskbridge.Relay = FakeRelay

  session, result, tmp = await run_case("healthy")
  check("healthy run: gate passes, no repair (negative control)",
        any("gates passed" in l for l in session.logs)
        and not any("repair" in l for l in session.logs), result[:60])

  session, result, tmp = await run_case("nodeleiver")
  check("existence gate forces repair continuation",
        any("gate failed" in l for l in session.logs)
        and (tmp / "output/submission.txt").stat().st_size > 1000,
        f"size={(tmp / 'output/submission.txt').stat().st_size}")

  session, result, tmp = await run_case("loop")
  check("loop breaker stops pi, repair still delivers",
        any("loop breaker" in l for l in session.logs)
        and (tmp / "output/submission.txt").stat().st_size > 1000,
        "; ".join(l for l in session.logs if "guard" in l)[:160])

  session, result, tmp = await run_case("degrade")
  check("checkpoint-best restores degraded deliverable",
        (tmp / "output/submission.txt").stat().st_size == 5000
        and any("restored checkpoint" in l for l in session.logs),
        f"size={(tmp / 'output/submission.txt').stat().st_size}")

  print(f"\n{sum(PASS)}/{len(PASS)} checks passed")
  sys.exit(0 if all(PASS) else 1)


if __name__ == "__main__":
  asyncio.run(main())
