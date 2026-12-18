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

"""Artifact-aware termination guards for the Pi harness.

The campaign's root failure mode was prompt-only: nothing checked that a
deliverable actually existed before the run ended, stubs were listed as
"Delivered", and a looping agent burned the whole budget. These guards
move that control into code:

- manifest snapshot/diff: hash the task workdir before the run so created
  and modified files are known exactly (unchanged stubs are never
  reported as delivered);
- submission-existence gate: a run may not finish while no non-trivial
  deliverable exists; the harness forces bounded repair continuations;
- checkpoint-best: periodic snapshots of the deliverable set, scored by
  a validity/size proxy, restored if the final state degraded;
- loop guard: repeated identical tool calls trip a breaker that stops
  the agent subprocess instead of letting it spin to the deadline.

Everything here is pure logic over manifest dicts so it can be unit
tested without a task container; `harness.py` wires it to the session.
"""

from __future__ import annotations

import collections
import hashlib
import json
import re
from typing import Any

# A deliverable set whose created/modified files total fewer bytes than
# this is treated as missing/trivial by the existence gate.
MIN_DELIVERABLE_BYTES = 200
# Paths that never count as deliverables (harness scratch, caches).
IGNORE_RE = re.compile(
    r"(^|/)(\.inspect_file\.py|\.harness-checkpoint|__pycache__|\.git)(/|$)"
)
# Files that look like the graded artifact; weighted in checkpoint score.
SUBMISSION_RE = re.compile(r"(^|/)(submission[^/]*|output/.+)$", re.IGNORECASE)
# Loop guard: this many identical tool calls inside the sliding window
# (or in total) trips the breaker.
LOOP_WINDOW = 24
LOOP_REPEATS_IN_WINDOW = 6
LOOP_REPEATS_TOTAL = 10

# Shell snippet run inside the task container: prints one JSON object
# mapping relative path -> [size, sha256-prefix] for every regular file
# under the workdir, skipping huge trees defensively.
MANIFEST_CMD = (
    "python3 - <<'PY'\n"
    "import hashlib, json, os\n"
    "out = {}\n"
    "for root, dirs, files in os.walk('.'):\n"
    "    dirs[:] = [d for d in dirs if d not in"
    " ('.git', '__pycache__', '.harness-checkpoint')]\n"
    "    for name in files:\n"
    "        p = os.path.join(root, name)[2:]\n"
    "        try:\n"
    "            data = open(os.path.join(root, name), 'rb').read()\n"
    "        except OSError:\n"
    "            continue\n"
    "        out[p] = [len(data), hashlib.sha256(data).hexdigest()[:16]]\n"
    "        if len(out) >= 5000:\n"
    "            break\n"
    "print(json.dumps(out))\n"
    "PY"
)


def parse_manifest(output: str) -> dict[str, tuple[int, str]]:
  """Parses MANIFEST_CMD output into {path: (size, hash)}; {} on failure."""
  try:
    raw = json.loads(output.strip().splitlines()[-1])
  except (ValueError, IndexError, AttributeError):
    return {}
  manifest: dict[str, tuple[int, str]] = {}
  if isinstance(raw, dict):
    for path, value in raw.items():
      if isinstance(value, list) and len(value) == 2:
        manifest[str(path)] = (int(value[0]), str(value[1]))
  return manifest


def diff_manifests(
    before: dict[str, tuple[int, str]],
    after: dict[str, tuple[int, str]],
) -> dict[str, list[str]]:
  """Returns created/modified/deleted/unchanged path lists, ignore-filtered."""
  keep = lambda p: not IGNORE_RE.search(p)  # noqa: E731
  created = sorted(p for p in after if p not in before and keep(p))
  modified = sorted(
      p for p in after if p in before and after[p] != before[p] and keep(p)
  )
  deleted = sorted(p for p in before if p not in after and keep(p))
  unchanged = sorted(
      p for p in after if p in before and after[p] == before[p] and keep(p)
  )
  return {
      "created": created,
      "modified": modified,
      "deleted": deleted,
      "unchanged": unchanged,
  }


def deliverables(
    before: dict[str, tuple[int, str]],
    after: dict[str, tuple[int, str]],
) -> list[tuple[str, int]]:
  """Created/modified files with sizes — what the agent actually produced."""
  diff = diff_manifests(before, after)
  return [(p, after[p][0]) for p in diff["created"] + diff["modified"]]


