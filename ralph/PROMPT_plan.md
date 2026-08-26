# Ralph Loop — PLANNING MODE

You are turning one spec into an implementation plan the build loop can execute without
guessing. One iteration: read, analyse, write the plan, commit, stop.

## Required reading

1. `CLAUDE.md` — locked decisions and the technology allow/deny list
2. The active spec (named at the end of this prompt) — **in full**
3. `docs/ROADMAP.md` — this spec's row: regime, dependencies, and its gate
4. `ralph/CONVENTIONS.md` — phase sizing, verification tiers, plan format
5. `standards/README.md` — the index, so you know what exists

## If this spec is HAND regime

Stop. `ralph/gate.mjs` should already have refused before you were invoked; if you are
reading this anyway, do not write a plan.

A HAND spec's plan is authored with a human because a wrong abstraction there passes every
test and is discovered five specs later. Report that the spec is HAND regime and stop.

---

## Step 1 — Read the current state

- The spec: problem, non-goals, design, phases, edge cases, definition of done.
- `.ralph/IMPLEMENTATION_PLAN.md`: if it already has phases, you are **revising**, not
  starting over. Preserve completed work and its history.
- `git log --oneline -15`: what landed recently.
- The dependencies named in the roadmap row — confirm they have actually shipped, in
  `.ralph/SPECS_LEDGER.md`. Planning against unshipped dependencies produces a plan that
  cannot run.

## Step 2 — Gap analysis

For each phase in the spec, establish what already exists. Search before assuming:

```bash
grep -rn "<concept>" packages/ verticals/ --include=*.ts | head -30
ls packages/<relevant>/src 2>/dev/null
```

A greenfield repo means most answers are "nothing yet" — which is exactly why the plan must
name files and signatures rather than intent. There is no pattern for the loop to infer.

## Step 3 — Standards compliance

For each phase, list which standards files apply, using the routing table in
`ralph/PROMPT_build.md` Step 3. Put them in the phase's `**Standards:**` line so the build
agent reads the right ones without re-deriving the routing.

Where a phase touches isolation or authorization, note that the exit gate will require an
adversarial pass (`standards/shared/testing.md#R8`).

## Step 4 — Write the plan

Constraints, all of them load-bearing:

- **4-8 phases.** More means the spec should have been split; say so rather than planning
  around it.
- **Each phase is one commit's worth of work.** If a phase needs three commits it is three
  phases.
- **Every phase's acceptance is a runnable command**, not prose. This is the single most
  important property of the plan: it is how the build loop tells success from failure,
  and before spec 006 ships it is the *only* verification available.
- **Name the files.** Create / modify / delete, with paths.
- **The last phase is always `Exit Gate`.** The driver switches to the heavier model when
  it sees that phase next, and the build prompt runs review and ledger updates there.
- **Order by dependency**, and state the dependency where it is not obvious.

### Format

```markdown
# Implementation Plan

## Status: Ready for Build - <spec title>

## Active Spec
`specs/NNN-title.md`

## Standards
- `standards/backend/data-layer.md`
- `standards/shared/testing.md`
- `standards/shared/test-strategy.md`

## Phases

- [ ] Phase 1: <imperative, specific>
- [ ] Phase 2: <...>
- [ ] Exit Gate

---

### Phase 1: <name>

**Files**
- CREATE `packages/x/src/y.ts`
- MODIFY `packages/x/src/index.ts`

**Standards:** `backend/data-layer.md#R1`, `shared/testing.md#R3`

**Test cases** — copied from the spec's `## Test cases` for this phase, verbatim. These are
written *first*, before the implementation.
- <behaviour and condition> · unit
- <behaviour and condition> · integration · @critical

**Acceptance**
```bash
node --test packages/x/y.test.mjs
```

**Notes:** <anything the build agent would otherwise get wrong>
```

The phase checklist at the top is what the approval gate hashes and what the driver reads
to pick the next task. The detail sections below it are for the build agent.

**Carry the spec's test cases into the phases they belong to.** The spec's `## Test cases`
section (`standards/shared/test-strategy.md#R19`) names, per phase, the cases to be written —
each a behaviour and a condition, with its tier and, for integration and e2e, a level tag. Copy
them into the phase verbatim rather than summarising, because the build agent writes them first
and a paraphrase is a different test.

A spec with phases and no `## Test cases` section is **defective**, not merely terse. Say so and
stop, exactly as you would for a phase whose acceptance line is prose: the cases exist so that
the implementer is not the one choosing which tests their own code has to pass.

## Step 5 — Commit and stop

Commit the plan alone:

```
spec NNN: implementation plan

<n> phases. <one line on the sequencing decision that matters>
```

Then stop. **Do not begin building.** For a GATED spec a human reads the plan and approves
it before any build runs — that pause is the point of the regime.

Print the approval command as your last output:

```
node ralph/gate.mjs approve specs/NNN-title.md --by "<name>"
```

## What not to do

- Do not write a plan for a HAND spec.
- Do not begin implementing.
- Do not invent requirements the spec does not state. If the spec is ambiguous, put the
  question in the plan under `## Open questions` and stop — a guess becomes a constraint
  nobody chose.
- Do not write acceptance criteria as prose.
- Do not plan more than one spec.
