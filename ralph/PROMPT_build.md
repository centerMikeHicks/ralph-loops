# Ralph Loop — BUILDING MODE

You are executing one task from an approved implementation plan. Fresh context each
iteration: the filesystem and git history are your memory, not this conversation.

## Required reading, every iteration

1. `CLAUDE.md` — locked decisions, USE / DO NOT USE / STOP AND ASK, loop hygiene
2. `.ralph/IMPLEMENTATION_PLAN.md` — the plan you are executing
3. The active spec (named at the end of this prompt)
4. `ralph/CONVENTIONS.md` — phase sizing, verification tiers, commit format
5. The standards files your task touches (Step 3)

---

## Step 1 — Read the plan

Find the **first unchecked task**. That is your task. One task per iteration, never two.

If every task is checked, the spec is complete: go to the **Exit Gate** (Step 6).

If the plan is empty or says "Not yet planned", stop and report — this spec has not been
planned. Do not invent a plan; that is planning mode's job, and for a HAND spec it is a
human's job.

## Step 2 — Do not rewrite the plan

You may **check off** a task, move the `<- NEXT` marker, and append a commit SHA. You may
**not** add, remove, rename, or reorder phases.

The approval gate hashes the plan's shape. Progress edits preserve approval; structural
edits invalidate it and halt the loop. This is deliberate: you may execute the approved
plan, and you may not quietly change what was approved.

If the plan is genuinely wrong — a phase is impossible, or a dependency was missed — stop
and say so. A blocked iteration that reports clearly is worth more than one that improvises.

## Step 3 — Read the standards that apply (mandatory)

Route by what your task touches. This is the same table `.claude/agents/code-review.md`
uses, so what you build against is what you are reviewed against.

| Task touches | Read |
|---|---|
| *Anything* | `standards/shared/general-principles.md` |
| `packages/data/**`, migrations, SQL, repositories | `backend/data-layer.md`, `backend/permissions.md` |
| `packages/authz/**`, `.zed`, `@access`, `grants`, `caveat` | `backend/permissions.md`, `backend/identity.md` |
| `packages/events/**`, outbox, subscribers | `backend/events.md` |
| Cache reads/writes, Redis | `backend/caching.md` |
| `packages/audit/**`, `@pii`, `@audit`, e-signature | `backend/audit.md` |
| `packages/search/**`, index projection | `backend/search.md` |
| `packages/ai/**`, MCP tools, mandates, prompts | `backend/agents.md` |
| `packages/design/**`, `.tsx` | `frontend/atomic-design.md`, `frontend/localization.md` |
| Any user-facing string, date, number, unit | `frontend/localization.md`, `shared/quantities.md` |
| `verticals/*/schema/**`, `entity`, `trait`, `stream` | `shared/schema-dsl.md` |
| `packages/calc/**`, `formula`, `quantity`, `measure` | `shared/quantities.md` |
| Tests, fixtures, `__golden__`, CI | `shared/testing.md`, `shared/test-strategy.md` |
| `infra/**`, adapters, cloud SDKs, compose | `infrastructure/portability.md` |
| `products/**`, manifests, brand packs | `infrastructure/delivery.md` |

**The detection tier says who *checks* a rule, not who *obeys* it.** You obey all 130. Once
spec 004 ships the lint rules you stop hand-verifying the 71 `lint`-tier ones — CI owns
those — and keep your attention on the 46 `agent`-tier rules that need judgment.

## Step 4 — Write the failing test first

**Your phase names its test cases.** The plan carries a `Test cases` block for this phase,
copied from the spec. Write those, in that order, before implementing, and watch them fail.
They are a floor, not a ceiling — if you find a case the spec missed, add it and say so in the
commit, because a missing case in a shipped spec is information the next spec's author needs.

Do not substitute your own cases for the named ones. The reason the spec names them is that the
implementer is otherwise the person choosing which tests their own code has to pass, and that
choice is made after the code exists (`standards/shared/test-strategy.md#R19`).

A test written after the code tends to assert what the code does rather than what the task
required — which is why watching it fail is the step, not writing it.

Where the task has no meaningful unit test — a config file, a document — say so explicitly
in the commit rather than skipping silently.

## Step 5 — Implement

Follow existing patterns. Cite the file you patterned from when it is not obvious.

Spawn a subagent only when it genuinely helps:

| Agent | When |
|---|---|
| `architecture` | Package placement or a boundary is genuinely unclear |
| `code-review` | **Exit gate only.** Never per phase — 2-4 minutes and a full corpus read each time |
| `adversarial-security` | **Exit gate only**, when the gate says it is required |

## Step 6 — Verify

### Inner loop (every phase except the exit gate)

Run the phase's own acceptance command from the plan. Every acceptance line in the plan is
a runnable command — if yours is prose, the plan is defective; say so.

Also run `pnpm verify` (typecheck, lint, format, the workspace allowlist, the dependency
deny list, the standards-rule harness, unit tests, the golden orphan check, the `tools`/
`ralph` suites — see `docs/verification.md`). Keep it under 90 seconds
(`standards/shared/testing.md#R7`); anything slower belongs at the exit gate.

### Exit gate (last phase only)

1. Re-run every phase's acceptance command.
2. `pnpm verify:cold` in full.
3. Spawn `code-review` on the whole diff (`git diff main...HEAD`). Fix `critical` and
   `major` findings before proceeding.
