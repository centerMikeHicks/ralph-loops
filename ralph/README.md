# Ralph

Iterative autonomous development. A script drives a coding agent, each iteration starts with
fresh context, and state lives on disk — files and git history — rather than in a context
window.

Native scripts rather than a plugin, deliberately: the script controls the agent, state is
inspectable, and failures are debuggable with `cat` and `git log`.

---

## The process, end to end

Three documents describe the whole system. Read them in this order.

| | Document | Covers |
|---|---|---|
| 📐 | **[Specs and Standards](https://claude.ai/code/artifact/605d2887-0612-4695-ae11-15b3ab56d629)** | How work is specified and governed — `/spec`, the standards corpus and its rule format, the test strategy, the risk properties, and the four agents |
| 🔁 | **[The Ralph Loop](https://claude.ai/code/artifact/4709ce5b-6892-4468-93d7-975f1df5b773)** | How work gets built — the lifecycle, the gates, the stop conditions, and the failures that shaped them |
| 🔧 | **[Loop Mechanics](https://claude.ai/code/artifact/9b0b2281-ca23-489c-9b4f-861e7430dec6)** | The working parts — every state file, `config.json`, the full command surface, the ledger, and how to recover. Keep this open while running |

### The shape of it

An autonomous build loop does not reason its way to good architecture. It executes.
Everything it would otherwise guess at has to be decided beforehand and written down, and
there are exactly two places to write it: **a spec**, which governs one unit of work, and
**the standards**, which govern every unit of work.

```
  spec  ->  plan  ->  approve  ->  build xN  ->  exit gate  ->  ship
   |         |          |            |             |             |
 human    the loop    human       the loop      the loop      ledger
 + agent                                       + reviewers
```

1. **Spec.** An agent interviews you, researches the codebase, and drafts a spec that
   front-loads every decision — including how each phase is verified. Verification is
   discussed while designing, not bolted on; a spec whose acceptance criteria are prose
   produces a loop that cannot tell whether it succeeded.
2. **Plan.** The loop turns the spec into 4–8 phases, one commit each, last phase always
   `Exit Gate`.
3. **Approve.** A human signs the plan's *shape*. The loop may execute it; it may not
   quietly rewrite it.
4. **Build.** One task per iteration: read the standards that apply, write the failing test,
   implement, verify, commit, tick the box.
5. **Exit gate.** Not more implementation — proving the spec is done. Full verification, a
   review agent over the whole diff, an adversarial pass if the diff touched anything
   security-bearing.
6. **Ship.** The ledger row records the SHAs, the measurements, and — the part worth
   insisting on — what was *decided*, not just what was done.

### What a human is for

Three things, and only three:

- **Approving a plan's shape**, so the loop cannot redefine a phase it finds difficult.
- **Reading generated output** before it becomes the expected answer forever.
- **Deciding what to do about findings** the loop surfaces but should not resolve alone.

Plus one that only exists when an issue tracker is wired in: **creating the tracking issue**, which
`/spec` does interactively and the build loop never does.

Everything else is automated, and anything that stops the loop for a fourth reason is a bug
in the harness. That principle was learned expensively; see *The Ralph Loop*, §8.

---

## Quick start

```powershell
.\ralph\loop.ps1 status                                    # where things stand
.\ralph\loop.ps1 plan 1 specs/004-workspace-packages.md    # produce a plan, then stop
node ralph\gate.mjs approve specs/004-workspace-packages.md --by "<your name>"
.\ralph\loop.ps1 build 20                                  # execute it
```

```bash
./ralph/loop.sh status
./ralph/loop.sh plan 1 specs/004-workspace-packages.md
node ralph/gate.mjs approve specs/004-workspace-packages.md --by "<your name>"
./ralph/loop.sh build 20
```

Both drivers are thin. Every decision — regime, approval, guards, usage — lives in
`gate.mjs`, so the two shells cannot drift.

## Modes

| Mode | Iterations | Does |
|---|---|---|
| `plan` | always 1 | Spec -> `.ralph/IMPLEMENTATION_PLAN.md`, then stops for a human |
| `build` | N or unbounded | One plan task per iteration, until the exit gate |
| `review` | 1 | Whole-branch sweep for cross-spec drift |
| `status` | - | Prints state; always exits 0 |

## Regimes

Every spec carries one in `docs/ROADMAP.md`. The loop enforces it.

| | `plan` | `build` |
|---|---|---|
| **HAND** | **refused** — a human authors the plan | allowed once approved |
| **GATED** | allowed, then stops for approval | allowed once approved |
| **AUTO** | allowed | allowed, no approval needed |

`review` and `status` run under any regime.

**Regime resolution refuses rather than defaults.** A spec with no roadmap row, or whose
front table disagrees with the roadmap, halts the loop. Defaulting to AUTO would be
catastrophic; defaulting to HAND would teach everyone to ignore refusals.

## The approval gate

For HAND and GATED specs, `build` requires `.ralph/PLAN_APPROVED` — written by a human via
`gate.mjs approve`.

Approval is bound to the plan's **shape**, not its contents. Ticking a box, moving
`<- NEXT`, appending a commit SHA, or updating `## Status:` all preserve approval. Adding,
removing, renaming, or reordering a phase invalidates it.

A whole-file hash would self-invalidate on iteration two — build mode edits the plan every
iteration — and would train everyone to re-approve reflexively, which is the same as having
no gate.

The record also carries `at:`, the commit HEAD stood at when the plan was approved. That
anchors the range used later to work out what the spec changed. The obvious alternative —
the `(commit <sha>)` annotations the agent writes into the plan — is agent-writable and
stripped by the shape hash, so deleting them would empty the range while changing no hash.

**What this gate is not.** It is not a security boundary. A determined agent could write
`PLAN_APPROVED` itself. What stops that is: the prompts forbid it, the file is tracked so
any such write appears in `git log`, and a human starts the loop. Claiming more would be
false comfort.

## The golden-file guard

Golden files are recorded generator output, committed and compared on every run. When one
fails there are two possible causes and they look identical: you broke the generator, or you
improved it. An agent that can update goldens always picks the second, because that makes
the test pass — and the test then verifies nothing, forever, while still running green.

So a human reads them. Two refinements make that affordable:

- **New golden files land without asking.** Nothing was overwritten, so nothing can be
  laundered. Only modified and deleted goldens are reviewable.
- **The read is batched to one per spec.** While phases remain unchecked the review is
  `deferred` and golden commits land freely; once the plan is complete it becomes
  `required`, and both `gate build` and the drivers refuse to close the spec until a human
  has read the cumulative delta.

```bash
node ralph/gate.mjs golden-review              # clean | deferred | required
node ralph/gate.mjs approve-golden --by "<name>"
```

`approve-golden` records a digest of the **staged bytes** — what git will actually commit,
not what happens to sit in the working directory — so regenerating output after signing
invalidates the signature. It refuses outright while a golden's index and working tree
disagree, because whichever side it hashed, someone would be signing bytes they never saw.

The commit trailer is `Golden-Update-Approved-By:`, exported from `gate.mjs` as
`GOLDEN_TRAILER` and never re-typed anywhere. Two spellings would mean each layer believes
the other is enforcing it.

## The adversarial pass

A standards review asks whether the code follows the rules. That question cannot surface a
hole the rules never anticipated. When a diff touches authorization, tenancy, credentials,
or **any control the loop itself relies on**, a second review runs with the opposite brief:
break this.

```bash
node ralph/gate.mjs security-pass <spec>
node ralph/gate.mjs security-pass <spec> --record --by "<name>" --note "..."
```

It triggers on **what the diff touches**, not on a list of spec numbers — a list was tried
first and answered "not required" for two specs that returned nine and five real findings
when the pass was run anyway. Attribution uses the repo's commit-subject convention, so
unrelated work landing during a spec is not that spec's to answer for.

The record binds to a digest of the security-surface files — the code the pass actually
read — so it stands until one of them changes. Binding it to HEAD instead made it stale the
instant the exit gate committed anything, including the commit that recorded the pass.

## Jira (optional, off by default)

Configured in [`config.json`](config.json); the full contract is [`JIRA.md`](JIRA.md).

`gate.mjs` cannot reach Jira — it is zero-dependency and the Atlassian tools belong to the agent.
So the config holds the policy, `gate.mjs` enforces the half that is checkable locally, and the
agent performs the calls after asking what it is allowed to do:

```bash
node ralph/gate.mjs jira specs/013-ddl-emitter.md
```

A spec links to an issue with one row in its front table, and that row is the entire mapping:

```markdown
| **Tracks** | PROJ-142 |
```

`requireTicket` decides whether a build may start without one — on, a spec with no `Tracks` row is
refused before regime or approval are even considered, because work that must be traceable to an
issue should not begin without one.

`write.createIssue` lets **`/spec`** open the tracking issue after a spec is approved and write the
key back. The **build loop never creates an issue**, whatever the config says: `/spec` runs with a
person watching who sees it appear and can delete it in one click, and an unattended loop has
neither. That distinction, not interactive-versus-unattended for its own sake, is what the split is
about.

**Git stays the source of truth; Jira is a mirror.** Everything else the loop writes is a local
file that `git` can show and undo. A ticket is outward-facing: a wrong comment is read by
colleagues and a wrong transition moves work on someone else's board. So the outward direction is
a closed set of actions at named moments with a per-run ceiling, and every write defaults to off.

## Testing

Two standards files split the subject. `testing.md` holds the obligations this platform has because
of what it is — generated policy matrices, isolation suites, the golden gate, the inner-loop budget.
`test-strategy.md` holds what a test *is*: four tiers, five level tags, coverage floors per risk
tier, and the rule that a spec names its test cases before the implementation exists.

| | |
|---|---|
| **Tiers** | `unit` (pure, no I/O) · `integration` (exactly one real seam) · `e2e` (a journey, no shortcuts) · `browser` (Playwright only) |
| **Tags** | `@smoke` · `@critical` · `@extended` · `@slow` · `@quarantine` — exactly one per integration and e2e test |
| **Inner loop** | unit only, so the ninety-second budget survives |
| **Exit gate** | unit · integration · `@smoke` · `@critical` |
| **Coverage** | a floor per risk area, never one repository number |

The spec's **Test cases** section is the TDD half: each case a behaviour and a condition with its
tier and tag, written while designing. Until the spec names them the implementer chooses them, and
an implementer choosing tests after writing the code selects the ones that pass.

They travel: the planner copies each phase's cases into the plan **verbatim** — a paraphrase is a
different test — and the build agent's first act in a phase is to write those cases and watch them
fail. They are a floor, not a ceiling: a case the spec missed gets added and reported, because that
is information the next spec's author needs.

## Risk

Every spec answers seven properties — authorization, data loss, tenant boundary, loop control,
reversibility, blast radius, regulated records — as yes or no. Never a score: nobody can dispute
"medium", and by the third spec every section reads *"Risk: medium. Mitigation: testing."*

Three of them are load-bearing today: authorization, tenant boundary and loop control make
`security-pass` report `required` **from the declaration alone**, before a line is written. The
other four are recorded rather than enforced, and the rule says which is which.

A declaration may only *raise* a requirement. What a diff touches is a fact; what a spec claims is a
claim, and a spec asserting it changes no authorization does not exempt a diff that changes
authorization — it earns a contradiction finding instead.

## The iteration record

One entry per iteration in `.ralph/ITERATION_LOG.md`, carrying what the agent says it did and what
git says happened:

```
## 2026-08-26T14:55:03Z | build | 013-ddl-emitter | Phase 1
- outcome: no-commit  (HEAD did not move)
- DISCREPANCY: the iteration reported "committed"; git says "no-commit"
- did: Wrote the DDL emitter
- next: Phase 2
- meta: iter 2 | sonnet | 120s
```

The split is the design. **The agent supplies the prose** — what it did, what resulted, what is
next — because only it knows. **git supplies the outcome**, because the agent's account of whether
it committed is a claim and `rev-parse` is a fact. When the two disagree the entry records the
discrepancy, and that is the most useful line in the file.

`USAGE_LOG.md` answers what an iteration cost. This answers whether anything happened — the
question a run producing no commits leaves open until someone reads the transcript by hand.

## Architecture decisions

A decision that outlives the spec that forced it goes in `docs/decisions/`, not only in a ledger
note. The template demands three things most ADR formats leave optional:

- **Options considered.** An ADR with one option is a rationalisation. The value is mostly in what
  was rejected and why, because that is the part nobody can reconstruct later.
- **A named cost.** An ADR listing only benefits is not describing a trade-off, which means it is
  not describing a decision.
- **Revisit when.** "Never" is a legitimate answer; blank is not, or the record becomes permanent
  by default rather than by choice.

```bash
node ralph/gate.mjs adr-next      # allocate the next number
node ralph/gate.mjs adr-check     # refuse if two records share one
```

**Numbers are allocated, never chosen from a directory listing.** That is how two people each take
"the next one" and a number stops being an address — and by the time anyone notices, other records
already cite the ambiguous one. `adr-check` is a `pnpm verify` step for exactly that reason.

## Safety

The loop runs a coding agent against your working tree.

**Unattended is the default.** Permission prompts are skipped — a loop that stops to ask is
not a loop, and an unattended run that hangs on a prompt at 2am has wasted the night.

**`RALPH_SUPERVISED=1`** opts out, so the agent asks before each action. Worth using on the
first run of an unfamiliar spec, or when a spec touches something you would rather watch.

The banner states which mode is active on every run.

The blast radius is one local tree, which is materially smaller than a setup that can push —
but "smaller" is not "bounded", and an unattended run can still rewrite history. Before a
long run:

```bash
git tag ralph-checkpoint-$(date +%Y%m%d-%H%M)
```

That is cheap, and it is the difference between "reset to the tag" and "reconstruct from
the reflog".

## State

`.ralph/` is the loop's memory between iterations. What is committed follows one principle:
**decisions are tracked, churn is not.**

| File | Tracked | Written by |
|---|---|---|
| `.ralph/ACTIVE_SPEC` | yes | driver |
| `.ralph/IMPLEMENTATION_PLAN.md` | yes | plan mode; build mode ticks boxes |
| `.ralph/PLAN_APPROVED` | yes | **human**, via `gate.mjs approve` |
| `.ralph/GOLDEN_APPROVED` | yes | **human**, via `gate.mjs approve-golden` |
| `.ralph/ADVERSARIAL_PASS` | yes | **human**, via `gate.mjs security-pass --record` |
| `.ralph/SPECS_LEDGER.md` | yes | plan and build modes, at state changes |
| `.ralph/ITERATION_LOG.md` | no | driver + agent, per iteration |
| `.ralph/plans/<spec>.md` | no | archived on replacement |
| `.ralph/USAGE_LOG.md` | no | driver, per iteration |
| `.ralph/PROGRESS.md` | no | agent's narrative between iterations |

Which spec is active, which plan was approved, and which output a person signed off are
decisions worth having in git history — where the record survives and an unexpected write is
visible. Progress narrative and token logs are local churn that would dominate the log.

The three approval records are the ones a human writes. An agent that can sign its own
approvals has no approvals; the prompts forbid it, and the files being tracked makes any
violation show up in `git log`.

## Stopping

The agent ends a run by emitting a tag on its own line. The driver reads it from the
transcript and breaks.

```
<promise>SPEC COMPLETE</promise>
<promise>BLOCKED: <what you need from a human></promise>
```

The second matters more than the first. An agent that stops without saying so does not stop
the run — the driver simply starts another iteration, and another, until it hits the ceiling
with nothing committed.

**If a run ends with "reached max iterations" and no commits, the loop was never able to
stop itself.** Check, in order: is the completion tag being read by the driver at all; is a
guard refusing every iteration; does the plan assert something that is no longer true.

## `gate.mjs`

Zero dependencies, so it runs in a repository that has no `node_modules` yet. Node 24 ships
everything it uses, including `node:test`.

```
node ralph/gate.mjs <command> [args] [--json]

  status                             everything `loop status` renders
  regime <spec>                      HAND | GATED | AUTO
  gate <mode> <spec>                 allow or refuse

  plan-hash [plan]                   normalized shape digest
  approve <spec> --by "<name>" [--at <sha>]
  check-approval <spec>              valid | stale | spec-mismatch | missing

  golden-review                      clean | deferred | required
  approve-golden --by "<name>"       record that a human read this output
  golden-check [--log|--files|--message F]

  security-pass <spec> [--range R]   is an adversarial pass required
  security-pass <spec> --record --by "<name>" [--note "<text>"]

  jira [spec]                        tracker policy; exit 2 if it blocks

  iteration --log F --head-before <sha>
                                     append one ITERATION_LOG entry
  archive-plan                       copy the plan to .ralph/plans/<spec>.md
  adr-next                           the next free ADR number
  adr-check                          refuse if two ADRs share a number
  promise --log F                    the completion tag, if one was emitted
  usage --log F                      one USAGE_LOG row
```

Exit codes are the contract: **0** allow/clean · **1** usage or internal error ·
**2** refuse or guard violation. A driver seeing anything non-zero prints the reason and
hint, and halts — a guard that cannot read its input must refuse, not wave things through.

```bash
node --test ralph/gate.test.mjs     # 98 tests, no install required
```

## Environment

| Variable | Effect |
|---|---|
| `RALPH_SUPERVISED=1` | Ask before each action (default is unattended) |
| `RALPH_DRY_RUN=1` | Print the assembled prompt; do not invoke the agent |
| `RALPH_MODEL` | Override model selection |
| `RALPH_APPROVER` | Default `--by` for the approval commands |

## Files

```
ralph/
  gate.mjs           all decision logic
  gate.test.mjs      98 tests
  __fixtures__/      fixture repo, plans, logs, golden cases
  loop.ps1           Windows driver
  loop.sh            POSIX driver
  PROMPT_plan.md     spec -> plan
  PROMPT_build.md    plan -> code
  PROMPT_review.md   whole-branch sweep
  CONVENTIONS.md     authoritative: sizing, tiers, formats, budgets
  JIRA.md            the Jira contract: what may be read, written, never
  config.local.json  gitignored: real hostname, tenant, project
  config.json        loop configuration (Jira on/off, project, write rules)
  README.md          this file
```

`loop.ps1` is ASCII-only on purpose. Windows PowerShell 5.1 reads `.ps1` as ANSI without a
BOM, so an em-dash decodes into stray bytes that break string parsing — and a BOM would
fight the LF normalization in `.gitattributes`. Keep it ASCII.

## Porting this elsewhere

The order matters; each layer needs the one below it.

1. **The container.** An empty repo with the workspace layout, strict compiler settings, and
   a local git repo. No packages, no CI yet.
2. **The rules.** A standards corpus, each rule carrying a severity, a normative statement, a
   *why*, a detection tier, and a false-positive clause.
3. **The agents.** Review, architecture, adversarial, spec-design — each with a narrow brief
   and a tool allowance.
4. **The harness.** This folder. One gate holding every decision, two thin drivers, one
   prompt per mode.
5. **The roadmap.** Every planned spec with a number, a regime, and its dependencies, before
   any of them is written.
6. **Then build.** The first spec is the hardest, because there are no patterns to cite yet.

Two things worth copying exactly:

**All policy in one place.** The moment a decision lives in two scripts, they drift, and the
drift is invisible until one refuses something the other allows.

**A completion signal the driver actually reads.** Write the tag into the prompt *and* the
driver in the same change. An agent instructed to announce that it is done, talking to a
driver that never listens, produces runs that always hit the iteration ceiling — and that
failure looks exactly like slowness for a very long time.
