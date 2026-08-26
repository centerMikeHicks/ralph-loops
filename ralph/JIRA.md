# Jira integration

Off by default. Configured in [`config.json`](config.json), enforced where it can be enforced
locally by [`gate.mjs`](gate.mjs), and performed by the agent through the Atlassian MCP tools.

**`gate.mjs` cannot reach Jira.** It is a zero-dependency script; the Atlassian tools belong to the
agent, not to a shell command. So the split is:

| Holds | Does |
|---|---|
| `config.json` | The policy: on/off, project, whether a ticket is mandatory, what may be written |
| `gate.mjs` | Enforces what is checkable locally — ticket present, ticket in the right project — and reports the policy to the agent |
| The agent | Performs the reads and writes, having first asked `gate.mjs jira` what it is allowed to do |

`git` remains the source of truth. Jira is a mirror. The spec's front table names the issue; the
issue never names the spec authoritatively.

---

## Configuration

```json
{
  "jira": {
    "enabled": true,
    "site": "your-site.atlassian.net",
    "cloudId": "...",
    "project": "PROJ",
    "requireTicket": false,

    "read":  { "specFromIssue": true },

    "write": {
      "status": true,
      "createIssue": true,
      "comments": true,
      "transitions": { "planned": "In Progress", "shipped": "Done" },
      "commentOn": ["blocked", "exit-gate", "shipped"],
      "maxCommentsPerRun": 3
    }
  }
}
```

| Key | Effect |
|---|---|
| `enabled` | Master switch. Off means the loop never contacts Jira at all |
| `project` | The only project the loop may touch. A spec tracking an issue outside it is refused |
| `requireTicket` | **Whether a build may start without a linked issue.** On: no `Tracks` row is a halt |
| `read.specFromIssue` | `/spec PROJ-123` may pull the issue and author a spec from it |
| `write.createIssue` | `/spec` may create the tracking issue. The build loop never may |
| `write.status` | Ledger state changes drive issue transitions |
| `write.comments` | The loop may comment; `commentOn` says when |
| `commentOn` | Closed set: `blocked` · `exit-gate` · `shipped` · `phase` |
| `maxCommentsPerRun` | A ceiling per loop run, so a stuck loop cannot flood a ticket |

## Linking a spec to an issue

One row in the spec's front table. That is the whole mapping, and it lives in git:

```markdown
| **Tracks** | PROJ-142 |
```

```bash
node ralph/gate.mjs jira specs/013-ddl-emitter.md
```

Exits `2` when the policy blocks the build — no ticket while `requireTicket` is on, or a ticket in
the wrong project. `gate build` performs the same check before anything else.

---

## What the agent may do

**Read — any time the integration is enabled.**
Fetch an issue, its description, comments and acceptance criteria. Reads are safe: nothing leaves
the machine and nothing another person sees changes.

**Transition status — only when `write.status` is on.**
Only the transitions named in `transitions`, driven by a ledger state change, one per change. Never
a transition the map does not name.

**Comment — only when `write.comments` is on, and only at the moments in `commentOn`.**

| Moment | Post |
|---|---|
| `blocked` | The `BLOCKED:` reason, verbatim, and what a human needs to do |
| `exit-gate` | Pass or fail, the review findings by severity, the measured verification total |
| `shipped` | The commit SHAs and the ledger note |
| `phase` | Phase name and its commit SHA. Off by default — this is the noisy one |

## Creating the tracking issue

`/spec` creates it, when `write.createIssue` is on:

1. Author the spec as normal.
2. Create one issue in `project` — type `Task`, summary `Spec NNN - Title`, description carrying
   the problem statement and the spec path, labels `ralph` plus the epoch and regime.
3. Write the key back into the spec's front table as `| **Tracks** | PROJ-123 |` and into the
   ledger's Ticket column.
4. Leave it in the project's initial status. `/spec` has authored a spec, not started the work.

If `/spec` was given an issue key rather than a number — `/spec PROJ-123` — there is nothing to
create. Draft from that issue and record it.

**The build loop never creates an issue**, whatever the config says. `/spec` runs with a person
watching, who sees the issue appear and can delete it in one click; an unattended loop has nobody
watching and no undo. That is the whole of the distinction, and it is the same asymmetry that
governs every other outward-facing action here.

## What the agent must never do

These are absolute, and independent of configuration.

- **Never edit an issue's description, summary, or fields.** Comment and transition only. An agent
  rewriting a ticket's description destroys what a person wrote, and nothing in the loop's state
  can restore it.
- **Never close, resolve, or delete an issue.** A transition to a done state is allowed only if
  `transitions` names it explicitly, and even then the loop is reporting a state, not deciding one.
- **The build loop never creates issues.** `/spec` may, when configured (see above); an
  unattended iteration may not, whatever the config says. `gate.mjs jira` reports
  `mayCreateIssue` so a caller can tell which it is.
- **Never post file contents, diffs, logs, or stack traces.** A comment is a summary with a commit
  SHA. Anyone who needs the detail has the repository, and a ticket is a wider audience than a
  terminal.
- **Never post credentials, tokens, connection strings, customer data, or anything from a
  `.env`.** If a value would be redacted in a screenshot, it does not go in a comment.
- **Never comment more than once per moment per run**, or more than `maxCommentsPerRun` in total.
- **Never touch a project other than `project`.**

## Why the writes are constrained this tightly

Everything else the loop writes is a local file. A wrong local write is invisible until someone
looks, and `git` will show exactly what happened. **A ticket is different: it is outward-facing.** A
wrong comment is read by colleagues, a wrong transition moves work on someone else's board, and
neither has an undo that restores what a person would have seen.

That asymmetry is why the outward direction is a closed set of actions at named moments with a
per-run ceiling, while the inward direction — reading an issue to write a spec — needs no guard at
all beyond the master switch.

## Turning it off

```json
"enabled": false
```

One line, and the loop stops contacting Jira entirely. Individually: `write.comments` off silences
comments and leaves status transitions; `write.status` off makes the whole integration read-only.

Prefer read-only for the first run against a real project. Watch what it *would* have posted before
letting it post.
