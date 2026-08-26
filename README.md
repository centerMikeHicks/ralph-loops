# ralph-loops

A drop-in template for Ralph loops — spec-driven autonomous coding with gates that actually stop
the agent.

A script feeds a prompt to a coding agent, over and over, with **fresh context every iteration**.
The agent has no memory of the last run. Everything it needs to resume — which spec is active,
which phase is next, what a human approved — lives on disk and in git history.

That constraint is the whole design. An agent that cannot remember cannot drift; an agent that must
re-read its state each time cannot quietly diverge from it. The cost is that the state files have
to be right, which is what most of this repository is about.

```
  spec  ->  plan  ->  approve  ->  build xN  ->  exit gate  ->  ship
   |         |          |            |             |             |
 human    the loop    human       the loop      the loop      ledger
 + agent                                       + reviewers
```

## Start here

**[`ralph/README.md`](ralph/README.md)** — the full reference: modes, regimes, the approval gate,
the golden-file guard, testing, risk, the iteration record, ADRs, and how to recover when the loop
stops.

## What a human is for

Three things, and only three:

- **Approving a plan's shape**, so the loop cannot redefine a phase it finds difficult.
- **Reading generated output** before it becomes the expected answer forever.
- **Deciding what to do about findings** the loop surfaces but should not resolve alone.

Everything else is automated. Anything that stops the loop for a fourth reason is a bug in the
harness — a principle learned expensively, and the reason several of the guards here look the way
they do.

## Using it

Copy `ralph/` into the root of your repository and run:

```bash
node --test ralph/gate.test.mjs      # 98 tests, no install required
node ralph/gate.mjs status
```

Zero dependencies by necessity: `gate.mjs` has to run before a project has a `node_modules`. Node
24 ships everything it uses, including the test runner.

Then read [`ralph/README.md`](ralph/README.md) and the *Porting this elsewhere* section at the end
of it, which gives the order to build the surrounding pieces — the standards corpus, the agents,
the roadmap — because each layer needs the one below it.

## What is here

```
ralph/
  gate.mjs           all decision logic, zero dependencies
  gate.test.mjs      98 tests
  loop.ps1 loop.sh   thin drivers; they hold no policy
  PROMPT_*.md        one prompt per mode
  CONVENTIONS.md     phase sizing, verification tiers, formats
  JIRA.md            the optional tracker contract
  config.json        what the loop may do
  __fixtures__/      a fixture repo, plans, transcripts, golden cases

docs/decisions/      the ADR template
```

**The drivers hold no decisions.** Regime resolution, the approval gate, the golden guard, the
security-pass rule and usage accounting all live in `gate.mjs`, so the two shells cannot drift —
which is the first thing worth copying if you build your own.

## Not included

The standards corpus, the agent definitions and the roadmap that this harness reads are
project-specific and are not in this repository. `ralph/README.md` describes their shape and the
order to create them.
