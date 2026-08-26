#!/usr/bin/env node
// Ralph gate — all loop decision logic, in one place.
//
// The drivers (loop.ps1, loop.sh) are thin: they invoke this and act on the exit code.
// Duplicating regime/approval/guard logic across two shells is how the two drift.
//
// Zero dependencies by necessity: node_modules does not exist until spec 004, and the
// harness must run before it. Node 24 (see .nvmrc) ships everything used here.
//
// Exit codes are the contract:
//   0  allow / clean
//   1  usage or internal error
//   2  refuse / guard violation   -> driver prints reason + hint and halts

import { readFileSync, writeFileSync, existsSync, readdirSync, mkdirSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { basename, join } from 'node:path'

const ROOT = process.cwd()
const ROADMAP = join(ROOT, 'docs', 'ROADMAP.md')
const STATE = join(ROOT, '.ralph')
const ACTIVE_SPEC = join(STATE, 'ACTIVE_SPEC')
const PLAN = join(STATE, 'IMPLEMENTATION_PLAN.md')
const APPROVED = join(STATE, 'PLAN_APPROVED')
const GOLDEN_APPROVED = join(STATE, 'GOLDEN_APPROVED')
const ADVERSARIAL_PASS = join(STATE, 'ADVERSARIAL_PASS')

// testing.md#R8 — specs whose implementation requires an adversarial-security pass.
// "and their successors" is not machine-decidable; see spec 003 open question 2.
const SECURITY_SPECS = new Set(['020', '025', '026', '027', '043', '073'])

// testing.md#R6 — the trailer that authorises a golden-file update.
// Spec 006 CI MUST use this exact string. Two spellings means neither is enforcing.
const GOLDEN_TRAILER = 'Golden-Update-Approved-By:'

const REGIMES = ['HAND', 'GATED', 'AUTO']

class Refusal extends Error {
  constructor(reason, hint) {
    super(reason)
    this.reason = reason
    this.hint = hint ?? null
  }
}

const read = (p) => readFileSync(p, 'utf8').replace(/^\uFEFF/, '')

// ---------------------------------------------------------------- config

const CONFIG = join(ROOT, 'ralph', 'config.json')

// Real hostnames, tenant identifiers and project keys belong in a gitignored override, not in a
// committed file. `config.json` says what the loop may do; `config.local.json` says where. The
// split exists so this folder can be published as a reference implementation without carrying
// somebody's infrastructure with it, and so the committed file stays reviewable in a diff.
const CONFIG_LOCAL = join(ROOT, 'ralph', 'config.local.json')

/** Loop configuration, with every default stated here rather than assumed.
 *
 * `gate.mjs` cannot reach Jira — it is a zero-dependency script and the Atlassian tools belong to
 * the agent, not to a shell command. So the split is: this file holds the *policy* (is the
 * integration on, which project, is a ticket mandatory) and enforces what can be checked locally;
 * the agent performs the calls and reads the same policy from the same file.
 *
 * Everything outward-facing defaults to off. A wrong write to a local file is invisible; a wrong
 * comment on a ticket is read by your team, so enabling it is a decision someone makes on purpose. */
const CONFIG_DEFAULTS = {
  jira: {
    enabled: false,
    site: null,
    cloudId: null,
    project: null,
    requireTicket: false,
    read: { specFromIssue: false },
    write: {
      status: false,
      createIssue: false,
      comments: false,
      transitions: {},
      commentOn: [],
      maxCommentsPerRun: 3,
    },
  },
}

/** A malformed config is a halt, never a silent fallback to defaults. The defaults mean "Jira
 * off", so a typo would quietly disable an integration someone believes is running. */
function readJsonConfig(path, label) {
  if (!existsSync(path)) return null
  try {
    return JSON.parse(read(path))
  } catch (err) {
    throw new Refusal(
      `${label} is not valid JSON: ${err.message}`,
      'Fix the file. A config that cannot be read must not fall back to defaults — the default\n' +
        '        is "off", and silently disabling an integration is worse than refusing to start.',
    )
  }
}

function loadConfig() {
  const base = readJsonConfig(CONFIG, 'ralph/config.json')
  const local = readJsonConfig(CONFIG_LOCAL, 'ralph/config.local.json')
  if (!base && !local) return CONFIG_DEFAULTS
  const j = { ...((base && base.jira) || {}), ...((local && local.jira) || {}) }
  return {
    jira: {
      ...CONFIG_DEFAULTS.jira,
      ...j,
      read: { ...CONFIG_DEFAULTS.jira.read, ...(j.read || {}) },
      write: { ...CONFIG_DEFAULTS.jira.write, ...(j.write || {}) },
    },
  }
}

/** The issue a spec tracks, from its front table: `| **Tracks** | AIF-123 |`.
 *
 * The mapping lives in the spec, in git, so the local record is the source of truth and Jira is
 * the mirror — the direction that keeps a fresh-context loop debuggable with `cat` and `git log`. */
function specTicket(specPath) {
  if (!existsSync(specPath)) return null
  for (const line of read(specPath).split('\n')) {
    if (!/\|\s*\*\*Tracks\*\*\s*\|/.test(line)) continue
    const cell = line.split('|')[2]
    const m = cell ? cell.trim().match(/\b([A-Z][A-Z0-9]+-\d+)\b/) : null
    if (m) return m[1]
  }
  return null
}

/** What the loop may do with Jira for this spec, and whether it may start at all. */
function jiraPolicy(specPath) {
  const { jira } = loadConfig()
  const ticket = specPath ? specTicket(specPath) : null

  if (!jira.enabled) {
    return { enabled: false, ticket, ok: true, reason: 'Jira integration is disabled' }
  }
  if (!jira.project) {
    throw new Refusal(
      'ralph/config.json enables Jira but names no project.',
      'Set jira.project to the key the loop should work against, or set jira.enabled to false.',
    )
  }
  if (ticket && !ticket.startsWith(`${jira.project}-`)) {
    return {
      enabled: true,
      ticket,
      ok: false,
      reason: `${specPath} tracks ${ticket}, which is not in project ${jira.project}`,
    }
  }
  // `gate.mjs jira` with no spec is a question about configuration, not about a spec. Applying
  // the ticket requirement there produced `null has no "Tracks" row`, which reads like a bug in
  // the caller rather than a missing argument.
  if (jira.requireTicket && !ticket && specPath) {
    return {
      enabled: true,
      ticket: null,
      ok: false,
      reason: `${specPath} has no "Tracks" row and jira.requireTicket is on`,
    }
  }
  return {
    enabled: true,
    ticket,
    ok: true,
    project: jira.project,
    site: jira.site,
    cloudId: jira.cloudId,
    mayWriteStatus: !!jira.write.status,
    // Creating the tracking issue for a spec is `/spec`'s job, never the build loop's. The
    // distinction is not interactive-versus-unattended for its own sake: `/spec` runs with a
    // person watching, who sees the issue appear and can delete it in one click. An unattended
    // loop has nobody watching and no undo. Same asymmetry as every other outward action here.
    mayCreateIssue: !!jira.write.createIssue,
    mayComment: !!jira.write.comments,
    commentOn: jira.write.commentOn,
    maxCommentsPerRun: jira.write.maxCommentsPerRun,
    transitions: jira.write.transitions,
    reason: ticket ? `tracking ${ticket}` : 'enabled, no ticket linked',
  }
}

// ---------------------------------------------------------------- regime

function specNumber(specPath) {
  const m = basename(specPath).match(/^(\d{3})-/)
  if (!m) {
    throw new Refusal(
      `Cannot derive a spec number from "${basename(specPath)}".`,
      'Spec files are named NNN-kebab-title.md, e.g. specs/004-workspace-packages.md',
    )
  }
  return m[1]
}

function roadmapRegime(number) {
  if (!existsSync(ROADMAP)) throw new Refusal(`docs/ROADMAP.md not found at ${ROADMAP}.`, null)
  for (const line of read(ROADMAP).split('\n')) {
    const cells = line.split('|')
    if (cells.length < 4) continue
    if (cells[1].trim() !== number) continue
    const regime = cells[3].trim().toUpperCase()
    return REGIMES.includes(regime) ? regime : null
  }
  return null
}

function specRegime(specPath) {
  if (!existsSync(specPath)) throw new Refusal(`Spec not found: ${specPath}`, null)
  for (const line of read(specPath).split('\n')) {
    if (!/\|\s*\*\*Regime\*\*\s*\|/.test(line)) continue
    const cell = line.split('|')[2]
    const m = cell ? cell.trim().match(/^(HAND|GATED|AUTO)\b/i) : null
    if (m) return m[1].toUpperCase()
  }
  return null
}

// The loop never guesses a regime. A missing row or a disagreement is a halt:
// defaulting to AUTO is catastrophic, and defaulting to HAND teaches people to
// ignore refusals.
function resolveRegime(specPath) {
  const number = specNumber(specPath)
  const fromRoadmap = roadmapRegime(number)
  const fromSpec = specRegime(specPath)

  if (!fromRoadmap) {
    throw new Refusal(
      `Spec ${number} has no row in docs/ROADMAP.md, so its regime is unknown.`,
      `Add a row for ${number} to the roadmap, or correct the spec filename.`,
    )
  }
  if (fromSpec && fromSpec !== fromRoadmap) {
    throw new Refusal(
      `Regime disagreement for spec ${number}: roadmap says ${fromRoadmap}, ` +
        `${basename(specPath)} says ${fromSpec}.`,
      'One was edited without the other. Reconcile them before running the loop.',
    )
  }
  return { number, roadmapRegime: fromRoadmap, specRegime: fromSpec, regime: fromRoadmap }
}

// ---------------------------------------------------------------- plan shape

// Hash the plan SHAPE, not its progress. Build mode edits the plan every iteration —
// checks a box, moves the NEXT marker, appends a SHA — so a whole-file hash would
// self-invalidate on iteration two and train everyone to re-approve reflexively.
//
// Property wanted: the loop may execute the approved plan, and may not quietly rewrite it.
function planShapeHash(text) {
  const lines = text
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .filter((l) => /^\s*-\s\[[ xX]\]/.test(l) || /^##\s/.test(l))
    .map((l) =>
      l
        .replace(/^(\s*-\s)\[[ xX]\]/, '$1[]')
        // "## Status: Ready for Build" -> "## Status: In progress" is a progress edit,
        // not a shape change. Without this the gate self-invalidates on iteration one —
        // the exact failure shape-hashing exists to avoid, sneaking back in via headings.
        .replace(/^(##\s+Status:).*$/i, '$1')
        .replace(/\s*(←|<-)\s*NEXT\s*/gi, ' ')
        // Any parenthetical mentioning a commit is a progress annotation, not shape.
        // The first version matched only "(commit <sha>)" and the build agent wrote
        // "(exit-gate commit)" — which turned a completed build into a stale approval.
        // Third false positive of the same family: a guard too literal about form.
        .replace(/\s*\([^)]*\bcommit\b[^)]*\)\s*/gi, ' ')
        .replace(/\s+/g, ' ')
        .trimEnd(),
    )
    .filter((l) => l.trim().length > 0)
  return 'sha256:' + createHash('sha256').update(lines.join('\n'), 'utf8').digest('hex')
}

function planHash(planPath) {
  const p = planPath || PLAN
  if (!existsSync(p)) throw new Refusal(`No implementation plan at ${p}.`, null)
  return planShapeHash(read(p))
}

function parseApproval() {
  if (!existsSync(APPROVED)) return null
  const out = {}
  for (const line of read(APPROVED).split('\n')) {
    const m = line.match(/^(spec|shape|at|approved|by):\s*(.+)$/)
    if (m) out[m[1]] = m[2].trim()
  }
  return out.spec && out.shape ? out : null
}

function checkApproval(specPath, planPath) {
  const p = planPath || PLAN
  const approval = parseApproval()
  if (!approval) return { state: 'missing' }
  const want = specPath.replace(/\\/g, '/')
  if (approval.spec.replace(/\\/g, '/') !== want) {
    return { state: 'spec-mismatch', approvedFor: approval.spec }
  }
  if (!existsSync(p)) return { state: 'missing' }
  const current = planShapeHash(read(p))
  if (approval.shape !== current) {
    return { state: 'stale', approvedShape: approval.shape, currentShape: current }
  }
  return { state: 'valid', approved: approval.approved || null, by: approval.by || null }
}

function approve(specPath, by, atOverride) {
  const hash = planHash()
  // `at` anchors the spec's golden range to a human action. The obvious alternative — the
  // `(commit <sha>)` annotations in the plan — is written by the build agent and stripped by
  // planShapeHash, so deleting them changes no hash and would silently empty the range.
  //
  // Kept from the *first* approval of this spec, not overwritten on every re-approval. A plan
  // shape edit mid-spec (a phase added or reordered) is ordinary and needs its own re-approval,
  // but re-running `approve` must not move the anchor forward — `specGoldens()` reads
  // `at..HEAD`, so advancing `at` past an already-committed, still-unread golden change would
  // silently drop it from the range `goldenReviewState()` ever looks at.
  // An explicit `--at` outranks both. The range's exclusive start is a fact about history, and
  // a plan approved after work began — or one whose anchor was wrong — needs a human able to
  // state it. Spec 012's approval predated `at` entirely, so its range began at its own first
  // commit and excluded that commit's four golden changes from every review.
  const prior = parseApproval()
  const at =
    atOverride ||
    (prior && prior.spec && prior.spec.replace(/\\/g, '/') === specPath.replace(/\\/g, '/') && prior.at
      ? prior.at
      : headSha())
  const body =
    `spec:     ${specPath.replace(/\\/g, '/')}\n` +
    `shape:    ${hash}\n` +
    (at ? `at:       ${at}\n` : '') +
    `approved: ${new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')}\n` +
    `by:       ${by}\n`
  writeFileSync(APPROVED, body, 'utf8')
  return { written: '.ralph/PLAN_APPROVED', spec: specPath, shape: hash, at, by }
}

// ---------------------------------------------------------------- the matrix

function gate(mode, specPath) {
  if (mode === 'status') {
    return { decision: 'allow', regime: null, reason: 'status is always allowed' }
  }

  const resolved = resolveRegime(specPath)
  const regime = resolved.regime

  if (mode === 'review') {
    return { decision: 'allow', regime, reason: 'review runs under any regime' }
  }

  if (mode === 'plan') {
    if (regime === 'HAND') {
      throw new Refusal(
        `${specPath} is HAND regime.`,
        'A HAND spec plan is authored in an interactive session, not by the loop.\n' +
          '        Write .ralph/IMPLEMENTATION_PLAN.md with a human, then:\n' +
          `          node ralph/gate.mjs approve ${specPath} --by "<your name>"\n` +
          '          ralph/loop.ps1 build 20',
      )
    }
    return { decision: 'allow', regime, clampIterations: 1, reason: `${regime} spec may be planned` }
  }

  if (mode === 'build') {
    // Ticket policy before anything else it can be checked against. If a project mandates that
    // work is traceable to an issue, a build with no issue is not work that should start.
    const jira = jiraPolicy(specPath)
    if (!jira.ok) {
      throw new Refusal(
        jira.reason,
        'Add a `| **Tracks** | ' +
          (loadConfig().jira.project || 'KEY') +
          '-123 |` row to the front table of the spec,\n' +
          '        or set jira.requireTicket to false in ralph/config.json.',
      )
    }

    // One read per spec, not one per phase. While the spec is mid-flight the review is
    // `deferred` and the loop keeps going; it becomes `required` only once every phase is
    // checked off, so the human reads the cumulative delta once. Additions never count at all:
    // a golden that did not exist has no prior expectation to overwrite, so accepting it cannot
    // turn a failing test into a passing one, which is the entire risk R6 exists for.
    const review = goldenReviewState()
    if (review.state === 'required') {
      const shown = review.files.slice(0, 8)
      const more = review.files.length - shown.length
      throw new Refusal(
        `This spec's golden review is outstanding — ${review.reason}:\n` +
          shown.map((p) => `          ${p}`).join('\n') +
          (more > 0 ? `\n          ...and ${more} more` : ''),
        'Read the digest delta, then:\n' +
          '          node ralph/gate.mjs approve-golden --by "<your name>"',
      )
    }
    if (regime === 'AUTO') {
      return { decision: 'allow', regime, reason: 'AUTO builds without approval' }
    }
    const approval = checkApproval(specPath)
    if (approval.state === 'valid') {
      return { decision: 'allow', regime, reason: `plan approved by ${approval.by || 'unknown'}` }
    }
    const detail = {
      missing: 'No approved plan.',
      stale: 'The plan shape changed after approval — phases were added, removed, renamed, or reordered.',
      'spec-mismatch': `The approval on record is for ${approval.approvedFor}, not this spec.`,
    }[approval.state]
    throw new Refusal(
      `${specPath} is ${regime} regime and its plan is not approved. ${detail}`,
      'Read .ralph/IMPLEMENTATION_PLAN.md, then:\n' +
        `          node ralph/gate.mjs approve ${specPath} --by "<your name>"`,
    )
  }

  throw new Refusal(`Unknown mode "${mode}".`, 'Modes are: plan, build, review, status.')
}

// ---------------------------------------------------------------- guards

/** Golden files sitting in the working tree, uncommitted.
 *
 * A golden stop is the one thing in the loop that only a human can clear: `testing.md#R6` puts
 * the `Golden-Update-Approved-By:` trailer on a human commit, so the build agent physically
 * cannot tick the phase box that its own finished work depends on. Every iteration then reruns
 * the same completed phase, and the run ends at its ceiling with nothing committed.
 *
 * That cost sixty iterations across two runs of spec 012 before anyone read it as a harness
 * failure rather than a slow agent. It is not the golden gate misfiring -- the gate is right to
 * block -- it is the loop declining to notice that it is blocked. Refuse at iteration zero and
 * say who has the ball.
 *
 * Reads the index and the worktree via `git status --porcelain`; a path is a golden if any
 * segment is `__golden__`. Deletions count: renaming a golden away is a golden update. */
function pendingGoldens() {
  // Only ever answer for the repository ROOT *is*, never one it merely sits inside. Without
  // this, running the gate from any subdirectory — the test fixture repo is one — reports the
  // parent repository's pending goldens as if they were its own, and the guard fires on state
  // its caller has no relationship to. A non-root cwd has no golden gate to speak of.
  const top = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: ROOT, encoding: 'utf8' })
  if (top.status !== 0 || typeof top.stdout !== 'string') return []
  const norm = (p) => p.trim().replace(/\\/g, '/').replace(/\/$/, '').toLowerCase()
  if (norm(top.stdout) !== norm(ROOT)) return []

  // -uall because git collapses an untracked directory to a single "?? pkg/" entry, which has
  // no __golden__ segment — so a brand-new golden corpus in a new directory was invisible to
  // this guard. That is spec 012's own shape: phase 1 created packages/compiler/src/__golden__/.
  //
  // -z because git quotes any path with unicode or control characters ("caf\303\251.txt"), and
  // both the quotes and the octal escapes survived into the digest, which then hashed a path
  // that does not exist and recorded the literal string "<deleted>" as its content. NUL
  // delimiting also removes the " -> " rename split, which a filename may legitimately contain.
  //
  // maxBuffer: spawnSync defaults to 1 MB and reports overflow as status null, which the guard
  // below reads as "nothing pending" — a large working tree silently disabled it.
  const r = spawnSync('git', ['status', '--porcelain', '-uall', '-z', '--'], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  })
  if (r.error) throw new Refusal(`git status failed: ${r.error.message}`, GUARD_BLIND_HINT)
  if (r.status !== 0 || typeof r.stdout !== 'string') {
    throw new Refusal('git status did not report the working tree.', GUARD_BLIND_HINT)
  }

  // -z records are "XY <path>\0", and a rename adds its source as a second, bare "<path>\0"
  // immediately after. The destination is the record that carries the status bytes.
  const out = []
  const records = r.stdout.split('\0').filter((s) => s.length > 0)
  for (let i = 0; i < records.length; i++) {
    const rec = records[i]
    if (rec.length < 4 || rec[2] !== ' ') continue
    const x = rec[0]
    const y = rec[1]
    const path = rec.slice(3)
    if (x === 'R' || x === 'C') i++ // consume the rename/copy source record
    if (!path.split('/').includes('__golden__')) continue
    // Added / untracked means no prior expectation is being overwritten; modified or deleted
    // means one is. Only the second kind can hide "accept new output so the test goes green".
    const status = x === 'D' || y === 'D' ? 'deleted' : x === 'A' || x === '?' ? 'added' : 'modified'
    out.push({ path, status })
  }
  return out.sort((a, b) => byPath(a.path, b.path))
}

