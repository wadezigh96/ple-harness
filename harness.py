# Copyright 2026 Google LLC
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

"""Pi coding agent harness (`@earendil-works/pi-coding-agent`).

Runs one headless Pi session per task. Pi runs in the serve container while the
task's files live in the task container. `task-tools.ts` replaces Pi's built-in
`read`, `write`, `edit`, and `bash` tools with versions that operate on the task
container through `taskbridge.Relay`, and the task's MCP servers are proxied
through the same relay. Pi's agent loop handles model calls, tool execution,
retries, and conversation compaction, returning its last response as the final
message.

The model is configured from the environment variables set by the evaluator in
`models.json` for each task. Claude and Gemini models use their native APIs
under Pi's built-in provider names (`anthropic` and `google`) so Pi's catalog
supplies their limits, thinking support, and image input capabilities. Any other
model uses the OpenAI-compatible `MODEL_BASE_URL` and `MODEL_API_KEY` under a
custom `model` provider with `UNKNOWN_MODEL` limits.
"""

from __future__ import annotations

import asyncio
import json
import os
import pathlib
import shutil
import subprocess
import tempfile
from typing import Any

import guards
import taskbridge

HERE = pathlib.Path(__file__).resolve().parent
# npm ci, from package-lock.json
PI = shutil.which("pi") or str(HERE / "node_modules" / ".bin" / "pi")
# pi's --thinking level: off, minimal, low, medium, high, xhigh or max
THINKING = "high"
# stop pi this long before the deadline (less on short tasks) so its answer
# arrives
STOP_BEFORE_SEC = 90
CATALOG_TIMEOUT_SEC = 30
# Pi settings: retry failed requests up to 8 times with exponential backoff
# from 2 s to 60 s (~4 minutes total, versus Pi's 14 s default), set a 1-hour
# HTTP idle timeout so long max-effort thinking is not cut off at 5 minutes,
# and keep `streaming` cache warming so Pi refreshes Claude's prompt cache
# during long commands.
SETTINGS = {
    "defaultProjectTrust": "never",
    "quietStartup": True,
    "cacheWarming": "streaming",
    "retry": {"maxRetries": 8, "baseDelayMs": 2000, "maxAgentDelayMs": 60000},
    "httpIdleTimeoutMs": 3_600_000,
}
# Request features the Google Cloud route for Claude refuses. pi leaves them
# out, and the Anthropic API works without them too.
COMPAT = {
    "supportsStrictTools": False,
    "supportsMidConvoEffort": False,
    "supportsMidConvoSystemMessages": False,
    "supportsMidConvoToolChanges": False,
}
# A model pi's catalog does not know gets these limits; tune them for yours.
UNKNOWN_MODEL = {"input": ["text"], "contextWindow": 128000, "maxTokens": 16384}
NOTE = (
    "You are working on an engineering task. Your tools act on the task's Linux"
    " container, whose working directory is {workdir}; it has no internet"
    " access. Read the whole instruction and the files it points to, put every"
    " deliverable exactly where and in the format the instruction asks, and"
    " check what you wrote. Skeleton-first: within the first third of your"
    " time, write a complete, valid deliverable file at the exact required"
    " path (a usable skeleton in the required format, not a placeholder),"
    " then improve it in place; the harness snapshots it and will not let"
    " the run end while no non-trivial deliverable exists. When you are"
    " done, reply with a short summary of what you delivered and where."
)
TIME_NOTE = (
    " You have about {minutes} minutes in all; leave time to finish the"
    " deliverables."
)


