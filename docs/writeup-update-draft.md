# Writeup update draft — "Reading Is Not Solving" (editable until 6 Jan 2027)

Add as a new section before the conclusion; keep total ≤2,000 words, so
trim the campaign narrative by the same amount.

## After the campaign: moving the constraint into code

The campaign showed the binding constraint was not input reading
(`inspect_file` fixed that) and not prompting (steering made behaviour
worse), but termination: dev models stopped before a valid deliverable
existed, and nothing in the harness objected. The current harness
therefore treats finishing as a checked state, not a model decision:

1. **Manifest diff.** The workdir is hashed before the run; only
   created/modified files count as deliverables. Untouched stubs are
   never reported as delivered.
2. **Existence gate.** A run cannot end while no non-trivial
   deliverable exists; the harness forces bounded repair continuations
   (max 3) naming the exact failure.
3. **Mandatory-artifact checklist.** Deliverable paths named in the
   instruction are extracted and validated in the task container:
   required files present and non-empty, `submission.zip` opens with
   real members, no placeholder text (TODO/TBD/lorem) in produced
   text files or zip members. Failures trigger a targeted repair
   continuation listing each item.
4. **Anti-early-stop pass.** If the agent finishes with >30 minutes
   unused, it gets one verifier-aware iteration: re-check every
   requirement, number, unit, and filename against the inputs and fix
   the weakest items, or present per-requirement evidence.
5. **Checkpoint-best + loop breaker.** The best deliverable state is
   snapshotted during the run and restored if the final state
   degrades; repeated identical tool calls stop the subprocess instead
   of burning the budget.

Local evidence: 16/16 guard checks pass (`test_guards.py`), including
negative controls (healthy run needs no repair), a placeholder inside
`submission.zip` caught by validation, and a degraded deliverable
rolled back to the checkpoint. Honest limit: these guards verify
presence, format, and non-triviality — not engineering correctness.
Whether they move the dev score above 0.000 is exactly what the next
dev-set run must measure; no score is claimed here.

## Figures to refresh

1. Architecture diagram: add gate/checklist/improvement loop boxes.
2. Score-vs-cost: unchanged until a new dev run exists; label the
   guard-hardened configuration as "not yet run on dev set".
3. Failure breakdown: add "termination" as its own category with the
   campaign counts, since it was the binding constraint.