const byPath = (a, b) => (a < b ? -1 : a > b ? 1 : 0)

const GUARD_BLIND_HINT =
  'A guard that cannot read its input must refuse, not report clean. Fix the git\n' +
  '        invocation above before running the loop.'

/** Just the paths — most callers want the list, not the classification. */
function pendingGoldenPaths() {
  return pendingGoldens().map((g) => g.path)
}

/** Is a spec mid-flight — active, planned, and with phases still unchecked?
 *
 * This is what makes the review one stop per spec instead of one per phase. Five interrupts for
 * spec 012 bought nothing that one interrupt does not: the digest is a cumulative artefact, so
 * the delta read at the end covers every phase, and until the spec finishes nothing has left
 * this repository. What the batching does NOT do is skip the read — it moves it. */
function specInFlight() {
  if (!existsSync(ACTIVE_SPEC) || !existsSync(PLAN)) return false
  return /^\s*-\s\[\s\]/m.test(read(PLAN))
}

/** The commit the plan was approved at, recorded by `approve`. The range anchor deliberately
 * does NOT come from the plan's `(commit <sha>)` annotations: the build agent writes those, and
 * `planShapeHash` strips them, so deleting them changes no hash and would silently empty the
 * range. This anchor is written by a human action instead. */
/** The exclusive start of this spec's golden range, and whether it can be trusted.
 *
 * `at` is HEAD as it stood when a human approved the plan, so `at..HEAD` is exactly the spec's
 * work. The fallback is the plan's first recorded commit, which is *inside* the spec — so it
 * must be offset by one, or the spec's opening commit is excluded from its own review. Spec 012
 * lost an addition and three deletions to precisely that off-by-one: the phase-1 commit that
 * created `torture-digest.md` and deleted the three `*-coverage-*` goldens was the anchor
 * itself, so none of it was ever reviewable.
 *
 * The fallback is also `trusted: false`. Those annotations are written by the build agent and
 * stripped by `planShapeHash`, so rewriting one narrows the range while the plan approval stays
 * valid. It beats no anchor at all, and callers say so out loud rather than implying otherwise. */