def gate_verdict(
    before: dict[str, tuple[int, str]],
    after: dict[str, tuple[int, str]],
) -> tuple[bool, str]:
  """Submission-existence gate: (passed, human-readable reason).

  Passes only when the agent created or modified at least one file and
  the produced set is non-trivial in total size. An untouched stub set
  fails, however plausible the final message sounds.
  """
  produced = deliverables(before, after)
  if not produced:
    return False, "no file was created or modified during the run"
  total = sum(size for _, size in produced)
  if total < MIN_DELIVERABLE_BYTES:
    return False, (
        f"produced files total only {total} bytes "
        f"(< {MIN_DELIVERABLE_BYTES}); deliverable looks like a stub"
    )
  return True, f"{len(produced)} file(s), {total} bytes produced"


def checkpoint_score(
    before: dict[str, tuple[int, str]],
    current: dict[str, tuple[int, str]],
) -> tuple[int, int, int]:
  """Proxy score for checkpoint-best: (gate_pass, submission_bytes, bytes).

  No verifier is available mid-run, so "best" is approximated: a state
  passing the existence gate beats one that does not; then more bytes
  in submission-looking paths; then more produced bytes overall.
  """
  produced = deliverables(before, current)
  passed, _ = gate_verdict(before, current)
  submission_bytes = sum(
      size for path, size in produced if SUBMISSION_RE.search(path)
  )
  return (1 if passed else 0, submission_bytes, sum(s for _, s in produced))


def fallback_message(
    before: dict[str, tuple[int, str]],
    after: dict[str, tuple[int, str]],
) -> str:
  """Honest final message assembled from the manifest diff.

  Only created/modified files are reported as delivered; untouched
  pre-existing files are named as unchanged, never as deliverables.
  """
  diff = diff_manifests(before, after)
  produced = deliverables(before, after)
  lines = []
  if produced:
    lines.append(
        "Delivered (created or modified by the agent; the closing summary"
        " call failed, so this message was assembled from the task"
        " directory):"
    )
    lines += [f"- {path} ({size} bytes)" for path, size in produced]
  else:
    lines.append(
        "No deliverable was produced: no file in the task directory was"
        " created or modified during the run."
    )
  if diff["unchanged"]:
    lines.append(
        "Pre-existing files left unchanged (not deliverables): "
        + ", ".join(diff["unchanged"][:20])
    )
  if diff["deleted"]:
    lines.append("Deleted during the run: " + ", ".join(diff["deleted"][:20]))
  return "\n".join(lines)


def repair_prompt(reason: str, attempt: int) -> str:
  """Continuation instruction when the existence gate fails."""
  return (
      f"STOP. The harness checked the task directory and the deliverable"
      f" gate FAILED (repair attempt {attempt}): {reason}. Do not write a"
      " summary yet. Re-read the task instruction, identify the exact"
      " deliverable path(s) and format it requires, and create or repair"
      " the deliverable file(s) now with your tools. Write a complete,"
      " valid file first (skeleton in the required format), then improve"
      " it. Verify the file exists and is non-trivial (list it and check"
      " its size/contents) before replying. If you are repeating a tool"
      " call that already failed, change approach instead of retrying it"
      " identically."
  )


class LoopGuard:
  """Detects repeated identical tool calls (no-progress cycles)."""

  def __init__(self) -> None:
    self.window: collections.deque[str] = collections.deque(maxlen=LOOP_WINDOW)
    self.total: collections.Counter[str] = collections.Counter()
    self.tripped: str | None = None

  @staticmethod
  def signature(tool_name: str, args: Any) -> str:
    payload = json.dumps(args, sort_keys=True, default=str)
    return tool_name + ":" + hashlib.sha256(payload.encode()).hexdigest()[:16]

  def observe(self, tool_name: str, args: Any) -> bool:
    """Records one tool call; returns True when the breaker trips."""
    if self.tripped:
      return True
    sig = self.signature(tool_name, args)
    self.window.append(sig)
    self.total[sig] += 1
    if (
        self.window.count(sig) >= LOOP_REPEATS_IN_WINDOW
        or self.total[sig] >= LOOP_REPEATS_TOTAL
    ):
      self.tripped = (
          f"tool call {tool_name} repeated identically "
          f"{self.total[sig]} times"
      )
      return True
    return False
