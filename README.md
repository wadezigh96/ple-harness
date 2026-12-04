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