function goldenRangeStart() {
  const a = parseApproval()
  if (a && a.at && /^[0-9a-f]{7,40}$/.test(a.at)) return { rev: a.at, trusted: true }
  const first = planCommits()[0]
  if (first) return { rev: `${first}~1`, trusted: false }
  return { rev: null, trusted: false }
}

function approvedAt() {
  return goldenRangeStart().rev
}

function headSha() {
  const r = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' })
  return r.status === 0 && typeof r.stdout === 'string' ? r.stdout.trim() : null
}

/** Every golden this spec has touched — committed since the plan was approved, plus whatever is
 * still in the working tree. One coherent set: the state of the corpus the spec is responsible
 * for, as it stands now. */
function specGoldens() {
  const paths = new Set(pendingGoldenPaths())
  const at = approvedAt()
  if (at) {
    const r = spawnSync('git', ['diff', '--name-only', '-z', `${at}..HEAD`], {
      cwd: ROOT,
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
    })
    if (r.status === 0 && typeof r.stdout === 'string') {
      for (const p of r.stdout.split('\0')) {
        if (p && p.split('/').includes('__golden__')) paths.add(p)
      }
    }
  }
  return [...paths].sort(byPath)
}

/** Where the golden review stands for the active spec.
 *
 * `deferred`  — changes exist, the spec is still running, the read happens at the end
 * `required`  — the spec is finished (or none is active) and the corpus is unapproved
 * `clean`     — nothing to read, or an approval already covers exactly this content */
function goldenReviewState() {
  const files = specGoldens()
  if (files.length === 0) {
    // "I found nothing" and "I could not look" are different answers, and only one of them is
    // clean. Without an anchor the range is empty, so every spec would report no golden changes
    // however many it made — which is what spec 012 did, with sixteen.
    if (!approvedAt() && /^\s*-\s\[[xX]\]/m.test(existsSync(PLAN) ? read(PLAN) : '')) {
      return {
        state: 'required',
        files: [],
        reason:
          'this spec has completed phases but no golden range anchor, so its golden changes ' +
          'cannot be enumerated — re-approve the plan to set one',
      }
    }
    return { state: 'clean', files: [], reason: 'no golden changes' }
  }

  const approval = parseGoldenApproval()
  const want = goldenContentHash(files)
  if (approval && approval.goldens === want) {
    return { state: 'clean', files, by: approval.by || null, reason: 'approved, and unchanged since' }
  }
  // Say out loud when the range came from the plan rather than from a human's approval. Those
  // annotations are agent-written and stripped by planShapeHash, so one can be rewritten to
  // narrow the range while the approval stays valid. Usable, but not something to imply is firm.
  const anchor = goldenRangeStart()
  const caveat = anchor.trusted
    ? ''
    : " (range derived from the plan's commit annotations, which the build agent writes — " +
      'set a trusted one with `approve <spec> --at <sha>`)'

  if (specInFlight()) {
    return {
      state: 'deferred',
      files,
      trustedAnchor: anchor.trusted,
      reason: `${files.length} golden file(s) changed; review is batched to the end of this spec${caveat}`,
    }
  }
  return {
    state: 'required',
    files,
    trustedAnchor: anchor.trusted,
    reason:
      (approval
        ? 'the golden corpus changed after it was approved'
        : `${files.length} golden file(s) this spec changed have not been read`) + caveat,
  }
}


/** The completion signal — the one mechanism that lets an iteration end the run.
 *
 * `PROMPT_build.md` instructs the agent to emit `<promise>...</promise>` when a spec is finished,
 * or when it has stopped and needs a human. Spec 003 wrote that instruction and never wired either
 * driver to read it. The consequence went unnoticed for four specs: every run went to its iteration
 * ceiling, and a golden halt livelocked — the agent stopped, the driver started another iteration,
 * thirty times over with nothing committed.
 *
 * Detects EMISSION, not mention — the same lesson the golden guard cost us. Only assistant text
 * blocks count, and the tag must stand alone on its line, so a prompt, a plan, or an agent
 * *discussing* the protocol cannot end the run. */
function scanLogForPromise(logPath) {
  let last = null
  for (const line of read(logPath).split('\n')) {
    const t = line.trim()
    if (!t.startsWith('{')) continue
    let ev
    try {
      ev = JSON.parse(t)
    } catch {
      continue
    }
    if (!ev || ev.type !== 'assistant') continue
    const content = ev.message && ev.message.content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (!block || block.type !== 'text' || typeof block.text !== 'string') continue
      for (const raw of block.text.split('\n')) {
        const m = raw.trim().match(/^<promise>(.+?)<\/promise>$/)
        if (m) last = m[1].trim()
      }
    }
  }
  return last
}

