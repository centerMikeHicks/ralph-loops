# Getting started

This is a harness, not a product. Dropping `ralph/` into a repository gives you the loop and the
gates; it does not give you the three things the loop reads, and without them it will refuse to
start — deliberately, because a loop with nothing to build against will invent something.

Build them in this order. Each layer needs the one below it.

```
  1. the container      an empty repo with a shape
  2. the standards      how this codebase does things
  3. the agents         who reviews, who designs, who attacks
  4. the harness        this folder
  5. the roadmap        every planned spec, numbered, with a regime
  6. the first spec     the hardest one you will write
```

---

## 1. The container

An empty repository with the layout you intend, strict compiler settings, and a local git repo. No
packages yet, no CI, no dependencies.

Two settings that are cheap now and expensive later:

- **Normalise line endings** (`.gitattributes`, `* text=auto eol=lf`). Golden files are byte-compared;
  CRLF drift between a Windows machine and Linux CI breaks every one of them at once.
- **Strictest compiler options you can live with.** Loosening later is a decision; tightening later
  is a migration.

Do not skip ahead to writing code. The first spec is much easier to write when there is a shape to
put things into.

## 2. The standards

**This is the part people skip, and it is the part that makes the rest work.** The loop does not
reason its way to good architecture — it executes. Everything it would otherwise guess at has to be
decided beforehand and written down.

Put them in `standards/`, grouped by concern:

```
standards/
  README.md              the index, the severity ladder, the rule format
  shared/                repo invariants, testing, anything cross-cutting
  backend/               data layer, permissions, events, caching, audit
  frontend/              components, localisation
  infrastructure/        portability, delivery
```

### The rule format

Every rule gets the same five parts. The format is doing real work and each part has a job:

| Part | Reader | Job |
|---|---|---|
| **Severity** | everyone | `critical` / `major` / `minor` / `advisory` — what it blocks, not how annoying it is |
| **Normative statement** | the loop | MUST / MUST NOT / SHOULD. Unambiguous read cold, with no context |
| **Why** | a human | Turns a finding into an argument instead of an assertion, and lets a reader judge when it genuinely does not apply |
| **Detection** | the review agent | Which tier owns the check: `lint`, `agent`, or `manual` |
| **False positive** | the review agent | Where the rule should *not* fire — mandatory, even if it says "none known" |

The false-positive clause is not politeness. A rule with no stated exceptions gets applied where it
does not belong, produces a bad finding, and the next reader learns to skim that rule. Writing down
where a rule should not fire is what keeps it enforceable.

### Detection tiers

Tiering is what makes a corpus reviewable at all.

- **`lint`** — a linter, CI, or the type system owns it. No human or agent attention is spent.
- **`agent`** — needs semantic judgment. "Is this cache key tenant-scoped?" is not a regex.
- **`manual`** — a human checklist item. The agent surfaces it and does not adjudicate.

Assigning a tier forces you to say *who enforces this*, and "nobody" becomes a visible answer
rather than an assumption.

### How many, and where they come from

Start with the decisions you have already made and would hate to relitigate. Derive them from
whatever design document exists — one rule per settled decision. Thirty good rules beat two hundred
aspirational ones.

**Let the corpus grow from real findings.** Nearly every rule worth having gets written after
something went wrong, and it shows in the *Why*. A rule added speculatively produces text; one
added after a defect produces a rule with a real failure attached, which is the version people
follow.

## 3. The agents

Four, each with a narrow brief and its own tool allowance. Give each one a *moment* in the
lifecycle — an agent invoked at the wrong time is worse than none, because it burns minutes and
produces confident noise.

### Design agent — authoring

Interviews you, researches the codebase, drafts a spec. The only agent that writes to `specs/`.
Tools: read, search, and write.

What makes it work:

- **A fixed session shape.** Locate the spec in the roadmap (number, regime and dependencies are
  already decided there) → interview → research → draft → save.
- **Ask about verification early, not last.** A spec whose acceptance criteria are prose produces a
  loop that cannot tell whether it succeeded, which is the most common way autonomous builds fail
  quietly.
- **Research before drafting, and cite what it finds.** "This follows the pattern in
  `packages/events/src/outbox.ts`" is worth more to the build loop than three paragraphs of
  description.
- **Record open questions; never invent an answer.** A guess written into a spec becomes a
  constraint nobody chose.

### Architecture agent — during design

Consulted when placement is genuinely unclear: which package does this belong in, is this
dependency allowed, is this kernel or vertical. Read-only. Keep its remit narrow — package
boundaries and the technology allow/deny list — or it becomes a second opinion on everything and
gets ignored.

### Review agent — the exit gate only

Reviews the full diff against the `agent`-tier rules. **Not per phase** — it costs minutes and a
full corpus read each time.

Three details do most of the work:

- **A routing table** mapping what a diff touches to what must be read. Nobody reads sixteen
  standards files for a one-file change. Put the *same table* in the build prompt, so what the loop
  builds against is exactly what it is reviewed against.
- **Absence findings.** Some violations are things that are *missing*, and a diff does not show
  them — an entity added with no policy matrix, an emitter changed with no fixture extension. List
  them explicitly; they are structurally invisible otherwise.
