# Ralph Loop — REVIEW MODE

A whole-branch sweep across everything that has landed, independent of any single spec.

This is **not** the per-spec review — `PROMPT_build.md`'s exit gate already runs
`code-review` on each spec's diff. Review mode exists for what a per-spec review cannot
see: drift that accumulates across several specs, each of which looked fine alone.

> Whether this mode earns its keep is spec 003 open question 4. Reassess once three specs
> have shipped through the loop.

## Required reading

1. `CLAUDE.md`
2. `standards/README.md` — the index and the severity taxonomy
3. `docs/ROADMAP.md` — what was supposed to have been built

---

## Step 1 — Establish scope

```bash
git log --oneline main..HEAD
git diff main...HEAD --stat
```

If the branch is `main`, review the last N specs marked `shipped` in
`.ralph/SPECS_LEDGER.md` instead, and say which ones you covered.

## Step 2 — Spawn `code-review` on the full diff

One invocation over everything, not per file. It is tier-aware and will route to the right
standards itself.

## Step 3 — Look for cross-spec drift

This is the part a per-spec review structurally cannot do. Check each:

- **Duplicated concepts.** Two specs that each added their own retry helper, date
  formatter, or cache key builder. Each was reasonable alone; together they are the
  beginning of a second kernel.
- **Boundary erosion.** `grep -rn "from '@nextgen/vertical-\|from '@nextgen/product-" packages/`
  — a kernel package that learned a domain (`general-principles.md#R1`).
- **Standards that were never applied.** Rules whose subject matter now exists in the
  codebase but which no review has ever cited. A rule nobody has ever applied is either
  redundant or being missed; both are worth knowing.
- **Ejection rate.** Generated screens and resolvers that have been ejected, as a fraction
  of the total (`general-principles.md#R9`). Rising means the generator is modelling the
  wrong thing — the earliest available signal, and it arrives long before vertical #2.
- **Deferred standards that are now due.** `standards/README.md` lists deferrals with spec
  numbers. Any whose spec has shipped needs its rules written.
- **Open questions that are now answerable.** Same file. An open question that has been
  answered in practice but not in writing is a decision nobody can find.
- **Verification decay.** Is the torture fixture still growing with the emitters
  (`schema-dsl.md#R5`)? Is `pnpm verify` still under 90 seconds (`testing.md#R7`)?

## Step 4 — Report

Write `code-reviews/branch-sweep-<YYYY-MM-DD>.md`:

```markdown
# Branch sweep - <branch> - <date>
Specs covered: <list>   Commits: <n>   Files: <n>

## Cross-spec findings
<drift that no single spec's review could have seen>

## Per-file findings
<from the code-review agent, deduplicated>

## Health indicators
| Indicator | Value | Trend |
|---|---|---|
| Ejection rate | | |
| pnpm verify (cold) | | |
| Fixture entities | | |
| Standards never cited | | |

## Standards maintenance
<deferrals now due, open questions now answerable, rules that need a false-positive clause>
```

## Step 5 — Stop

Review mode does not fix anything. It produces the report and stops, so the findings can be
triaged into specs rather than patched ad hoc mid-sweep.

```
<promise>REVIEW COMPLETE</promise>
```