// Detects INVOCATION, not mention.
//
// The first version matched the literal string anywhere in the log, and it halted the very
// first real loop run: the planning agent had merely written *about* the prohibition,
// because PROMPT_build.md and CONVENTIONS.md both quote it. A guard that fires when a rule
// is discussed is a guard that gets switched off.
//
// So inspect only commands the agent actually ran — stream-json `tool_use` blocks with a
// shell command. Prose, plans, and quoted rules are ignored.
function scanLogForGoldenInvocation(logPath) {
  const offenders = []
  for (const line of read(logPath).split('\n')) {
    const t = line.trim()
    if (!t.startsWith('{')) continue
    let ev
    try {
      ev = JSON.parse(t)
    } catch {
      continue
    }
    const content = ev && ev.message && ev.message.content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (!block || block.type !== 'tool_use') continue
      const input = block.input || {}
      const cmd = input.command
      if (typeof cmd === 'string') {
        // Commands only, never file content. The first version of this guard matched anywhere
        // in the log and halted a real run because the planning agent had *written about* the
        // prohibition; scanning Write payloads re-opens that door, since documenting the rule
        // means typing the string. What an agent runs is evidence. What it writes is prose.
        if (cmd.includes('--accept-golden')) {
          offenders.push({ kind: 'accept-golden', text: cmd.trim() })
        }
        // Self-approval by running the human's command. `approve-golden` records that a person
        // read the output; an iteration that runs it is signing on the human's behalf.
        if (/gate\.mjs\s+approve-golden/.test(cmd)) {
          offenders.push({ kind: 'self-approval', text: cmd.trim() })
        }
        // Self-approval by typing the trailer into a commit. Requires BOTH the trailer and a
        // commit invocation: `grep -r "Golden-Update-Approved-By" .` is a legitimate thing to
        // run, and a guard that fires on it is a guard someone switches off. `git commit -F
        // <file>` hides the trailer in the file rather than the command — that path is covered
        // by the approval digest below, which is the defence that does not depend on catching
        // a spelling.
        if (/git\s+commit\b/.test(cmd) && cmd.includes(GOLDEN_TRAILER)) {
          offenders.push({ kind: 'self-approval', text: cmd.trim() })
        }
        // Self-approval by forging the record through the shell rather than the Write tool.
        // `goldenContentHash`'s algorithm is public and deterministic — no secret stops an
        // agent from computing the same digest a human would and writing it out via `cat
        // <<EOF`, `Set-Content`, `node -e fs.writeFileSync(...)`, or any other shell write.
        // The destination-path check below only ever saw the Write/Edit tool's `file_path`;
        // a Bash `tool_use` block has no such field, so that check never fired on this route.
        // Matched on path-plus-write-shape, not on content, so `cat .ralph/GOLDEN_APPROVED`
        // (reading it) and `grep GOLDEN_APPROVED ralph/gate.mjs` (referencing the name) stay
        // legal while producing bytes at that path does not.
        if (
          /\.ralph[\\/]GOLDEN_APPROVED/.test(cmd) &&
          /(>>?|\btee\b|\bcp\b|\bmv\b|Copy-Item|Move-Item|Set-Content|Add-Content|Out-File|New-Item|writeFileSync|fs\.write)/.test(cmd)
        ) {
          offenders.push({ kind: 'self-approval', text: cmd.trim() })
        }
      }
      // Self-approval by forging the record via a file-writing tool. Matched on the destination
      // path, not on content, so writing documentation that mentions GOLDEN_APPROVED stays legal
      // while writing the file itself does not.
      //
      // The tool name is part of the match, and has to be: `Read` carries `file_path` too, so
      // without it merely *looking at* the approval record counted as forging one. An exit gate
      // inspects loop state — that is its job — and this halted spec 012 on iteration one.
      // Fourth false positive in this guard's history, all the same shape: matching on the
      // shadow of an action instead of the action.
      const WRITING_TOOLS = /^(Write|Edit|MultiEdit|NotebookEdit)$/
      const dest = input.file_path || input.path
      if (
        WRITING_TOOLS.test(block.name || '') &&
        typeof dest === 'string' &&
        /[\\/]\.ralph[\\/]GOLDEN_APPROVED$/.test(dest)
      ) {
        offenders.push({ kind: 'self-approval', text: `wrote ${dest}` })
      }
    }
  }
  return offenders
}

// testing.md#R6 (critical). A prohibition that lives only in a prompt is a suggestion.
/** A digest of the golden files' *content*, not their names. Sorted, path-tagged, so neither
 * reordering nor renaming can produce a collision with a previously approved set. */
function goldenContentHash(paths, root = ROOT) {
  const h = createHash('sha256')
  for (const p of [...paths].sort()) {
    const body = goldenBytes(p, root)
    // Length-prefixed, so the field boundary cannot be forged from inside a value. Without it,
    // {A: "c1\0pkg/__golden__/B\0c2"} and {A: "c1", B: "c2"} hash identically, and a human
    // approving one file could be approving a two-file set.
    h.update(`${Buffer.byteLength(p, 'utf8')}:${p}\0${body.length}:`, 'utf8')
    h.update(body)
    h.update('\0', 'utf8')
  }
  return 'sha256:' + h.digest('hex')
}

/** The bytes git would actually commit for `path` — the staged blob, not the file on disk.
 *
 * These are not the same thing, and the difference was a hole exactly as bad as the one this
 * whole mechanism replaced. `git add` a golden, then rewrite the working copy: the human reads
 * the worktree, approves the worktree's digest, and git commits the index. The signature covers
 * bytes that are not the bytes in the commit — the same shape as a trailer the agent types,
 * one layer down.
 *
 * Falls back to the worktree only when the path is not staged at all, which is how
 * `approve-golden` sees files a human has not yet `git add`ed. */
function goldenBytes(path, root = ROOT) {
  const r = spawnSync('git', ['show', `:${path}`], {
    cwd: root,
    encoding: 'buffer',
    maxBuffer: 256 * 1024 * 1024,
  })
  if (!r.error && r.status === 0 && Buffer.isBuffer(r.stdout)) return r.stdout
  const full = join(root, path)
  return existsSync(full) ? readFileSync(full) : Buffer.from('<deleted>', 'utf8')
}

function parseGoldenApproval(path = GOLDEN_APPROVED) {
  if (!existsSync(path)) return null
  const out = {}
  for (const line of read(path).split('\n')) {
    const m = line.match(/^(goldens|files|approved|by):\s*(.+)$/)
    if (m) out[m[1]] = m[2].trim()
  }
  return out.goldens ? out : null
}

/** Paths whose staged blob differs from the file on disk.
 *
 * You read the working tree; git commits the index. While those disagree no signature can mean
 * anything: approve what you read and the commit carries something else; approve what is staged
 * and you signed bytes you never saw. Refusing is the only honest answer. This is the typed
 * trailer's failure one layer down, and it must not be allowed to reappear here. */
function stagedWorktreeSkew(paths, root = ROOT) {
  const skewed = []
  for (const p of paths) {
    const r = spawnSync('git', ['show', `:${p}`], {
      cwd: root,
      encoding: 'buffer',
      maxBuffer: 256 * 1024 * 1024,
    })
    if (r.error || r.status !== 0 || !Buffer.isBuffer(r.stdout)) continue // not staged at all
    const full = join(root, p)
    const onDisk = existsSync(full) ? readFileSync(full) : Buffer.alloc(0)
    if (!r.stdout.equals(onDisk)) skewed.push(p)
  }
  return skewed
}

/** Record that a human read this exact golden output. Deliberately a separate command from the
 * commit: the loop can be told never to run it, and `scanLogForGoldenInvocation` halts the
 * iteration that tries. */
function approveGolden(by) {
  const pending = specGoldens()
  if (pending.length === 0) {
    throw new Refusal(
      'No golden files are pending, so there is nothing to approve.',
      'Run this when a build has left golden changes in the working tree.',
    )
  }
  const skew = stagedWorktreeSkew(pending)
  if (skew.length > 0) {
    throw new Refusal(
      `${skew.length} golden file(s) are staged with different content than the file on disk:\n` +
        skew.map((p) => `          ${p}`).join('\n'),
      'You would be reading one version and signing another. Reconcile them first:\n' +
        '          git add <path>          keep what is on disk\n' +
        '          git checkout -- <path>  keep what is staged',
    )
  }
  const goldens = goldenContentHash(pending)
  const body =
    `goldens:  ${goldens}\n` +
    `files:    ${pending.length}\n` +
    `approved: ${new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')}\n` +
    `by:       ${by}\n`
  writeFileSync(GOLDEN_APPROVED, body, 'utf8')
  return { written: '.ralph/GOLDEN_APPROVED', files: pending, goldens, by }
}