- **A Suppressed section.** The report records what the agent considered and dismissed, naming the
  clause that excused it. That is how the corpus earns trust, and it surfaces false-positive clauses
  that are too broad.

### Adversarial agent — when the diff warrants it

Prompted to **break** the implementation, not to check it against rules. A standards review asks
whether the code follows the rules; that question cannot surface a hole the rules never anticipated.

Trigger it on **what the diff touches** — authorization, tenancy, credentials, and any control the
loop itself relies on — not on a list of spec numbers. A list will say "not required" for the spec
that needed it most.

### Testing

There is no separate testing agent, and there should not be. Testing is not a review pass; it is
part of every phase. What makes it work is the standards and the spec:

- A **test strategy** in the corpus: what a unit test is (pure, no I/O), what integration owns
  (exactly one real seam), what e2e covers (a journey, not a feature), coverage floors per risk area
  rather than one repository number.
- **Level tags** on integration and e2e tests — `@smoke`, `@critical`, `@extended`, `@slow`,
  `@quarantine` — and a stated selection per gate, so a deploy gate and a nightly run are different
  questions with different answers.
- **The spec names its test cases, per phase, before the implementation exists.** Until it does, the
  implementer chooses them — and an implementer choosing tests after writing the code selects the
  ones that pass. The planner copies them into the plan verbatim, and the build agent writes them
  first.

## 4. The harness

Copy `ralph/` into the repository root. It expects to sit beside `specs/`, `standards/` and
`docs/ROADMAP.md`.

```bash
node --test ralph/gate.test.mjs     # 98 tests, nothing installed
node ralph/gate.mjs status
```

Read [`ralph/README.md`](ralph/README.md) for the full reference. Two things to keep if you rewrite
any of it:

- **All policy in one place.** The moment a decision lives in two scripts, they drift, and the drift
  is invisible until one refuses something the other allows.
- **A completion signal the driver actually reads.** Write the tag into the prompt *and* the driver
  in the same change. An agent instructed to announce it is done, talking to a driver that never
  listens, produces runs that always hit the iteration ceiling — and that failure looks exactly like
  slowness for a very long time.

## 5. The roadmap

`docs/ROADMAP.md`: every planned spec with a number, a title, a regime, its dependencies, and the
gate that says it is done. Machine-readable, because the loop resolves a spec's regime from it and
**refuses when the roadmap and the spec disagree**.

Number with deliberate gaps — 000–006, then 010–017, then 020–027 — so a spec can be inserted
without renumbering. A shipped spec is never renumbered; other specs cite it.

### Regimes

| | Plan by | Use when |
|---|---|---|
| `HAND` | a human | The shape is genuinely undecided. A wrong abstraction here would pass every test |
| `GATED` | the loop, then approved | The default for real work. Correct-looking wrong code is expensive |
| `AUTO` | the loop | Done-ness is machine-checkable |

Most work belongs in the middle: a human decides *what* the phases are, the agent decides *how* each
one is done.

One caution. A regime assigned when the roadmap is written is a risk judgment made at the moment of
least information — before anyone has written the spec. Treat it as a proposal the spec can argue
with, not a verdict.

## 6. The first spec

The hardest one you will write, because there are no patterns to cite yet. Name every file
explicitly; "follow the existing conventions" means nothing when there are none.

Then:

```bash
ralph/loop.ps1 plan 1 specs/001-your-spec.md          # or ./ralph/loop.sh
node ralph/gate.mjs approve specs/001-your-spec.md --by "<your name>"
ralph/loop.ps1 build 20
```

---

## Running the loop day to day

```bash
ralph/loop.ps1 status                       # where things stand
ralph/loop.ps1 plan 1 specs/NNN-title.md    # always one iteration
ralph/loop.ps1 build 20                     # 0 = unbounded
```

| Setting | Effect |
|---|---|
| `RALPH_SUPERVISED=1` | Ask before each action. Default is unattended — a loop that stops for permission prompts is not a loop |
| `RALPH_DRY_RUN=1` | Print the assembled prompt, invoke nothing. The fastest way to see what the agent will actually read |
| `RALPH_MODEL` | Override model selection |

**Choosing an iteration count.** Enough that the loop is not cut off mid-phase, low enough that a
pathological run is bounded. Twenty is reasonable for a full spec, five for a single stuck phase. A
healthy loop stops well before the ceiling — *reaching* the ceiling is itself a diagnostic.

**Reading a run.** Watch two things: whether commits are landing, and whether phase checkboxes are
advancing. `.ralph/ITERATION_LOG.md` answers both, per iteration, including whether HEAD actually
moved. Iterations that consume tokens without producing either mean the agent is repeating work it
cannot finish — find what is refusing it before adding more iterations.

**Before a long unattended run**, tag:

```bash
git tag ralph-checkpoint-$(date +%Y%m%d-%H%M)
```

Cheap, and it is the difference between "reset to the tag" and "reconstruct from the reflog".

## The habit that pays

When something goes wrong, **read what the agent actually did** — the iteration log first, the raw
transcript if that is not enough — rather than inferring it from the outcome.

Diagnoses reached by reasoning about symptoms have a poor record. Diagnoses reached by reading the
log have been right on the first try nearly every time.
