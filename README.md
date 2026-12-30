# ple-harness — Agent Harness for Physical Engineering's Last Exam

Team **Wkamz** (solo). Kaggle competition: *Google — Agent Harness on Physical-Engineering's Last Exam* (PLE).

This repository is the project link for the Stage 1 writeup
**[“Reading Is Not Solving: A Failure Analysis of an Agent Harness”](https://www.kaggle.com/competitions/physical-engineerings-last-exam/writeups/reading-is-not-solving-a-failure-analysis-of-an-a)**
(submitted 4 Dec 2026; editable until 6 Jan 2027).

The harness is built on the official Pi-based template. The campaign behind the
writeup was a controlled failure analysis: multiple model routes were wired into
the same harness and run against the same dev task (*wind-diaphragm-shear*), and
every route scored **0.000 / 0-of-36 verifier families** — for different,
diagnosable reasons. This repo holds the real state of that work, not just the
starting scaffold.

## Stage 2 entry (root)

The repository root is the Stage 2 configuration: `submission.yaml` routes to
`google-cloud/claude-opus-5-5` (configured, not yet GCP-smoke-tested), with the
hardened harness (`harness.py`, `task-tools.ts`, `guards.py`) described below.
Dev entries under `entries/` are the historical campaign routes the writeup
analyses; they are intentionally left as-run.

## Deliverable-forcing guards (18 Dec 2026)

The writeup's central finding was runs ending with no deliverable attempted.
The fix is implemented in `guards.py` and wired into the root harness:

- **Deliverable gate** — output manifests are compared by hash; artifact
  existence and size are checked; up to two repair continuations are forced
  when required outputs remain missing or unchanged.
- **Checkpoint-best** — the best output state is preserved and restored if a
  later step degrades it.
- **Loop guard** — identical repeated tool calls are interrupted.
- **Honest fallback** — the final message names unchanged stubs instead of
  calling them delivered.

Component tests (16 checks, including negative controls: healthy runs pass
with no repair; varied calls never trip the loop guard):

```bash
python3 -m venv .venv && .venv/bin/pip install websockets==15.0.1
.venv/bin/python test_guards.py   # 16/16 checks passed
```

Component checks pass (16/16). Six paired rehearsals provide preliminary
behavioural evidence; efficacy on scored evaluations remains unmeasured.

### Guards on/off rehearsal (30 Dec 2026)

Six paired rehearsal tasks, one model, matched prompt/limits, hidden-verifier
scoring. Pre-fix means: guards ON **0.667** vs OFF **0.639**. M1 left its stub
only with guards off; zero repairs fired with guards on, so attribution is
uncertain. The clearest signal was a guard failure: all three repairs falsely
flagged X1's correct 136-byte CSV under the <200-byte stub rule, consuming
607k input tokens and destroying a correct deliverable (OFF scored 1.0). The
fix — exempting changed required deliverables from size checks — is in
`guards.py`; on retest X1 scored 1.0 with zero repairs and 14.8k input tokens.
The retest is reported separately and is not substituted into the pre-fix
means above. E5 failed both arms. Stage 2 tests scored efficacy at scale.

## Entries

Each entry is a self-contained harness variant differing only in its model route.
Dev entries run locally only; the competition's scored configuration accepts
`google-cloud/<id>` models.

| Entry | Model route | Status |
|---|---|---|
| `entries/entry-cerebras` | `gpt-oss-120b` via Cerebras Cloud | Kit check passed all stages. Main dev engine for the campaign; all dev runs 0.000 (agent produced a placeholder deliverable without reading the inputs). |
| `entries/entry-gemini` | `gemini-3-flash-preview` via Google AI Studio (local adapter) | Kit check passed. Decisive run with `inspect_file` ported in: the agent read the real inputs and still wrote nothing (ERR_NO_SUBMISSION, 0.000) — the run that closed the tooling question. |
| `entries/entry-nvidia` | `nvidia/nemotron-3-ultra-550b-a55b` via NVIDIA NIM (OpenAI-compatible) | Added 5 Dec 2026. Kit check passed **all** stages, including the model stage through the kit egress proxy (answered in ~1.2 s). Dev-only. |

## Tooling added during the campaign

- **`inspect_file`** — a stdlib-only file-inspection tool (the task container has
  no pandas/pdfplumber/openpyxl), letting the agent read real CSV/PDF inputs.
  Present in the Cerebras and Gemini entries.
- **pi-ai TPM patch** (`patch-pi-ai-tpm.sh`) — fixes a token-per-minute failure
  in the pinned pi-ai 1.0, plus a harness fallback for the final message and
  `THINKING` raised from max to high. Present in the Cerebras and NVIDIA entries.
- **Multi-route model entries** — Cerebras (native route), Gemini (adapter),
  NVIDIA NIM (OpenAI-compatible route), so model behaviour could be compared
  with the harness held constant.

## What the runs showed

- Prompt steering toward “read the inputs first” made behaviour *worse*
  (refusals / earlier stopping), not better.
- Computational scaffolding (mandatory-artifact plan + `inspect_file`) fixed
  input reading but not completion: the binding constraint was the dev models'
  own early stopping — the task brief itself orders a complete
  `submission.zip` within ~10 steps, and the models never iterated past it.
- Full analysis, evidence, and the score table are in the writeup linked above.

## Layout

```
submission.yaml   Stage 2 entry (google-cloud route)
harness.py        root harness with deliverable gate
guards.py         manifest/gate/checkpoint/loop-guard logic
test_guards.py    16 component checks incl. negative controls
entries/
  entry-cerebras/   harness + submission.yaml for the Cerebras route
  entry-gemini/     harness + submission.yaml for the Gemini route
  entry-nvidia/     harness + submission.yaml for the NVIDIA NIM route
```

Each entry carries its own `harness.py`, `task-tools.ts`, `taskbridge.py`,
`serve.py`, and `submission.yaml`, per the kit's entry format. API keys and
tokens are supplied through env files that are **not** in this repository.

## License

Apache 2.0 (see `LICENSE`), inherited from the official template.