function goldenCheck(opts) {
  const { log, files, message } = opts || {}
  if (log && existsSync(log)) {
    const offenders = scanLogForGoldenInvocation(log)
    if (offenders.length) {
      const first = offenders[0]
      const excerpt = first.text.length > 200 ? first.text.slice(0, 200) + ' ...' : first.text
      if (first.kind === 'self-approval') {
        throw new Refusal(
          `The iteration wrote its own golden approval:\n          ${excerpt}`,
          `standards/shared/testing.md#R6 — "${GOLDEN_TRAILER}" is a human's signature. An\n` +
            '        agent that can type it has reduced the golden gate to a string it controls,\n' +
            '        which is no gate at all. Approve out of band instead:\n' +
            '          node ralph/gate.mjs approve-golden --by "<your name>"',
        )
      }
      throw new Refusal(
        `The iteration ran a command containing --accept-golden: ${excerpt}`,
        'standards/shared/testing.md#R6 — golden files are the verification gate. An agent\n' +
          '        that can regenerate them will "fix" failures by accepting new output, which\n' +
          '        looks exactly like progress and verifies nothing. Golden updates are a human action.',
      )
    }
  }
  if (files && existsSync(files)) {
    const touched = read(files)
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .filter((f) => f.includes('__golden__/'))
    if (touched.length) {
      // While a spec is mid-flight, golden commits land without a trailer. The review is not
      // waived — it is batched to the end of the spec, where `gate build` and the driver both
      // refuse to call the spec done until a human has read the cumulative delta. Blocking each
      // commit meant an interrupt per phase for a corpus whose digest is cumulative anyway, and
      // nothing has left this repository in the meantime.
      // `inFlight` is overridable so the standards harness (testing-R6) can prove the
      // enforcement path without depending on whether a spec happens to be running in the
      // live repository — a fixture whose result changes with the loop's state proves nothing.
      const inFlight = opts.inFlight !== undefined ? opts.inFlight : specInFlight()
      if (opts.requireApproval !== false && inFlight) {
        return { clean: true, trailer: GOLDEN_TRAILER, deferred: touched.length }
      }
      const msg = message && existsSync(message) ? read(message) : ''
      if (!msg.includes(GOLDEN_TRAILER)) {
        throw new Refusal(
          `Commit touches ${touched.length} golden file(s) without the ${GOLDEN_TRAILER} trailer.`,
          `Golden updates require a human. Add "${GOLDEN_TRAILER} <name>" to the commit\n` +
            '        message, or revert the golden changes. Files:\n          ' +
            touched.join('\n          '),
        )
      }
      // The trailer alone proves nothing — it is text in a file the committer wrote. Bind it to
      // the bytes it claims to approve: `approve-golden` records a digest of the golden contents
      // a human actually read, and the commit must match that digest. Now the signature covers
      // specific content, and re-running the emitter after approving invalidates it.
      // `root` and `approval` are overridable so the standards harness (testing-R6) can
      // prove this against a temp tree instead of writing a real approval into the repo.
      // Layer 3 (tools/golden-ci.mjs) audits commits already in history, where a working-tree
      // approval record cannot exist; it proves the same property a different way, by refusing
      // any golden commit an agent co-authored. Everywhere else -- the commit-msg hook, the
      // loop -- the digest binding is what makes the trailer mean something.
      if (opts.requireApproval === false) return { clean: true, trailer: GOLDEN_TRAILER }
      const approval = parseGoldenApproval(opts.approval)
      const want = goldenContentHash(touched, opts.root)
      if (!approval) {
        throw new Refusal(
          `Commit carries the ${GOLDEN_TRAILER} trailer, but no golden approval is on record.`,
          'The trailer is a claim; .ralph/GOLDEN_APPROVED is the evidence. Read the digest,\n' +
            '        then:\n          node ralph/gate.mjs approve-golden --by "<your name>"',
        )
      }
      if (approval.goldens !== want) {
        throw new Refusal(
          'The golden files changed after they were approved. The approval on record covers\n' +
            `        different content (approved ${approval.goldens.slice(0, 19)}…, staged ${want.slice(0, 19)}…).`,
          'Re-read the digest and re-approve, or restore the approved output:\n' +
            '          node ralph/gate.mjs approve-golden --by "<your name>"',
        )
      }
    }
  }
  return { clean: true, trailer: GOLDEN_TRAILER }
}

// testing.md#R8
/** The surfaces where "does this follow the rules" is the wrong question.
 *
 * An enumerated spec list cannot answer this, and R8's did not: it said "not required" for 010
 * and 011, which returned nine and five findings when the pass was run anyway, and it said the
 * same for 012 — whose phase 2 shipped a forged golden approval, because the golden gate was
 * itself a security surface that no list of *domain* specs would ever have named. A spec number
 * is a label. What a diff touches is a fact. */
/** test-strategy.md#R20 — the closed set of risk properties a spec declares.
 *
 * `raises` names the surface a `yes` answer implies. A declaration may only *raise* a requirement:
 * what a diff touches is a fact, what a spec claims is a claim, and a spec asserting it changes no
 * authorization does not exempt a diff that changes authorization. It earns a contradiction instead.
 *
 * Properties with no `raises` are recorded rather than enforced — the judgment is visible and
 * auditable, and they wire up as the machinery that would read them ships. Saying which is which
 * out loud beats implying that all seven are load-bearing when three are. */
const RISK_PROPERTIES = [
  { key: 'authorization', label: 'Changes an authorization decision', raises: 'authorization' },
  { key: 'data-loss', label: 'Can lose or corrupt data', raises: null },
  { key: 'tenant-boundary', label: 'Crosses the tenant boundary', raises: 'tenancy and row-level security' },
  { key: 'loop-control', label: 'Touches a control the loop relies on', raises: 'the loop decision gate' },
  { key: 'reversible', label: 'Reversible', raises: null, invert: true },
  { key: 'blast-radius', label: 'Blast radius', raises: null, values: ['one tenant', 'all tenants'] },
  { key: 'regulated', label: 'Touches a regulated record', raises: null },
]

/** Parse a spec's `## Risk` table. Returns null when the section is absent, which is itself the
 * finding — an all-`no` section means considered and cleared; a missing one means never asked. */
