# Ralph Conventions

Authoritative for phase sizing, verification tiers, plan format, commit format, and
budgets. The prompts cite this file rather than restating it — one copy, so the three
prompts cannot drift.

---

## Phase sizing

| | |
|---|---|
| Phases per spec | 4-8 |
| Tasks per spec | 15-35 |
| Work per phase | one commit |
| Last phase | always `Exit Gate` |

A spec needing more than eight phases is two specs. Say so rather than planning around it —
an oversized plan produces a task list the build loop cannot hold in one context.

## Verification tiers

Two tiers, because running everything every iteration destroys the inner loop and running
nothing until the end destroys the feedback.

| Tier | When | What |
|---|---|---|
| **Inner** | Every phase | The phase's own acceptance command from the plan, **and** `pnpm verify` |
| **Exit gate** | Last phase only | All acceptance commands re-run · `pnpm verify:cold` · `code-review` on the full diff · `adversarial-security` if required · ledger update |

`pnpm verify` (spec 006) is a step table, not a shell chain: typecheck, lint, format, the
workspace allowlist, the dependency deny list, the standards-rule harness, unit tests, the
golden orphan check, and the `tools`/`ralph` `node:test` suites. See
[`docs/verification.md`](../docs/verification.md) for the full step table, the
warm/cold/frozen tiers, the two-runner rule, and the golden gate's three layers — this file
does not restate it.

**Budget: 90 seconds for the inner tier, cold** (`standards/shared/testing.md#R7`). The
loop's iteration speed is bounded by this number and it compounds across every spec for the
life of the project. Warm runs print the total and warn, never fail, on time; `pnpm
verify:cold` is what the roadmap gate measures. Anything slower than the budget belongs at
the exit gate.

**Every acceptance line must be a runnable command.** Not "the migration applies cleanly"
but `node --test packages/x/y.test.mjs`. This is the same discipline `spec-design` applies
to specs, one level down, and it is what lets the loop tell whether it succeeded.

## Plan format

The phase checklist at the top of `.ralph/IMPLEMENTATION_PLAN.md` is load-bearing in three
ways: the driver reads it to pick the next task, the approval gate hashes it, and
`gate.mjs status` counts it.

```markdown
## Phases

- [ ] Phase 1: <imperative and specific>
- [ ] Phase 2: <...>
- [ ] Exit Gate
```

Progress edits — ticking a box, moving `<- NEXT`, appending a commit annotation, changing
the `## Status:` line — preserve approval. Adding, removing, renaming, or reordering a
phase invalidates it and halts the loop. That asymmetry is the gate: the loop may execute
the approved plan and may not quietly rewrite it.

The preferred annotation form is `(commit <sha>)`. Any parenthetical containing the word
"commit" is treated as an annotation and ignored by the hash — a parenthetical that does
*not* mention a commit is read as a rename and will invalidate approval.

## Test cases in the plan

Each phase carries the spec's test cases for that phase, verbatim, above its acceptance line.
They are written before the implementation, so the build agent's first act in a phase is to make
them fail.

Copying rather than summarising is deliberate: a paraphrased case is a different test, and the
whole point of naming them in the spec is that the implementer is not the one choosing which
tests their own code has to pass (`standards/shared/test-strategy.md#R19`).

A spec with phases and no test cases is defective. Report it rather than inventing them.

## Commit format

One task, one commit. Subject in the imperative, wrapped at 72 characters.

```
spec NNN: <what changed>

<why, and what it rules out. The diff shows what; the message is for
the decision that is not visible in it.>
```

- Reference the spec number in the subject.
- Never `--no-verify`.
- Never `git push`; there is no remote by decision.
- A commit touching `__golden__/` needs a `Golden-Update-Approved-By: <name>` trailer, and
  a human to have made the decision (`standards/shared/testing.md#R6`).

## Subagents

| Agent | When | Cost |
|---|---|---|
| `architecture` | Placement or a boundary is genuinely unclear | Cheap |
| `code-review` | Exit gate only, once, on the full diff | 2-4 min + full corpus read |
| `adversarial-security` | Exit gate, when `gate.mjs security-pass` says required | Expensive, non-negotiable |
| `spec-design` | Never from the loop — `/spec`, interactively | |

Spawning `code-review` per phase is the most common way to waste an afternoon: each spawn
re-reads the standards corpus, and the findings are mostly the same ones the previous phase
already produced.

## Model selection

`plan` and `review` use the heavier model, as does the `Exit Gate` phase. Routine build
phases use the lighter one. Override with `-Model` / `$env:RALPH_MODEL`.

Which IDs to pin, and whether the cheap-build split survives Epoch 1 — where a build phase
is emitter and IR work rather than CRUD — is spec 003 open question 1. Decide it from
`.ralph/USAGE_LOG.md` at the epoch boundary, not from intuition.

## Anti-patterns

- **Two tasks in one iteration.** The plan tracks one; the commit history stops matching
  the plan, and a failure cannot be attributed.
- **Rewriting the plan to match what you built.** The plan is the contract. If it is wrong,
  stop and say so.
- **Accepting golden files.** See `standards/shared/testing.md#R6`. This is the one that
  silently turns the verification spine into decoration.
- **Retrying the same failing approach.** The loop has no memory between iterations, so it
  will keep trying it. Three attempts means stop and report.
- **Prose acceptance criteria.** The loop cannot evaluate them, so it guesses.
- **Skipping the standards read** because the task "looks simple". The routing table exists
  because simple-looking tasks are where cache keys lose their ACL component.

## Token accounting

Every iteration appends a row to `.ralph/USAGE_LOG.md` — timestamp, iteration, mode, model,
input and output tokens, cost, elapsed. Gitignored: it is local working state whose churn
would dominate the log.

It is an audit trail, never load-bearing. A parse failure still appends a row with zeroed
token columns rather than halting the build.