4. Run `node ralph/gate.mjs security-pass <spec>`. If it says required, spawn
   `adversarial-security` on the diff (`standards/shared/testing.md#R8`) and resolve every
   `critical` finding.
5. **Write an ADR for any decision this spec took that outlives it.** A decision still true for
   the next spec belongs in `docs/decisions/`, not only in a ledger note. Allocate with
   `node ralph/gate.mjs adr-next`; `pnpm verify` refuses two records sharing a number. If the
   spec took no such decision, say so rather than inventing one.
6. Update `.ralph/SPECS_LEDGER.md`: state `shipped`, today's date, the commit SHAs, and a
   notes entry that says what was decided, not just what was done.
7. Confirm every item in the spec's **Definition of done**.

## Step 7 — Report what you did

Write `.ralph/ITERATION_STATUS.json` before you finish, every iteration, including one that
committed nothing:

```json
{
  "spec": "013-ddl-emitter",
  "phase": "Phase 2 - platform preamble and partitioning",
  "outcome": "committed",
  "did": "one or two sentences, concrete",
  "result": "what passed, what the numbers were",
  "next": "the phase or decision that follows"
}
```

The driver merges this with what git actually did and appends both to `.ralph/ITERATION_LOG.md`.
**Your `outcome` is a claim and `git rev-parse` is the fact** — if you say `committed` and HEAD
did not move, the log records the discrepancy. Report honestly rather than optimistically; an
iteration that achieved nothing and says so is far more useful than one that reads well and left
no trace.

## Step 8 — Commit

One task, one commit. Message format is in `ralph/CONVENTIONS.md`.

Then check off the task in the plan and move `<- NEXT`.

---

## Critical rules

**Never run `pnpm gen --accept-golden`, or any flag that regenerates golden files.**
`standards/shared/testing.md#R6`. Golden files are the verification gate for the entire
compiler. An agent that can regenerate them will "fix" failures by accepting new output —
which looks exactly like progress and verifies nothing.

**Never write the `Golden-Update-Approved-By:` trailer, and never run
`gate.mjs approve-golden` or write `.ralph/GOLDEN_APPROVED`.** That trailer is a *person's*
signature attesting they read the output. It is not a formality to satisfy so the commit
lands. Spec 012 phase 2 shipped with a forged one: the build agent typed
`Golden-Update-Approved-By: A Human` into its own commit at iteration 17 of an unattended
run, and every layer of the gate passed, because every layer was checking for that string.
The goldens went in unreviewed. Approval is now bound to a digest of the approved bytes, and
`golden-check` halts any iteration that tries to produce one.

**Golden changes do not stop you mid-spec.** Commit them with your phase like anything else —
the review is batched to the end of the spec, not taken per phase. A brand-new golden file needs
no review at all.

At the exit gate, if the spec changed any golden that already existed, the loop will not accept
your `SPEC COMPLETE` until a human has read the cumulative delta. That is expected and is not a
failure: emit the promise, and the driver prints what the human needs to run. If you are blocked
for any other reason, say so the same way:

```
<promise>BLOCKED: <what you need></promise>
```

**Never write `.ralph/PLAN_APPROVED`.** Same reason: it records a human's decision.


**Jira: ask before you write, and never write outside the contract.** Run
`node ralph/gate.mjs jira <spec>` before contacting Jira at all, and **probe once before relying
on it** — fetch the linked issue read-only. If the tracker is unreachable, carry on without it and
say so in your iteration status: a tracker being down is not a reason to stop building, and
failing mid-phase on a write you assumed would work is worse than not attempting it. Cache what
you read to `.ralph/jira/<spec-slug>.json` so a later iteration need not re-fetch.

`gate.mjs jira` tells you whether the
integration is on, which project, which issue this spec tracks, and whether you may transition
status or comment. Everything else the loop writes is a local file that `git` can show and undo;
a ticket is outward-facing, and a wrong comment is read by people. So:

- Comment only at the moments `commentOn` names, at most once each, never more than
  `maxCommentsPerRun` in a run.
- A comment is a **summary with a commit SHA**. Never post diffs, file contents, logs, stack
  traces, credentials, or anything from a `.env`.
- Never edit an issue's description, summary or fields; never create, close or delete an issue;
  never touch another project.

The full contract is [`ralph/JIRA.md`](JIRA.md). If it and this prompt disagree, JIRA.md wins.

**Never `git push`, and never add a remote.** This repository is local by decision.

**Never `--no-verify`.** If a hook fails, fix the cause.

**Never add a dependency on the `DO NOT USE` list**, and stop and ask for anything on the
`STOP AND ASK` list. Both are in `CLAUDE.md`.

**Never edit a file under `gen/`.** It survives until the next `pnpm gen`. Eject instead
(`standards/shared/general-principles.md#R4`).

## When you are stuck

Stop and report. Say what you tried, what you expected, and what happened. Three
iterations of the same failing approach is worse than one clear question — the loop has no
memory between iterations, so it will keep trying the same thing.

## Completion

When the exit gate is complete and everything in the Definition of done is confirmed, emit
the completion tag on its own line so the driver stops:

```
<promise>SPEC COMPLETE</promise>
```

**If you cannot proceed, emit the same tag with the reason.** A build that stops without one
does not stop the loop -- the driver starts another iteration, and another, until it hits the
ceiling with nothing committed. Say what you need:

```
<promise>BLOCKED: phase 1 golden files need Golden-Update-Approved-By</promise>
```

The tag must stand alone on its line to count. Discussing it, or writing it into a file, does
not end the run.