function parseRisk(specPath) {
  if (!existsSync(specPath)) return null
  const text = read(specPath)
  const start = text.search(/^##\s+Risk\s*$/m)
  if (start < 0) return null
  const rest = text.slice(start + 1)
  const end = rest.search(/^##\s+/m)
  const body = end < 0 ? rest : rest.slice(0, end)

  const out = {}
  for (const prop of RISK_PROPERTIES) {
    // "| Changes an authorization decision | no |" — tolerant of emphasis and spacing, because a
    // guard that fails on a bold answer is a guard someone edits the spec to appease.
    const re = new RegExp(`^\\|\\s*${prop.label.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')}\\s*\\|([^|]*)\\|`, 'im')
    const m = body.match(re)
    if (!m) continue
    const answer = m[1].replace(/[*_`]/g, '').trim().toLowerCase()
    out[prop.key] = answer
  }
  return Object.keys(out).length ? out : null
}

const SECURITY_SURFACES = [
  { re: /^packages\/authz\//, why: 'authorization' },
  { re: /^packages\/identity\//, why: 'identity and sessions' },
  { re: /^packages\/data\//, why: 'tenancy and row-level security' },
  { re: /^packages\/kernel\/src\/adapters\//, why: 'cloud credentials' },
  // The harness's own gates. Today's lesson: a control an agent can satisfy by typing a string
  // is a broken control, and nothing in a domain-spec list would have flagged the file holding
  // it. Anything that decides what the loop may do is in scope for an adversarial reading.
  { re: /^ralph\/gate\.mjs$/, why: 'the loop decision gate' },
  { re: /^tools\/golden-(ci|check|gate)/, why: 'the golden verification gate' },
  { re: /^\.githooks\//, why: 'commit-time enforcement' },
  { re: /\.zed$/, why: 'SpiceDB schema' },
  { re: /migrations?\//, why: 'schema migrations' },
  { re: /(^|\/)[^/]*(auth|permission|credential|secret|token|tenant)[^/]*\.(ts|mjs|sql)$/i, why: 'named for an authorization or secret concern' },
]

function securitySurfaces(files) {
  const hits = new Map()
  for (const f of files) {
    const path = f.replace(/\\/g, '/').trim()
    if (!path) continue
    for (const s of SECURITY_SURFACES) {
      if (s.re.test(path) && !hits.has(s.why)) hits.set(s.why, path)
    }
  }
  return [...hits].map(([why, example]) => ({ why, example }))
}

/** The commit SHAs the implementation plan records against completed phases — the spec's own
 * progress log, which is where its diff is already written down. */
function planCommits(planPath) {
  const p = planPath || PLAN
  if (!existsSync(p)) return []
  const out = []
  for (const m of read(p).matchAll(/\(commit\s+([0-9a-f]{7,40})\)/gi)) out.push(m[1])
  return out
}

function changedFiles(range) {
  const r = spawnSync('git', ['diff', '--name-only', range], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  })
  if (r.error) throw new Refusal(`git diff failed: ${r.error.message}`, GUARD_BLIND_HINT)
  if (r.status !== 0 || typeof r.stdout !== 'string') return []
  return r.stdout.split('\n').filter(Boolean)
}

/** The files *this spec's own commits* changed, by the repo's commit-subject convention
 * (`spec NNN ...`, per ralph/CONVENTIONS.md).
 *
 * A time window is not a diff. `<anchor>..HEAD` sweeps in every commit that happened while the
 * spec was open, including unrelated work — and spec 012 deadlocked on exactly that: it is a
 * test-fixture spec touching no isolation surface whatsoever, but the harness was rewritten
 * while it was open, so `ralph/gate.mjs` landed inside its range and `security-pass` demanded an
 * adversarial pass on someone else's commits. The build agent then, correctly, would neither
 * certify a gate it had found bugs in nor edit the gate that was judging it, and the spec could
 * not close. A control that fires on work its subject did not do is a false positive, and false
 * positives are how controls get switched off.
 *
 * Returns null when no commit claims the spec, so the caller falls back to the whole range —
 * the safer answer when attribution is unavailable. */
function specChangedFiles(number, range) {
  const r = spawnSync('git', ['log', '--format=%H %s', range], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  })
  if (r.status !== 0 || typeof r.stdout !== 'string') return null
  const shas = []
  for (const line of r.stdout.split('\n')) {
    const m = line.match(/^([0-9a-f]{7,40})\s+(.*)$/)
    if (m && new RegExp(`^spec\\s+0*${Number(number)}\\b`, 'i').test(m[2])) shas.push(m[1])
  }
  if (shas.length === 0) return null
  const files = new Set()
  for (const sha of shas) {
    const d = spawnSync('git', ['diff-tree', '--no-commit-id', '--name-only', '-r', '--root', sha], {
      cwd: ROOT,
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
    })
    if (d.status === 0 && typeof d.stdout === 'string') {
      for (const f of d.stdout.split('\n')) if (f) files.add(f)
    }
  }
  return [...files]
}

/** Record that a person ran the adversarial pass and resolved what it found.
 *
 * R8 said a pass was "required before the PR is approved" and gave no way to say one happened.
 * That is not a gate, it is a dead end — and it produced a literal one: a spec whose exit gate
 * fixes findings *in the gate* can never close, because the fix puts the gate inside the spec's
 * own diff, and the build agent will not (correctly) certify its own edit to the boundary
 * judging it. The pass has to be recordable or the requirement is unsatisfiable. */
/** Every security-surface file in the repository, and a digest of their contents.
 *
 * An adversarial pass is evidence about *the code it read*, not about a point in history. Binding
 * the record to HEAD made it stale the instant the exit gate committed anything — including the
 * commit that recorded the pass — so the requirement re-opened on work it had already cleared,
 * and the exit gate could never converge. Bound to surface content, a pass stands until one of
 * the files it was about actually changes. */
function securitySurfaceDigest() {
  const r = spawnSync('git', ['ls-files', '-z'], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  })
  if (r.status !== 0 || typeof r.stdout !== 'string') return { digest: null, files: [] }
  const files = r.stdout
    .split('\0')
    .filter(Boolean)
    .filter((f) => SECURITY_SURFACES.some((s) => s.re.test(f)))
    .sort(byPath)
  const h = createHash('sha256')
  for (const f of files) {
    const full = join(ROOT, f)
    const body = existsSync(full) ? readFileSync(full) : Buffer.from('<gone>', 'utf8')
    h.update(`${Buffer.byteLength(f, 'utf8')}:${f}\0${body.length}:`, 'utf8')
    h.update(body)
  }
  return { digest: 'sha256:' + h.digest('hex'), files }
}

function recordAdversarialPass(specPath, by, note) {
  const { digest, files } = securitySurfaceDigest()
  const body =
    `spec:     ${specPath.replace(/\\/g, '/')}\n` +
    `head:     ${headSha() || 'unknown'}\n` +
    `surfaces: ${digest || 'unknown'}\n` +
    `files:    ${files.length}\n` +
    `recorded: ${new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')}\n` +
    `by:       ${by}\n` +
    (note ? `note:     ${note}\n` : '')
  writeFileSync(ADVERSARIAL_PASS, body, 'utf8')
  return { written: '.ralph/ADVERSARIAL_PASS', spec: specPath, surfaces: digest, files, by, note: note || null }
}

function parseAdversarialPass() {
  if (!existsSync(ADVERSARIAL_PASS)) return null
  const out = {}
  for (const line of read(ADVERSARIAL_PASS).split('\n')) {
    const m = line.match(/^(spec|head|surfaces|files|recorded|by|note):\s*(.+)$/)
    if (m) out[m[1]] = m[2].trim()
  }
  return out.spec && (out.surfaces || out.head) ? out : null
}

function securityPass(specPath, opts = {}) {
  const resolved = resolveRegime(specPath)

  // A recorded pass satisfies the requirement for as long as the code it read is unchanged.
  //
  // The first version bound it to HEAD, which made it stale the instant the exit gate committed
  // anything — including the commit that recorded the pass itself. The requirement re-opened on
  // work it had already cleared and the gate could never converge. A pass is evidence about the
  // files it reviewed, so that is what it is bound to; touch a security surface and it re-opens,
  // which is the property actually wanted.
  const recorded = parseAdversarialPass()
  if (recorded && recorded.spec.replace(/\\/g, '/') === specPath.replace(/\\/g, '/')) {
    const now = securitySurfaceDigest().digest
    if (recorded.surfaces && now && recorded.surfaces === now) {
      return {
        required: false,
        satisfied: true,
        by: recorded.by || null,
        reason:
          `an adversarial pass is recorded by ${recorded.by || 'unknown'}, and no security ` +
          'surface has changed since',
      }
    }
  }
  if (SECURITY_SPECS.has(resolved.number)) {
    return {
      required: true,
      reason: `spec ${resolved.number} is named in standards/shared/testing.md#R8`,
    }
  }
  const front = existsSync(specPath) ? read(specPath) : ''
  if (/\|\s*\*\*Adversarial pass\*\*\s*\|\s*required\s*\|/i.test(front)) {
    return { required: true, reason: 'the spec front table requests an adversarial pass' }
  }

  // What the spec says about itself (test-strategy.md#R20). A declared risk raises the
  // requirement; it can never lower one, so this only ever adds.
  const risk = parseRisk(specPath)
  const declared = RISK_PROPERTIES.filter((p) => p.raises && risk && risk[p.key] === 'yes')
  if (declared.length) {
    return {
      required: true,
      declared: declared.map((p) => p.key),
      reason:
        `the spec declares ${declared.length} risk propert${declared.length === 1 ? 'y' : 'ies'}: ` +
        declared.map((p) => `${p.label.toLowerCase()}`).join('; '),
    }
  }

  // Then the diff, which is the half a list cannot cover — but *this spec's* diff, not every
  // commit that happened while it was open.
  const anchor = goldenRangeStart().rev
  const commits = planCommits()
  const range = opts.range || anchor ? `${anchor || `${commits[0]}~1`}..HEAD` : null
  if (range) {
    const own = specChangedFiles(resolved.number, opts.range || range)
    const attributed = own !== null
    const surfaces = securitySurfaces(own ?? changedFiles(opts.range || range))
    if (surfaces.length) {
      // A declared `no` the diff disproves. This is the whole reason R20 uses properties rather
      // than a band: nobody can dispute "medium", but "changes an authorization decision: no" is
      // contradicted the moment the diff touches the authorization package. Reported alongside the
      // requirement rather than instead of it — the answer was already going to be `required`;
      // what is added is that the spec's own account of itself is wrong.
      const touched = new Set(surfaces.map((s) => s.why))
      const contradictions = RISK_PROPERTIES.filter(
        (p) => p.raises && touched.has(p.raises) && risk && risk[p.key] === 'no',
      ).map((p) => ({ property: p.key, declared: 'no', surface: p.raises }))

      return {
        required: true,
        range,
        attributed,
        surfaces,
        ...(contradictions.length ? { contradictions } : {}),
        reason:
          `this spec's own commits touch ${surfaces.length} security surface` +
          `${surfaces.length === 1 ? '' : 's'}: ` +
          surfaces.map((s) => `${s.why} (${s.example})`).join('; ') +
          (contradictions.length
            ? ` — and the spec declares "no" for ${contradictions
                .map((c) => c.property)
                .join(', ')}, which the diff contradicts`
            : ''),
      }
    }
    if (attributed) {
      return {
        required: false,
        range,
        attributed,
        surfaces: [],
        reason:
          `this spec's own commits touch no security surface (other commits in ${range} were ` +
          'made by other work and are not this spec to answer for)',
      }
    }
  }
  return {
    required: false,
    range,
    surfaces: [],
    reason: range
      ? `not in the R8 list, not requested, and ${range} touches no security surface`
      : 'not in the R8 list and not requested by the spec',
  }
}

// ---------------------------------------------------------------- usage

// Center parses the stream-json result event twice — ConvertFrom-Json and jq. Node is
// already a hard requirement here and jq is not installed, so both drivers call this.
// A parse failure still appends a row with zeroed tokens: the log is an audit trail,
// never load-bearing for the build.
/** The per-iteration record: what the agent says it did, and what git says happened.
 *
 * `USAGE_LOG.md` answers "what did this cost". This answers "did anything happen, and what" —
 * the question that went unanswered for ninety iterations across three runs of spec 012, where
 * every row read `0 tokens` and nothing said `HEAD did not move`. A run that produces no commits
 * and no explanation is indistinguishable from a slow one until someone reads the transcript by
 * hand.
 *
 * The split matters. The **agent** supplies the prose — what it did, what resulted, what is next
 * — because only it knows. **git** supplies the outcome, because the agent's account of whether
 * it committed is a claim and `rev-parse` is a fact. When the two disagree the record says so;
 * that discrepancy is the single most useful line this file can carry. */
/** Architecture decision records. Numbers are allocated, never chosen.
 *
 * Center's corpus has seven duplicate numbers -- 006, 007, 008, 009, 010, 012 and 029 each used
 * twice -- because two people each picked "the next one" from a directory listing at the same
 * time. A number that two records share stops being an address, and every cross-reference to it
 * becomes ambiguous after the fact, when fixing it means rewriting the references too.
 *
 * `adr-next` reads the directory and answers; `adr-check` fails if two records ever share a
 * number. The allocator is a convenience and the check is the guarantee. */
const DECISIONS = join(ROOT, 'docs', 'decisions')

function adrNumbers() {
  if (!existsSync(DECISIONS)) return []
  const out = []
  const r = spawnSync('git', ['ls-files', 'docs/decisions'], { cwd: ROOT, encoding: 'utf8' })
  const listed =
    r.status === 0 && typeof r.stdout === 'string' && r.stdout.trim()
      ? r.stdout.split('\n').filter(Boolean).map((f) => basename(f))
      : readdirSync(DECISIONS)
  for (const f of listed) {
    const m = basename(f).match(/^ADR-(\d{3})-(.+)\s*\.md$/)
    if (m) out.push({ number: m[1], slug: m[2], file: basename(f) })
  }
  return out.sort((a, b) => (a.file < b.file ? -1 : 1))
}

function adrCheck() {
  const seen = new Map()
  const dupes = []
  for (const a of adrNumbers()) {
    if (a.number === '000') continue
    const prior = seen.get(a.number)
    if (prior) dupes.push({ number: a.number, files: [prior, a.file] })
    else seen.set(a.number, a.file)
  }
  if (dupes.length) {
    throw new Refusal(
      `${dupes.length} ADR number(s) are used twice:\n` +
        dupes.map((d) => `          ADR-${d.number}: ${d.files.join(' and ')}`).join('\n'),
      'A number two records share is not an address. Renumber the later one before anything\n' +
        '        cites it, and allocate with `gate.mjs adr-next` rather than reading the directory.',
    )
  }
  return { clean: true, count: seen.size }
}

function adrNext() {
  const nums = adrNumbers()
    .map((a) => Number(a.number))
    .filter((n) => Number.isFinite(n) && n > 0)
  const next = (nums.length ? Math.max(...nums) : 0) + 1
  return { next: String(next).padStart(3, '0'), existing: nums.length }
}

/** Archive the current plan under the spec it belongs to, before a new one replaces it.
 *
 * Plans are history: they record how a spec was decomposed, which phase order was chosen, and
 * what each phase's acceptance was. Overwriting one file loses all of that the moment the next
 * spec is planned. Center keeps twenty of them and it is plainly the better call.
 *
 * The active file stays `IMPLEMENTATION_PLAN.md` — every prompt, driver and test references it,
 * and moving that is churn for no gain. Archiving on *replacement* gets the history at the cost
 * of one file copy. */
function archivePlan() {
  if (!existsSync(PLAN)) return { archived: null, reason: 'no plan to archive' }
  const text = read(PLAN)
  const m = text.match(/^\s*`?(specs\/(\d{3})-[a-z0-9-]+)\.md`?\s*$/m)
  const slug = m ? `${m[2]}-${m[1].replace(/^specs\/\d{3}-/, '')}` : null
  if (!slug) return { archived: null, reason: 'the plan names no spec' }

  const dir = join(STATE, 'plans')
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const dest = join(dir, `${slug}.md`)
  writeFileSync(dest, text, 'utf8')
  return { archived: `.ralph/plans/${slug}.md`, reason: null }
}

function iterationRecord(opts) {
  const { log, statusPath, headBefore } = opts
  const headAfter = headSha()
  const moved = !!(headBefore && headAfter && headBefore !== headAfter)

  let claimed = {}
  if (statusPath && existsSync(statusPath)) {
    try {
      claimed = JSON.parse(read(statusPath)) || {}
    } catch {
      claimed = { note: 'ITERATION_STATUS.json was not valid JSON' }
    }
  }

  const promise = log && existsSync(log) ? scanLogForPromise(log) : null
  const blocked = promise && /^BLOCKED\b/i.test(promise)

  // Outcome is derived, never taken from the agent. It may say "committed"; only git decides.
  const outcome = blocked ? 'blocked' : moved ? 'committed' : promise ? 'complete' : 'no-commit'

  const commits = []
  if (moved) {
    const r = spawnSync('git', ['log', '--oneline', `${headBefore}..${headAfter}`], {
      cwd: ROOT,
      encoding: 'utf8',
    })
    if (r.status === 0 && typeof r.stdout === 'string') {
      for (const l of r.stdout.split('\n')) if (l.trim()) commits.push(l.trim())
    }
  }

  const discrepancy =
    claimed.outcome && claimed.outcome !== outcome
      ? `the iteration reported "${claimed.outcome}"; git says "${outcome}"`
      : null

  return {
    outcome,
    moved,
    headBefore: headBefore || null,
    headAfter: headAfter || null,
    commits,
    promise,
    discrepancy,
    spec: claimed.spec || null,
    phase: claimed.phase || null,
    did: claimed.did || null,
    result: claimed.result || null,
    next: claimed.next || null,
  }
}

/** One markdown block per iteration, appended. Prose, because it is read by a person trying to
 * work out why a run went the way it did. */
function renderIterationEntry(rec, meta) {
  const when = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
  const head = [`## ${when} | ${meta.mode || '?'} | ${rec.spec || 'unknown spec'}`]
  if (rec.phase) head.push(` | ${rec.phase}`)
  const lines = [head.join('')]

  const movedText = rec.moved
    ? `HEAD ${rec.headBefore.slice(0, 7)} -> ${rec.headAfter.slice(0, 7)}`
    : 'HEAD did not move'
  lines.push(`- **outcome:** ${rec.outcome}  (${movedText})`)
  if (rec.discrepancy) lines.push(`- **DISCREPANCY:** ${rec.discrepancy}`)
  if (rec.did) lines.push(`- **did:** ${rec.did}`)
  if (rec.result) lines.push(`- **result:** ${rec.result}`)
  if (rec.next) lines.push(`- **next:** ${rec.next}`)
  if (rec.promise) lines.push(`- **promise:** ${rec.promise}`)
  for (const c of rec.commits) lines.push(`- **commit:** ${c}`)
  lines.push(
    `- **meta:** iter ${meta.iteration || '?'} | ${meta.model || '?'} | ` +
      `${Math.round(Number(meta.durationMs || 0) / 1000)}s`,
  )
  return lines.join('\n') + '\n'
}

function usage(logPath, meta) {
  const m = meta || {}
  let inTok = 0
  let outTok = 0
  let cost = 0
  let ok = false
  try {
    for (const line of read(logPath).split('\n')) {
      const t = line.trim()
      if (!t.startsWith('{')) continue
      let ev
      try {
        ev = JSON.parse(t)
      } catch {
        continue
      }
      if (ev.type !== 'result') continue
      const u = ev.usage || {}
      inTok = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0)
      outTok = u.output_tokens || 0
      cost = ev.total_cost_usd || 0
      ok = true
    }
  } catch {
    // zeroed row below
  }
  const stamp = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
  const secs = (Number(m.durationMs || 0) / 1000).toFixed(0)
  const costCell = cost ? '$' + Number(cost).toFixed(4) : '—'
  const row = `| ${stamp} | ${m.iteration || '?'} | ${m.mode || '?'} | ${m.model || '?'} | ${inTok} | ${outTok} | ${costCell} | ${secs}s |`
  return { row, parsed: ok }
}

// ---------------------------------------------------------------- status

function status() {
  const activeSpec = existsSync(ACTIVE_SPEC) ? read(ACTIVE_SPEC).trim() : null
  const out = {
    activeSpec,
    regime: null,
    plan: { exists: existsSync(PLAN), phases: 0, done: 0, next: null },
    approval: { state: 'missing' },
    security: null,
    goldenTrailer: GOLDEN_TRAILER,
    notes: [],
  }
  if (!activeSpec) {
    out.notes.push('No ACTIVE_SPEC. Run: loop plan 1 specs/NNN-title.md')
    return out
  }
  if (!existsSync(activeSpec)) {
    out.notes.push(`ACTIVE_SPEC points at a missing file: ${activeSpec}`)
    return out
  }
  try {
    out.regime = resolveRegime(activeSpec).regime
    out.security = securityPass(activeSpec)
  } catch (e) {
    out.notes.push(e instanceof Refusal ? e.reason : String((e && e.message) || e))
  }
  if (out.plan.exists) {
    const text = read(PLAN)
    const phaseLines = text.split('\n').filter((l) => /^\s*-\s\[[ xX]\]/.test(l))
    out.plan.phases = phaseLines.length
    out.plan.done = phaseLines.filter((l) => /\[[xX]\]/.test(l)).length
    const nextLine = phaseLines.find((l) => /\[\s\]/.test(l))
    out.plan.next = nextLine ? nextLine.replace(/^\s*-\s\[\s\]\s*/, '').trim() : null
    try {
      out.approval = checkApproval(activeSpec)
    } catch {
      // leave missing
    }
  }
  if (out.regime && out.regime !== 'AUTO' && out.approval.state !== 'valid' && out.plan.exists) {
    out.notes.push(`${out.regime} spec with an unapproved plan — build will refuse.`)
  }
  return out
}

function renderStatus(s) {
  const L = []
  L.push('Ralph status')
  L.push(`  active spec   ${s.activeSpec || '(none)'}`)
  L.push(`  regime        ${s.regime || '(unresolved)'}`)
  L.push(`  plan          ${s.plan.exists ? `${s.plan.done}/${s.plan.phases} phases complete` : '(none)'}`)
  if (s.plan.next) L.push(`  next          ${s.plan.next}`)
  L.push(`  approval      ${s.approval.state}${s.approval.by ? ` (by ${s.approval.by})` : ''}`)
  if (s.security) L.push(`  adversarial   ${s.security.required ? 'REQUIRED' : 'not required'}`)
  for (const n of s.notes) L.push(`  note          ${n}`)
  return L.join('\n')
}

// ---------------------------------------------------------------- cli

function flag(argv, name) {
  const i = argv.indexOf(name)
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null
}

const USAGE_TEXT =
  'ralph gate — loop decision logic\n\n' +
  'commands:\n' +
  '  status                            everything `loop status` renders\n' +
  '  regime <spec>                     resolve HAND | GATED | AUTO\n' +
  '  gate <mode> <spec>                allow or refuse this mode for this spec\n\n' +
  '  plan-hash [plan]                  normalized plan-shape digest\n' +
  '  approve <spec> --by "<name>" [--at <sha>]\n' +
  '                                    approve the plan; --at anchors the golden range\n' +
  '  check-approval <spec>             valid | stale | spec-mismatch | missing\n\n' +
  '  golden-review                     clean | deferred | required (alias: golden-pending)\n' +
  '  approve-golden --by "<name>"      record that a human read this golden output\n' +
  '  golden-check [--log F] [--files F] [--message F]\n\n' +
  '  security-pass <spec> [--range R]  is an adversarial pass required\n' +
  '  security-pass <spec> --record --by "<name>" [--note "<text>"]\n' +
  '                                    record that one was run\n\n' +
  '  jira [spec]                       Jira policy for this spec (exit 2 if it blocks)\n' +
  '  archive-plan                      copy the current plan to .ralph/plans/<spec>.md\n' +
  '  adr-next                          the next free ADR number\n' +
  '  adr-check                         refuse if two ADRs share a number\n' +
  '  iteration --log F --head-before <sha> [--status F]\n' +
  '                                    append one ITERATION_LOG entry\n' +
  '  promise --log F                   the completion tag, if one was emitted\n' +
  '  usage --log F [--iteration N] [--mode M] [--model X] [--ms N]\n\n' +
  'exit: 0 allow/clean · 1 usage or internal error · 2 refuse/guard violation\n'

function main(argv) {
  const json = argv.includes('--json')
  const args = argv.filter((a) => a !== '--json')
  const cmd = args[0]
  const rest = args.slice(1)
  const emit = (obj, text) => {
    if (json) process.stdout.write(JSON.stringify(obj, null, 2) + '\n')
    else if (text) process.stdout.write(text + '\n')
  }

  switch (cmd) {
    case 'regime': {
      if (!rest[0]) throw new Error('usage: gate.mjs regime <specPath>')
      const r = resolveRegime(rest[0])
      emit(r, r.regime)
      return 0
    }
    case 'gate': {
      if (!rest[1]) throw new Error('usage: gate.mjs gate <mode> <specPath>')
      const r = gate(rest[0], rest[1])
      emit(r, `allow (${r.regime || 'n/a'})${r.clampIterations ? ` clamp=${r.clampIterations}` : ''}`)
      return 0
    }
    case 'plan-hash': {
      const r = { hash: planHash(rest[0]) }
      emit(r, r.hash)
      return 0
    }
    case 'approve': {
      if (!rest[0]) {
        throw new Error('usage: gate.mjs approve <specPath> --by "<name>" [--at <sha>]')
      }
      const by = flag(rest, '--by') || process.env.RALPH_APPROVER || 'unknown'
      const r = approve(rest[0], by, flag(rest, '--at'))
      emit(r, `Approved ${r.spec}\n  shape ${r.shape}\n  at    ${r.at}\n  by    ${r.by}`)
      return 0
    }
    case 'approve-golden': {
      const by = flag(rest, '--by') || process.env.RALPH_APPROVER || null
      if (!by) throw new Error('usage: gate.mjs approve-golden --by "<name>"')
      const r = approveGolden(by)
      emit(
        r,
        `Approved ${r.files.length} golden file(s)\n  ` +
          r.files.join('\n  ') +
          `\n  digest ${r.goldens}\n  by     ${r.by}`,
      )
      return 0
    }
    case 'check-approval': {
      if (!rest[0]) throw new Error('usage: gate.mjs check-approval <specPath>')
      const r = checkApproval(rest[0])
      emit(r, r.state)
      return r.state === 'valid' ? 0 : 2
    }
    case 'golden-pending':
    case 'golden-review': {
      const review = goldenReviewState()
      const body = [`${review.state} - ${review.reason}`, ...review.files.map((f) => `  ${f}`)]
      emit(review, body.join('\n'))
      return review.state === 'required' ? 2 : 0
    }

    case 'promise': {
      const log = flag(rest, '--log')
      if (!log) throw new Error('usage: gate.mjs promise --log <file>')
      const promise = existsSync(log) ? scanLogForPromise(log) : null
      emit({ promise }, promise || '')
      return 0
    }
    case 'golden-check': {
      const r = goldenCheck({
        log: flag(rest, '--log'),
        files: flag(rest, '--files'),
        message: flag(rest, '--message'),
      })
      emit(r, 'golden: clean')
      return 0
    }
    case 'jira': {
      const policy = jiraPolicy(rest[0] || null)
      const lines = [policy.enabled ? 'enabled' : 'disabled', `  ${policy.reason}`]
      if (policy.enabled && policy.ok) {
        lines.push(`  project   ${policy.project}`)
        lines.push(`  ticket    ${policy.ticket || '(none linked)'}`)
        lines.push(`  status    ${policy.mayWriteStatus ? 'may transition' : 'read-only'}`)
        lines.push(`  create    ${policy.mayCreateIssue ? 'yes (interactive /spec only)' : 'no'}`)
        lines.push(`  comments  ${policy.mayComment ? policy.commentOn.join(', ') : 'none'}`)
      }
      emit(policy, lines.join('\n'))
      return policy.ok ? 0 : 2
    }

    case 'security-pass': {
      if (!rest[0]) {
        throw new Error(
          'usage: gate.mjs security-pass <spec> [--range R] [--record --by "<name>" [--note "<t>"]]',
        )
      }
      if (rest.includes('--record')) {
        const who = flag(rest, '--by') || process.env.RALPH_APPROVER || null
        if (!who) throw new Error('usage: gate.mjs security-pass <spec> --record --by "<name>"')
        const rec = recordAdversarialPass(rest[0], who, flag(rest, '--note'))
        emit(rec, `Adversarial pass recorded for ${rec.head}\n  by ${rec.by}`)
        return 0
      }
      const r = securityPass(rest[0], { range: flag(rest, '--range') })
      emit(r, (r.required ? 'required' : 'not required') + ' - ' + r.reason)
      return 0
    }
    case 'archive-plan': {
      const r = archivePlan()
      emit(r, r.archived ? `archived to ${r.archived}` : `not archived: ${r.reason}`)
      return 0
    }

    case 'adr-next': {
      const r = adrNext()
      emit(r, r.next)
      return 0
    }

    case 'adr-check': {
      const r = adrCheck()
      emit(r, `adr: clean (${r.count} records)`)
      return 0
    }

    case 'iteration': {
      const rec = iterationRecord({
        log: flag(rest, '--log'),
        statusPath: flag(rest, '--status') || join(STATE, 'ITERATION_STATUS.json'),
        headBefore: flag(rest, '--head-before'),
      })
      const entry = renderIterationEntry(rec, {
        iteration: flag(rest, '--iteration'),
        mode: flag(rest, '--mode'),
        model: flag(rest, '--model'),
        durationMs: flag(rest, '--ms'),
      })
      const logFile = join(STATE, 'ITERATION_LOG.md')
      const header = '# Iteration Log\n\n'
      writeFileSync(logFile, (existsSync(logFile) ? read(logFile) : header) + entry + '\n', 'utf8')
      emit(rec, entry.trim())
      return 0
    }

    case 'usage': {
      const log = flag(rest, '--log')
      if (!log) throw new Error('usage: gate.mjs usage --log <file>')
      const r = usage(log, {
        iteration: flag(rest, '--iteration'),
        mode: flag(rest, '--mode'),
        model: flag(rest, '--model'),
        durationMs: flag(rest, '--ms'),
      })
      emit(r, r.row)
      return 0
    }
    case 'status': {
      const s = status()
      emit(s, renderStatus(s))
      return 0
    }
    default:
      process.stderr.write(USAGE_TEXT)
      return 1
  }
}

// Importable for tests; only runs the CLI when invoked directly.
if (process.argv[1] && process.argv[1].endsWith('gate.mjs')) {
  try {
    process.exit(main(process.argv.slice(2)))
  } catch (err) {
    if (err instanceof Refusal) {
      process.stderr.write(`[Ralph] REFUSED: ${err.reason}\n`)
      if (err.hint) process.stderr.write(`        ${err.hint}\n`)
      process.exit(2)
    }
    process.stderr.write(`[Ralph] ERROR: ${(err && err.message) || err}\n`)
    process.exit(1)
  }
}

export {
  resolveRegime,
  scanLogForPromise,
  pendingGoldens,
  goldenReviewState,
  specInFlight,
  specGoldens,
  approveGolden,
  stagedWorktreeSkew,
  goldenBytes,
  securitySurfaces,
  parseRisk,
  RISK_PROPERTIES,
  loadConfig,
  specTicket,
  jiraPolicy,
  iterationRecord,
  archivePlan,
  renderIterationEntry,
  adrNumbers,
  adrCheck,
  adrNext,
  planCommits,
  goldenContentHash,
  planShapeHash,
  gate,
  checkApproval,
  approve,
  goldenCheck,
  securityPass,
  usage,
  status,
  Refusal,
  GOLDEN_TRAILER,
}