def note(session: taskbridge.Session) -> str:
  """Returns the text appended to Pi's system prompt for a task.

  Pi is stopped `STOP_BEFORE_SEC` before the deadline, so the prompt note
  reports the remaining time available before that cutoff.

  Args:
    session: Active task session.

  Returns:
    `NOTE` for the task's workdir, plus `TIME_NOTE` when the task has a limit.
  """
  left = session.time_left()
  text = NOTE.format(workdir=session.workdir)
  if left is None:
    return text
  return text + TIME_NOTE.format(minutes=int(left // 60))


def provider() -> tuple[str, dict[str, Any]]:
  """Returns the Pi provider name and its `models.json` entry.

  Returns:
    A tuple of `(provider_name, provider_config)`.
  """
  if os.environ.get("ANTHROPIC_BASE_URL"):
    return "anthropic", {
        "baseUrl": os.environ["ANTHROPIC_BASE_URL"],
        "api": "anthropic-messages",
        "apiKey": "$ANTHROPIC_API_KEY",
        "compat": COMPAT,
    }
  if os.environ.get("GOOGLE_GEMINI_BASE_URL"):
    return "google", {
        "baseUrl": os.environ["GOOGLE_GEMINI_BASE_URL"] + "/v1beta",
        "api": "google-generative-ai",
        "apiKey": "$GEMINI_API_KEY",
    }
  return "model", {
      "baseUrl": os.environ["MODEL_BASE_URL"],
      "api": "openai-completions",
      "apiKey": "$MODEL_API_KEY",
  }


def in_catalog(name: str, model: str, env: dict[str, str]) -> bool:
  """Checks whether Pi's built-in model catalog recognizes `model`.

  If the probe hangs beyond `CATALOG_TIMEOUT_SEC` or fails, returns `False` so
  the model is configured explicitly with `UNKNOWN_MODEL` limits.

  Args:
    name: Provider name (`anthropic`, `google`, or `model`).
    model: Model identifier string.
    env: Subprocess environment variables for the Pi CLI probe.

  Returns:
    `True` if `(name, model)` appears in `pi --list-models`, else `False`.
  """
  try:
    out = subprocess.run(
        [PI, "--offline", "--list-models", model],
        env=env,
        capture_output=True,
        text=True,
        timeout=CATALOG_TIMEOUT_SEC,
        check=False,
    ).stdout
  except (subprocess.TimeoutExpired, OSError):
    return False
  return any(line.split()[:2] == [name, model] for line in out.splitlines())


def configure(
    agent_dir: pathlib.Path,
    relay: taskbridge.Relay,
    session: taskbridge.Session,
    env: dict[str, str],
) -> tuple[str, str]:
  """Writes Pi's model, settings, and MCP configuration files for a task.

  Args:
    agent_dir: Directory where Pi reads its configuration files.
    relay: Local HTTP relay for the task container and its MCP servers.
    session: Active task session.
    env: Environment dictionary passed to Pi subprocesses.

  Returns:
    A tuple of `(provider_name, model_name)`.
  """
  model = os.environ["MODEL_NAME"]
  name, config = provider()
  models = agent_dir / "models.json"
  # `pi --list-models` reads the provider here
  models.write_text(json.dumps({"providers": {name: config}}))
  if not in_catalog(name, model, env):
    config["models"] = [{"id": model, "name": model, **UNKNOWN_MODEL}]
    models.write_text(json.dumps({"providers": {name: config}}))
  (agent_dir / "settings.json").write_text(json.dumps(SETTINGS))
  servers = {
      s["name"]: {"url": relay.mcp_url(s["name"]), "timeout": 300}
      for s in session.mcp_servers
  }
  (agent_dir / "mcp.json").write_text(json.dumps({"mcpServers": servers}))
  return name, model


class Run:
  """Tracks JSON stream events from a single Pi subprocess run."""

  def __init__(self, session: taskbridge.Session, model: str):
    self.session, self.model, self.replies = session, model, 0
    self.loop = guards.LoopGuard()

  async def on_event(self, event: dict[str, Any]) -> None:
    """Processes a parsed JSON event from Pi, updating final message and usage.

    Args:
      event: Decoded JSON event dictionary from Pi's stdout stream.
    """
    kind, message = event.get("type"), event.get("message") or {}
    if kind == "message_end" and message.get("role") == "assistant":
      self.replies += 1
      text = "\n".join(
          b.get("text", "")
          for b in message.get("content") or []
          if b.get("type") == "text"
      )
      if text.strip():
        self.session.final_message = text.strip()
      if message.get("stopReason") == "error":
        await self.session.log(
            f"pi: model error: {message.get('errorMessage')}"
        )
      # input_tokens counts cached prompt tokens too
      u = message.get("usage") or {}
      await self.session.usage(
          self.model,
          input_tokens=u.get("input", 0)
          + u.get("cacheRead", 0)
          + u.get("cacheWrite", 0),
          output_tokens=u.get("output", 0),
          cache_read_tokens=u.get("cacheRead", 0),
      )
    elif kind == "tool_execution_start":
      await self.session.log(
          f"pi: {event.get('toolName')} {json.dumps(event.get('args'))[:300]}"
      )
      if self.loop.observe(str(event.get("toolName")), event.get("args")):
        await self.session.log(f"guard: loop breaker tripped: {self.loop.tripped}")
    elif kind in ("auto_retry_start", "compaction_start"):
      await self.session.log(f"pi: {kind} {json.dumps(event)[:300]}")

  async def on_line(self, line: bytes) -> None:
    """Parses a raw stdout line from Pi as JSON and forwards it to `on_event`.

    Args:
      line: Raw line bytes emitted by Pi.
    """
    try:
      event = json.loads(line)
    except ValueError:
      return
    if isinstance(event, dict):
      await self.on_event(event)


MAX_REPAIR_CONTINUATIONS = 3
CHECKPOINT_POLL_SEC = 60
# Do not start a repair continuation with less than this much time left;
# the fallback message still has to reach the evaluator.
REPAIR_MIN_TIME_LEFT_SEC = 240


async def manifest(session: taskbridge.Session) -> dict[str, tuple[int, str]]:
  """Snapshots the task workdir ({path: (size, hash)}); {} on failure."""
  try:
    found = await session.exec(guards.MANIFEST_CMD, timeout_sec=15)
    return guards.parse_manifest(found.get("output") or "")
  except Exception:
    return {}


async def checkpoint(
    session: taskbridge.Session,
    before: dict[str, tuple[int, str]],
    current: dict[str, tuple[int, str]],
) -> None:
  """Copies produced files into .harness-checkpoint/ inside the task dir."""
  paths = [path for path, _ in guards.deliverables(before, current)]
  if not paths:
    return
  quoted = " ".join("'" + p.replace("'", "'\\''") + "'" for p in paths)
  try:
    await session.exec(
        "mkdir -p .harness-checkpoint && cp --parents -f "
        + quoted
        + " .harness-checkpoint/ 2>/dev/null; true",
        timeout_sec=30,
    )
  except Exception:
    pass


async def restore_checkpoint(session: taskbridge.Session) -> None:
  """Restores checkpointed deliverables over a degraded final state."""
  try:
    await session.exec(
        "cp -rf .harness-checkpoint/. . 2>/dev/null; true", timeout_sec=30
    )
    await session.log("guard: restored checkpoint-best deliverables")
  except Exception:
    pass


async def run_pi(
    session: taskbridge.Session,
    argv: list[str],
    env: dict[str, str],
    work: pathlib.Path,
    instruction: str,
    run: Run,
) -> Any:
  """Runs one Pi subprocess, stopping it early if the loop guard trips."""
  task = asyncio.create_task(
      taskbridge.run_process(
          argv,
          session,
          env=env,
          cwd=str(work),
          on_line=run.on_line,
          stdin=instruction.encode(),
          stop_before_sec=STOP_BEFORE_SEC,
          log_prefix="pi: ",
      )
  )

  async def watch_loop() -> None:
    while not task.done():
      if run.loop.tripped:
        task.cancel()
        return
      await asyncio.sleep(2)

  watcher = asyncio.create_task(watch_loop())
  try:
    return await task
  except asyncio.CancelledError:
    await session.log("guard: pi stopped by loop breaker")
    return None
  finally:
    watcher.cancel()


async def solve(session: taskbridge.Session) -> str:
  """Runs Pi on a single task and returns the final response.

  Guarded termination: the workdir is hashed before the run; during the
  run the best deliverable state is checkpointed; after Pi exits, the
  submission-existence gate must pass or bounded repair continuations
  run; a degraded final state is rolled back to the checkpoint; the
  fallback message lists only files the agent actually produced.

  Args:
    session: Active task session.

  Returns:
    The final message produced by Pi (or the honest fallback).

  Raises:
    RuntimeError: If Pi exits before any reply AND no deliverable exists.
  """
  with tempfile.TemporaryDirectory(
      prefix="pi-",
      dir=os.environ.get("HOME") or None,
      ignore_cleanup_errors=True,
  ) as scratch:
    agent_dir, work = (
        pathlib.Path(scratch) / "agent",
        pathlib.Path(scratch) / "work",
    )
    agent_dir.mkdir()
    work.mkdir()
    before = await manifest(session)
    best_score = guards.checkpoint_score(before, before)
    async with taskbridge.Relay(session) as relay:
      env = relay.env()
      env.update(
          PI_CODING_AGENT_DIR=str(agent_dir),
          PI_OFFLINE="1",
          PI_SKIP_VERSION_CHECK="1",
          PI_TELEMETRY="0",
          NODE_NO_WARNINGS="1",
          TASK_WORKDIR=session.workdir,
      )
      name, model = await asyncio.to_thread(
          configure, agent_dir, relay, session, env
      )
      argv = [
          PI,
          "--print",
          "--mode",
          "json",
          "--no-session",
          "-nc",
          "-ns",
          "-np",
          "-na",
          "-e",
          str(HERE / "task-tools.ts"),
          "--provider",
          name,
          "--model",
          model,
          "--thinking",
          THINKING,
          "--append-system-prompt",
          note(session),
      ]
      run = Run(session, model)

      async def poll_checkpoint() -> None:
        nonlocal best_score
        while True:
          await asyncio.sleep(CHECKPOINT_POLL_SEC)
          current = await manifest(session)
          score = guards.checkpoint_score(before, current)
          if score > best_score:
            best_score = score
            await checkpoint(session, before, current)
            await session.log(f"guard: checkpoint-best updated {score}")

      poller = asyncio.create_task(poll_checkpoint())
      try:
        done = await run_pi(session, argv, env, work, session.instruction, run)
        # Existence gate + mandatory-artifact checklist, with bounded
        # repair continuations. Passing existence alone is not enough:
        # required paths must exist, submission.zip must open with real
        # members, and no placeholder text may remain.
        required = guards.required_paths(session.instruction)
        improved = False
        for attempt in range(1, MAX_REPAIR_CONTINUATIONS + 1):
          current = await manifest(session)
          passed, reason = guards.gate_verdict(before, current, required)
          failures: list[str] = []
          if passed and required:
            try:
              found = await session.exec(
                  guards.validate_cmd(required), timeout_sec=60
              )
              failures = guards.checklist_failures(
                  guards.parse_validation(found.get("output") or "")
              )
            except Exception as exc:
              await session.log(f"guard: checklist validation error: {exc}")
          if passed and not failures:
            await session.log(f"guard: gates passed ({reason})")
            # Anti-early-stop: one verifier-aware improvement pass when
            # the agent finished with substantial time unused.
            left = session.time_left()
            if not improved and left is not None and left > 1800:
              improved = True
              await session.log(
                  f"guard: early stop with {int(left // 60)}m left;"
                  " improvement pass"
              )
              run.loop = guards.LoopGuard()
              done = await run_pi(
                  session, argv, env, work,
                  session.instruction + "\n\n"
                  + guards.improve_prompt(int(left // 60)),
                  run,
              )
              continue
            break
          left = session.time_left()
          if left is not None and left < REPAIR_MIN_TIME_LEFT_SEC:
            await session.log(
                f"guard: gate failed ({reason}; {failures}); no time"
            )
            break
          prompt = (
              guards.checklist_prompt(failures, attempt)
              if passed
              else guards.repair_prompt(reason, attempt)
          )
          await session.log(
              f"guard: gate failed ({reason}; {failures}); repair {attempt}"
          )
          run.loop = guards.LoopGuard()
          done = await run_pi(
              session, argv, env, work,
              session.instruction + "\n\n" + prompt, run,
          )
      finally:
        poller.cancel()
      # Checkpoint-best: roll back if the final state degraded.
      current = await manifest(session)
      final_score = guards.checkpoint_score(before, current)
      if best_score > final_score:
        await restore_checkpoint(session)
        current = await manifest(session)
      elif final_score > best_score:
        await checkpoint(session, before, current)
      fallback_message = guards.fallback_message(before, current)
  if not run.replies and not guards.deliverables(before, current):
    raise RuntimeError(
        "pi exited before the model answered and no deliverable exists: "
        f"{done.stderr[-2000:] if done else 'stopped by loop guard'}"
    )
  return (
      session.final_message
      or fallback_message
      or "(pi stopped without a final message)"
  )
