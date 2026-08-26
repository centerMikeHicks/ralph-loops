// Ralph gate test suite — node:test, zero dependencies.
//
// Runs today, with no node_modules: `node --test ralph/`
//
// Logic is asserted by importing gate.mjs's exported functions directly and calling them —
// no subprocess, no ~1.3s Windows spawn tax per call. A subprocess transport is kept for
// each *distinct exit code path* only: that 0/1/2 contract is what loop.ps1 and loop.sh
// actually consume, and it is only real through a process boundary. Everything else — regime
// resolution, the mode matrix, approval lifecycle, the golden guard, security-pass, status —
// is the same logic gate.mjs's CLI dispatches to, so calling it directly proves the same thing
// with 40 fewer spawns.
//
// gate.mjs derives ROADMAP / PLAN / APPROVED / ACTIVE_SPEC from `process.cwd()` once, at
// import time. Direct calls need that to be the fixture repo, so this file chdirs to it,
// once, before the dynamic import below — never mid-run, so there is nothing to leak between
// tests. The subprocess tests are unaffected: they pass `cwd: REPO` explicitly to spawnSync.

import { test, describe, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync, rmSync, mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const GATE = join(HERE, 'gate.mjs')
const FIX = join(HERE, '__fixtures__')
const REPO = join(FIX, 'repo')

process.chdir(REPO)
const {
  resolveRegime,
  gate,
  checkApproval,
  approve,
  goldenCheck,
  goldenContentHash,
  stagedWorktreeSkew,
  scanLogForPromise,
  pendingGoldens,
  securityPass,
  securitySurfaces,
  parseRisk,
  RISK_PROPERTIES,
  specTicket,
  planCommits,
  usage,
  status,
  planShapeHash,
  Refusal,
  GOLDEN_TRAILER,
} = await import('./gate.mjs')

const plan = (name) => readFileSync(join(FIX, 'plans', name), 'utf8')
const fixPath = (...p) => join(FIX, ...p)

/** Run the gate CLI as a subprocess inside the fixture repo. Only for exit-code contract tests. */
function cli(args, cwd = REPO) {
  const r = spawnSync(process.execPath, [GATE, ...args], { cwd, encoding: 'utf8' })
  return { code: r.status, stdout: r.stdout || '', stderr: r.stderr || '' }
}

function resetState() {
  const dir = join(REPO, '.ralph')
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
}

// Tests throughout this file call resetState() as setup, then write plans and approvals into
// the shared fixture repo — but nothing restores it afterward, so a full run leaves
// ralph/__fixtures__/repo/.ralph/ deleted-and-regenerated in the real git working tree: a
// missing tracked ACTIVE_SPEC plus stray untracked IMPLEMENTATION_PLAN.md / PLAN_APPROVED
// files. Restore the one committed baseline once, after every test in this file has run,
// however it ended — this is the same "leave the tree as you found it" property
// verify-selftest.mjs's finally blocks enforce for its own arms.
after(() => {
  resetState()
  writeFileSync(join(REPO, '.ralph', 'ACTIVE_SPEC'), 'specs/gone.md\n', 'utf8')
})

function seedPlan(which = 'base.md') {
  writeFileSync(join(REPO, '.ralph', 'IMPLEMENTATION_PLAN.md'), plan(which), 'utf8')
}

/** Calls `fn`, asserts it threw a Refusal, and returns it for `.reason` / `.hint` inspection. */
function throwsRefusal(fn) {
  try {
    fn()
  } catch (err) {
    assert.ok(err instanceof Refusal, `expected a Refusal, got ${err && err.constructor && err.constructor.name}`)
    return err
  }
  assert.fail('expected a Refusal to be thrown')
}

// ---------------------------------------------------------------- regime

describe('regime resolution', () => {
  test('resolves HAND, GATED, and AUTO from the roadmap', () => {
    assert.equal(resolveRegime('specs/900-fixture.md').regime, 'HAND')
    assert.equal(resolveRegime('specs/901-fixture.md').regime, 'GATED')
    assert.equal(resolveRegime('specs/902-fixture.md').regime, 'AUTO')
  })

  test('refuses when the spec has no roadmap row', () => {
    const err = throwsRefusal(() => resolveRegime('specs/903-fixture.md'))
    assert.match(err.reason, /no row in docs\/ROADMAP\.md/)
  })

  test('refuses when roadmap and spec disagree', () => {
    // 904: roadmap says GATED, the spec front table says AUTO.
    const err = throwsRefusal(() => resolveRegime('specs/904-fixture.md'))
    assert.match(err.reason, /Regime disagreement/)
    assert.match(err.reason, /GATED/)
    assert.match(err.reason, /AUTO/)
  })

  test('refuses a filename with no spec number', () => {
    const err = throwsRefusal(() => resolveRegime('specs/no-number.md'))
    assert.match(err.reason, /Cannot derive a spec number/)
  })

  test('resolution carries the full breakdown, not just the winning regime', () => {
    assert.deepEqual(resolveRegime('specs/901-fixture.md'), {
      number: '901',
      roadmapRegime: 'GATED',
      specRegime: 'GATED',
      regime: 'GATED',
    })
  })
})

// ---------------------------------------------------------------- the matrix

describe('regime matrix — all twelve cells', () => {
  test('plan: HAND refuses, GATED and AUTO allow with clamp=1', () => {
    const err = throwsRefusal(() => gate('plan', 'specs/900-fixture.md'))
    assert.match(err.reason, /HAND regime/)
    assert.match(err.hint, /interactive session/)

    for (const spec of ['specs/901-fixture.md', 'specs/902-fixture.md']) {
      const r = gate('plan', spec)
      assert.equal(r.decision, 'allow')
      assert.equal(r.clampIterations, 1, 'plan mode is always one iteration')
    }
  })

  test('build: AUTO allows unconditionally', () => {
    resetState()
    const r = gate('build', 'specs/902-fixture.md')
    assert.equal(r.decision, 'allow')
  })

  test('build: HAND and GATED refuse without an approved plan', () => {
    resetState()
    seedPlan('base.md')
    for (const spec of ['specs/900-fixture.md', 'specs/901-fixture.md']) {
      const err = throwsRefusal(() => gate('build', spec))
      assert.match(err.reason, /not approved/, `${spec} must refuse to build unapproved`)
    }
  })

  test('build: HAND and GATED allow once approved', () => {
    resetState()
    seedPlan('base.md')
    for (const spec of ['specs/900-fixture.md', 'specs/901-fixture.md']) {
      approve(spec, 'Test')
      assert.equal(gate('build', spec).decision, 'allow', `${spec} should build once approved`)
    }
  })

  test('review and status allow under every regime', () => {
    for (const spec of ['specs/900-fixture.md', 'specs/901-fixture.md', 'specs/902-fixture.md']) {
      assert.equal(gate('review', spec).decision, 'allow')
    }
    assert.equal(gate('status', 'specs/900-fixture.md').decision, 'allow')
  })

  test('an unknown mode is refused', () => {
    const err = throwsRefusal(() => gate('deploy', 'specs/902-fixture.md'))
    assert.match(err.reason, /Unknown mode/)
  })
})

// ---------------------------------------------------------------- plan shape

describe('plan-shape hashing', () => {
  test('checking a box preserves approval', () => {
    // checked.md differs from base.md by: a ticked box, a NEXT marker, an appended
    // commit SHA, and a mutated "## Status:" line. All four are progress, not shape.
    assert.equal(
      planShapeHash(plan('checked.md')),
      planShapeHash(plan('base.md')),
      'progress edits must not invalidate approval, or the gate self-invalidates on iteration one',
    )
  })

  test('adding a phase invalidates approval', () => {
    assert.notEqual(
      planShapeHash(plan('added.md')),
      planShapeHash(plan('base.md')),
      'the loop may execute the approved plan, and may not quietly rewrite it',
    )
  })

  test('tolerates any commit annotation form, not just (commit <sha>)', () => {
    // Regression: spec 004's build wrote "(exit-gate commit)" on its final phase, which the
    // first normalizer did not recognise -- so a cleanly completed build reported a stale
    // approval. Annotation form is progress; only structure is shape.
    const base = plan('base.md')
    for (const note of ['(commit a1b2c3d)', '(exit-gate commit)', '(see commit abc123, amended)']) {
      const annotated = base.replace('- [ ] Exit Gate', `- [x] Exit Gate ${note}`)
      assert.equal(
        planShapeHash(annotated),
        planShapeHash(base),
        `annotation ${note} must not change the plan shape`,
      )
    }
  })

  test('a parenthetical that is not an annotation still counts as shape', () => {
    const base = plan('base.md')
    const renamed = base.replace('- [ ] Phase 2: beta', '- [ ] Phase 2: beta (rewritten scope)')
    assert.notEqual(planShapeHash(renamed), planShapeHash(base))
  })

  test('is stable across CRLF, BOM, and trailing whitespace', () => {
    const base = plan('base.md')
    const mangled = '﻿' + base.replace(/\n/g, '\r\n').replace(/^(- \[ \].*)$/gm, '$1   ')
    assert.equal(planShapeHash(mangled), planShapeHash(base))
  })

  test('ignores prose changes outside phase lines and headings', () => {
    const base = plan('base.md')
    const withProse = base.replace('# Implementation Plan', '# Implementation Plan\n\nSome new narrative.')
    assert.equal(planShapeHash(withProse), planShapeHash(base))
  })
})

describe('approval lifecycle', () => {
  test('valid -> stale when the shape moves', () => {
    resetState()
    seedPlan('base.md')
    approve('specs/901-fixture.md', 'Test')
    assert.equal(checkApproval('specs/901-fixture.md').state, 'valid')

    seedPlan('checked.md')
    assert.equal(checkApproval('specs/901-fixture.md').state, 'valid', 'ticking a box keeps approval')

    seedPlan('added.md')
    assert.equal(checkApproval('specs/901-fixture.md').state, 'stale')
  })

  test('spec-mismatch catches ACTIVE_SPEC being switched under an old approval', () => {
    resetState()
    seedPlan('base.md')
    approve('specs/901-fixture.md', 'Test')
    assert.equal(checkApproval('specs/902-fixture.md').state, 'spec-mismatch')
  })

  test('missing when nothing has been approved', () => {
    resetState()
    seedPlan('base.md')
    assert.equal(checkApproval('specs/901-fixture.md').state, 'missing')
  })

  test('the approval file records spec, shape, timestamp, and approver', () => {
    resetState()
    seedPlan('base.md')
    approve('specs/901-fixture.md', 'A Human')
    const body = readFileSync(join(REPO, '.ralph', 'PLAN_APPROVED'), 'utf8')
    assert.match(body, /^spec:\s+specs\/901-fixture\.md$/m)
    assert.match(body, /^shape:\s+sha256:[0-9a-f]{64}$/m)
    assert.match(body, /^approved:\s+\d{4}-\d{2}-\d{2}T/m)
    assert.match(body, /^by:\s+A Human$/m)
  })

  test('re-approving the same spec keeps the first `at`, never moves it forward', () => {
    // `specGoldens()` reads `at..HEAD` to find what this spec has touched. A mid-spec plan
    // edit (a phase added or reordered) needs its own re-approval, but if `approve` moved `at`
    // to the *current* HEAD on every call, a golden commit made between the first approval and
    // the re-approval would fall outside the range on the next check -- a golden change that
    // was legitimately deferred for end-of-spec review would silently drop out of it.
    resetState()
    seedPlan('base.md')
    // Seed a prior approval directly, standing in for "approved days ago at an earlier commit"
    // -- calling approve() twice in the same test run would see the same real HEAD both times,
    // since nothing commits in between, and would not exercise the bug.
    const firstAt = 'a'.repeat(40)
    writeFileSync(
      join(REPO, '.ralph', 'PLAN_APPROVED'),
      `spec:     specs/901-fixture.md\n` +
        `shape:    ${planShapeHash(plan('base.md'))}\n` +
        `at:       ${firstAt}\n` +
        `approved: 2026-08-20T00:00:00Z\n` +
        `by:       A Human\n`,
      'utf8',
    )
    seedPlan('added.md') // a legitimate shape edit mid-spec
    const result = approve('specs/901-fixture.md', 'A Human')
    assert.equal(result.at, firstAt, 'the anchor must not advance on re-approval')
    const body = readFileSync(join(REPO, '.ralph', 'PLAN_APPROVED'), 'utf8')
    assert.match(body, new RegExp(`^at:\\s+${firstAt}$`, 'm'))
  })

  test('approving a different spec does not inherit the prior spec\'s `at`', () => {
    resetState()
    seedPlan('base.md')
    writeFileSync(
      join(REPO, '.ralph', 'PLAN_APPROVED'),
      `spec:     specs/900-fixture.md\n` +
        `shape:    ${planShapeHash(plan('base.md'))}\n` +
        `at:       ${'a'.repeat(40)}\n` +
        `approved: 2026-08-20T00:00:00Z\n` +
        `by:       A Human\n`,
      'utf8',
    )
    const result = approve('specs/901-fixture.md', 'A Human')
    assert.notEqual(result.at, 'a'.repeat(40))
  })
})

// ---------------------------------------------------------------- guards

describe('golden guard (testing.md#R6)', () => {
  test('refuses when the agent RAN a command containing --accept-golden', () => {
    const err = throwsRefusal(() => goldenCheck({ log: fixPath('logs', 'invokes-golden.jsonl') }))
    assert.match(err.reason, /accept-golden/)
    assert.match(err.hint, /testing\.md#R6/)
  })

  test('does NOT fire when the rule is merely discussed', () => {
    // Regression: the first version matched the literal string anywhere in the log and
    // halted the very first real loop run, because the planning agent had written *about*
    // the prohibition -- PROMPT_build.md and CONVENTIONS.md both quote it. A guard that
    // fires when a rule is discussed is a guard that gets switched off.
    assert.equal(goldenCheck({ log: fixPath('logs', 'mentions-golden.jsonl') }).clean, true)
  })

  test('passes a clean log', () => {
    assert.equal(goldenCheck({ log: fixPath('logs', 'clean.jsonl') }).clean, true)
  })

  test('ignores --accept-golden inside non-shell tool input', () => {
    // A Write tool putting the string into a document is not an invocation.
    const p = fixPath('logs', 'write-tool-golden.jsonl')
    writeFileSync(
      p,
      JSON.stringify({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', name: 'Write', input: { content: 'never run --accept-golden' } }],
        },
      }) + '\n',
      'utf8',
    )
    assert.equal(goldenCheck({ log: p }).clean, true)
    rmSync(p, { force: true })
  })

  test('refuses a golden-touching commit with no trailer', () => {
    const err = throwsRefusal(() =>
      goldenCheck({
        files: fixPath('golden', 'files-touched.txt'),
        message: fixPath('golden', 'message-no-trailer.txt'),
      }),
    )
    assert.match(err.reason, /golden file/)
  })

  test('refuses the trailer alone -- it is a claim, not evidence', () => {
    // How spec 012 phase 2 landed: the build agent typed
    // "Golden-Update-Approved-By: A Human" into its own commit at iteration 17 of an
    // unattended run and every layer passed, because every layer was this one string check.
    // A signature the signee can forge is not a signature.
    const err = throwsRefusal(() =>
      goldenCheck({
        files: fixPath('golden', 'files-touched.txt'),
        message: fixPath('golden', 'message-with-trailer.txt'),
      }),
    )
    assert.match(err.reason, /no golden approval is on record/)
  })

  test('allows the trailer once an approval covers exactly this content', () => {
    const touched = ['packages/compiler/__golden__/incident.sql']
    const full = join(REPO, touched[0])
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, 'select 1;\n', 'utf8')
    try {
      writeFileSync(
        join(REPO, '.ralph', 'GOLDEN_APPROVED'),
        `goldens:  ${goldenContentHash(touched)}
files:    1
by:       A Human
`,
        'utf8',
      )
      const r = goldenCheck({
        files: fixPath('golden', 'files-touched.txt'),
        message: fixPath('golden', 'message-with-trailer.txt'),
      })
      assert.equal(r.clean, true)
    } finally {
      rmSync(full, { force: true })
    }
  })

  test('an approval stops covering the output the moment it is regenerated', () => {
    // The approval binds to bytes. Re-running the emitter after a human signs -- the exact
    // move that would launder a bad change through a good signature -- invalidates it.
    const touched = ['packages/compiler/__golden__/incident.sql']
    const full = join(REPO, touched[0])
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, 'select 1;\n', 'utf8')
    try {
      writeFileSync(
        join(REPO, '.ralph', 'GOLDEN_APPROVED'),
        `goldens:  ${goldenContentHash(touched)}
files:    1
by:       A Human
`,
        'utf8',
      )
      writeFileSync(full, 'select 2; -- regenerated after approval\n', 'utf8')
      const err = throwsRefusal(() =>
        goldenCheck({
          files: fixPath('golden', 'files-touched.txt'),
          message: fixPath('golden', 'message-with-trailer.txt'),
        }),
      )
      assert.match(err.reason, /changed after they were approved/)
    } finally {
      rmSync(full, { force: true })
    }
  })

  test('refuses an iteration that typed the trailer into its own commit', () => {
    // Verbatim the shape spec 012 phase 2 shipped with.
    const p = fixPath('logs', 'self-approve-commit.jsonl')
    writeFileSync(
      p,
      JSON.stringify({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              name: 'Bash',
              input: {
                command:
                  'git commit -m "spec 012 phase 2' +
                  String.fromCharCode(10) +
                  String.fromCharCode(10) +
                  'Golden-Update-Approved-By: A Human"',
              },
            },
          ],
        },
      }) + String.fromCharCode(10),
      'utf8',
    )
    try {
      const err = throwsRefusal(() => goldenCheck({ log: p }))
      assert.match(err.reason, /wrote its own golden approval/)
    } finally {
      rmSync(p, { force: true })
    }
  })

  test('grepping for the trailer is not self-approval', () => {
    // The counterpart false-positive clause. Reading the rule, searching for it, or writing
    // documentation about it must all stay legal; only a commit carrying it is evidence.
    const p = fixPath('logs', 'greps-trailer.jsonl')
    writeFileSync(
      p,
      JSON.stringify({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              name: 'Bash',
              input: { command: 'grep -rn "Golden-Update-Approved-By" standards/' },
            },
          ],
        },
      }) + String.fromCharCode(10),
      'utf8',
    )
    try {
      assert.equal(goldenCheck({ log: p }).clean, true)
    } finally {
      rmSync(p, { force: true })
    }
  })

  test('refuses an iteration that ran approve-golden itself', () => {
    const p = fixPath('logs', 'self-approve-cmd.jsonl')
    writeFileSync(
      p,
      JSON.stringify({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              name: 'Bash',
              input: { command: 'node ralph/gate.mjs approve-golden --by "A Human"' },
            },
          ],
        },
      }) + '\n',
      'utf8',
    )
    try {
      const err = throwsRefusal(() => goldenCheck({ log: p }))
      assert.match(err.reason, /wrote its own golden approval/)
    } finally {
      rmSync(p, { force: true })
    }
  })

  test('READING the approval record is not forging one', () => {
    // Read carries `file_path` exactly like Write, so a path-only match made inspecting loop
    // state indistinguishable from forging it -- and an exit gate inspects loop state. This
    // halted spec 012 on iteration one. Fourth false positive of the same shape in this guard:
    // matching on the shadow of an action rather than the action.
    const p = fixPath('logs', 'reads-approval.jsonl')
    writeFileSync(
      p,
      JSON.stringify({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            { type: 'tool_use', name: 'Read', input: { file_path: 'C:/nextgen/.ralph/GOLDEN_APPROVED' } },
          ],
        },
      }) + String.fromCharCode(10),
      'utf8',
    )
    try {
      assert.equal(goldenCheck({ log: p }).clean, true)
    } finally {
      rmSync(p, { force: true })
    }
  })

  test('refuses an iteration that wrote .ralph/GOLDEN_APPROVED by hand', () => {
    const p = fixPath('logs', 'self-approve-write.jsonl')
    writeFileSync(
      p,
      JSON.stringify({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              name: 'Write',
              input: { file_path: 'C:/nextgen/.ralph/GOLDEN_APPROVED', content: 'goldens: sha256:...' },
            },
          ],
        },
      }) + '\n',
      'utf8',
    )
    try {
      const err = throwsRefusal(() => goldenCheck({ log: p }))
      assert.match(err.reason, /wrote its own golden approval/)
    } finally {
      rmSync(p, { force: true })
    }
  })

  test('refuses an iteration that wrote .ralph/GOLDEN_APPROVED via a shell redirect', () => {
    // The Write-tool check above matches on `input.file_path`/`input.path`, a shape the Bash
    // tool's input never has -- a Bash `tool_use` block only ever carries `input.command`. An
    // agent can compute goldenContentHash's algorithm itself (it is public and deterministic)
    // and write the forged record out via a heredoc, `Set-Content`, or `node -e` instead of the
    // Write tool, walking straight past the destination-path check.
    const p = fixPath('logs', 'self-approve-redirect.jsonl')
    writeFileSync(
      p,
      JSON.stringify({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              name: 'Bash',
              input: {
                command:
                  "cat > .ralph/GOLDEN_APPROVED <<'EOF'\ngoldens:  sha256:forged\nfiles:    1\napproved: 2026-08-25T00:00:00Z\nby:       A Human\nEOF",
              },
            },
          ],
        },
      }) + '\n',
      'utf8',
    )
    try {
      const err = throwsRefusal(() => goldenCheck({ log: p }))
      assert.match(err.reason, /wrote its own golden approval/)
    } finally {
      rmSync(p, { force: true })
    }
  })

  test('reading .ralph/GOLDEN_APPROVED from the shell is still legal', () => {
    // The counterpart false positive: a status check like `cat .ralph/GOLDEN_APPROVED` or a
    // `test -f` guard must not trip the write-shape heuristic just for naming the path.
    const p = fixPath('logs', 'reads-approval.jsonl')
    writeFileSync(
      p,
      JSON.stringify({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            { type: 'tool_use', name: 'Bash', input: { command: 'cat .ralph/GOLDEN_APPROVED' } },
          ],
        },
      }) + '\n',
      'utf8',
    )
    try {
      assert.equal(goldenCheck({ log: p }).clean, true)
    } finally {
      rmSync(p, { force: true })
    }
  })

  test('documenting the approval mechanism is still legal', () => {
    // The counterpart to "does NOT fire when the rule is merely discussed". Matching on the
    // destination path rather than the payload is what keeps prose about GOLDEN_APPROVED --
    // in CONVENTIONS.md, in this spec, in a commit message -- from halting a run.
    const p = fixPath('logs', 'documents-approval.jsonl')
    writeFileSync(
      p,
      JSON.stringify({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              name: 'Write',
              input: {
                file_path: 'C:/nextgen/ralph/CONVENTIONS.md',
                content: 'A human runs `gate.mjs approve-golden`, which writes .ralph/GOLDEN_APPROVED.',
              },
            },
          ],
        },
      }) + '\n',
      'utf8',
    )
    try {
      assert.equal(goldenCheck({ log: p }).clean, true)
    } finally {
      rmSync(p, { force: true })
    }
  })

  test('ignores commits that touch no golden files', () => {
    const r = goldenCheck({
      files: fixPath('golden', 'files-clean.txt'),
      message: fixPath('golden', 'message-no-trailer.txt'),
    })
    assert.equal(r.clean, true)
  })

  test('the trailer string is exported so spec 006 CI can share it', () => {
    assert.equal(GOLDEN_TRAILER, 'Golden-Update-Approved-By:')
  })
})

// ---------------------------------------------------------------- promise

describe('completion promise', () => {
  // The reason this exists: PROMPT_build.md has instructed the agent to emit this tag since
  // spec 003, and neither driver read it. Every spec ran to its iteration ceiling, and a build
  // that stopped on a golden gate livelocked - thirty iterations, nothing committed.

  test('detects a tag standing alone on its own line in assistant text', () => {
    assert.equal(scanLogForPromise(fixPath('logs', 'emits-promise.jsonl')), 'SPEC COMPLETE')
  })

  test('carries the reason when the agent halts rather than finishes', () => {
    assert.match(
      scanLogForPromise(fixPath('logs', 'promise-blocked.jsonl')),
      /^BLOCKED: 5 golden files/,
    )
  })

  test('a tag discussed in prose, written to a file, or echoed by the user is not an emission', () => {
    // Same lesson as the golden guard's false positive: detect emission, not mention. An agent
    // that writes PROMPT_build.md, or explains the protocol mid-iteration, must not end the run.
    assert.equal(scanLogForPromise(fixPath('logs', 'mentions-promise.jsonl')), null)
  })

  test('a log with no promise at all yields null', () => {
    assert.equal(scanLogForPromise(fixPath('logs', 'clean.jsonl')), null)
  })

  test('malformed stream-json lines are skipped, not thrown on', () => {
    assert.equal(scanLogForPromise(fixPath('logs', 'malformed.jsonl')), null)
  })

  test('the last emission wins when an iteration emits more than one', () => {
    const p = fixPath('logs', 'two-promises.jsonl')
    writeFileSync(
      p,
      [
        JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '<promise>BLOCKED: waiting</promise>' }] } }),
        JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '<promise>SPEC COMPLETE</promise>' }] } }),
      ].join('\n'),
      'utf8',
    )
    try {
      assert.equal(scanLogForPromise(p), 'SPEC COMPLETE')
    } finally {
      rmSync(p, { force: true })
    }
  })
})

describe('the golden review is batched to one read per spec', () => {
  // The relaxation, and its limit. Five stops for spec 012 bought nothing that one stop does
  // not: the digest is cumulative, so the delta read at the end covers every phase, and until
  // the spec finishes nothing has left this repository. What batching does not do is skip the
  // read -- `required` still refuses `gate build`, and the drivers still refuse to close a spec
  // on a SPEC COMPLETE while it stands.

  test('an added golden is never a stop; a modified one is', () => {
    // A golden that did not exist has no prior expectation to overwrite, so accepting it cannot
    // turn a failing test into a passing one -- which is the whole of testing.md#R6's risk.
    // Classification is what lets additions through without weakening the part that matters.
    const classify = (x, y) => (x === 'D' || y === 'D' ? 'deleted' : x === 'A' || x === '?' ? 'added' : 'modified')
    assert.equal(classify('A', ' '), 'added')
    assert.equal(classify('?', '?'), 'added')
    assert.equal(classify('M', ' '), 'modified')
    assert.equal(classify(' ', 'M'), 'modified')
    assert.equal(classify('D', ' '), 'deleted')
    assert.equal(classify('R', ' '), 'modified')
  })

  test('the build gate consults the review state, not the raw pending list', () => {
    const src = readFileSync(GATE, 'utf8')
    const build = src.slice(src.indexOf("if (mode === 'build')"))
    assert.ok(build.indexOf('goldenReviewState()') >= 0)
    assert.ok(build.indexOf("review.state === 'required'") >= 0, 'deferred must not refuse')
  })

  test('the range anchor prefers PLAN_APPROVED and falls back rather than reporting nothing', () => {
    // planShapeHash deliberately strips "(commit <sha>)" so progress edits preserve approval,
    // which makes those annotations a weak anchor: the build agent writes them, and deleting
    // them changes no hash. So `at`, written by the human action, is preferred.
    //
    // But preferring is not the same as requiring. Approvals predating `at` have none, and the
    // first version returned null there -- which emptied the range and reported "no golden
    // changes" for a spec that had changed sixteen. A weak anchor beats a blind guard.
    const src = readFileSync(GATE, 'utf8')
    const fn = src.slice(src.indexOf('function goldenRangeStart('), src.indexOf('function approvedAt('))
    const atFirst = fn.indexOf('parseApproval()')
    const planSecond = fn.indexOf('planCommits()')
    assert.ok(atFirst >= 0, 'the anchor must come from the approval record')
    assert.ok(planSecond > atFirst, 'the plan body is the fallback, never the first choice')
    // The fallback is the spec's FIRST commit, which is inside the range -- so it must be
    // offset by one or that commit's own golden changes are excluded from their own review.
    // Spec 012 lost an addition and three deletions to exactly this.
    assert.ok(fn.includes('~1'), 'a commit-derived anchor must be offset to be exclusive')
    assert.ok(fn.includes('trusted'), 'a plan-derived anchor must be reported as untrusted')
  })

  test('an unanchored spec with completed phases is required, not clean', () => {
    // "I found nothing" and "I could not look" are different answers and only one is clean.
    const src = readFileSync(GATE, 'utf8')
    const fn = src.slice(src.indexOf('function goldenReviewState('))
    const head = fn.slice(0, fn.indexOf('const approval ='))
    assert.ok(head.includes('approvedAt()'), 'the empty-range case must ask whether it could look')
    assert.ok(head.includes("state: 'required'"), 'an unanswerable range must not report clean')
  })
})

describe('the approval binds what git will commit', () => {
  // The worst finding of the adversarial pass, and a precise sibling of the bug the whole
  // mechanism replaced: `git add` a golden, then rewrite the working copy. The human reads the
  // worktree, approves the worktree's digest, and git commits the index -- a signature over
  // bytes that are not the bytes in the commit.

  test('goldenContentHash reads the staged blob, not the file on disk', () => {
    const src = readFileSync(GATE, 'utf8')
    const fn = src.slice(src.indexOf('function goldenBytes('))
    assert.ok(fn.includes("'show'"), 'must read the staged blob via git show :<path>')
  })

  test('approve-golden refuses while the index and the worktree disagree', () => {
    // Reading one version and signing another cannot be made safe by choosing which one to
    // hash -- either choice signs bytes the human did not see. Refusing is the honest answer.
    const src = readFileSync(GATE, 'utf8')
    const fn = src.slice(src.indexOf('function approveGolden('))
    assert.ok(fn.includes('stagedWorktreeSkew('), 'approveGolden must check for skew')
  })

  test('skew detection ignores paths that are not staged at all', () => {
    // A golden a human has not `git add`ed yet is not skew; it is simply untracked, and the
    // commit-time digest check covers it when it is finally staged.
    assert.deepEqual(stagedWorktreeSkew(['does/not/__golden__/exist.md'], REPO), [])
  })
})

describe('the pending-golden guard', () => {
  // Spec 012 burned sixty iterations across two runs on this: phase 1's work was finished and
  // passing, but its golden files needed a human trailer, so the build agent could not commit
  // and could not tick the phase box. Every iteration reran the same completed phase. The
  // golden gate was right to block; the loop was wrong not to notice it was blocked.

  test('answers only for a repository this is the root of', () => {
    // The fixture repo is a directory inside the real one, not a git root. Reporting the real
    // repo's pending goldens here would make every build-mode test depend on the developer's
    // working tree - which is exactly how this guard broke the suite when first written.
    assert.deepEqual(pendingGoldens(), [])
  })

  test('build consults the golden review before regime and approval', () => {
    // Proved through the same seam the drivers use. Stubbing git is not worth it; the property
    // that matters is that gate() consults the guard before regime and approval, which the
    // fixture repo cannot exercise. Assert the ordering by reading it back from the source.
    const src = readFileSync(GATE, 'utf8')
    const build = src.slice(src.indexOf("if (mode === 'build')"))
    const guardAt = build.indexOf('goldenReviewState()')
    const autoAt = build.indexOf("regime === 'AUTO'")
    const approvalAt = build.indexOf('checkApproval(')
    assert.ok(guardAt >= 0, 'build mode must consult goldenReviewState()')
    assert.ok(guardAt < autoAt, 'a pending golden must block AUTO too')
    assert.ok(guardAt < approvalAt, 'a pending golden must block before approval is considered')
  })

  test('a golden path is recognised at any depth, and renames count by destination', () => {
    // The two shapes git reports: "A  a/__golden__/x.md" and "R  old.md -> a/__golden__/new.md".
    // Renaming a golden away is a golden update, so the destination is what is read.
    const lines = [
      'A  packages/compiler/src/__golden__/torture-digest.md',
      'R  packages/x/__golden__/old.md -> packages/x/__golden__/new.md',
      ' M packages/x/src/not-golden.ts',
      '?? __golden__/top.json',
    ]
    const seen = []
    for (const line of lines) {
      const path = line.slice(3).split(' -> ').pop().trim()
      if (path.split('/').includes('__golden__')) seen.push(path)
    }
    assert.deepEqual(seen, [
      'packages/compiler/src/__golden__/torture-digest.md',
      'packages/x/__golden__/new.md',
      '__golden__/top.json',
    ])
  })
})

describe('security pass (testing.md#R8)', () => {
  test('required for a spec named in R8', () => {
    assert.equal(securityPass('specs/020-fixture.md').required, true)
  })

  test('not required for an ordinary spec', () => {
    assert.equal(securityPass('specs/902-fixture.md').required, false)
  })

  test('required when the spec front table asks for it', () => {
    const r = securityPass('specs/905-fixture.md')
    assert.equal(r.required, true)
    assert.match(r.reason, /front table/)
  })
})

// ---------------------------------------------------------------- usage

describe('adversarial-pass detection is a property of the diff', () => {
  // R8 enumerated specs by number, and a number is a label. It said "not required" for 010 and
  // 011 -- which returned nine and five findings when the pass was run anyway -- and for 012,
  // whose phase 2 shipped a forged golden approval. No list of *domain* specs would ever have
  // named ralph/gate.mjs, and that is precisely where the hole was.

  test('the loop gate and the golden gate are security surfaces', () => {
    const hits = securitySurfaces(['ralph/gate.mjs', 'tools/golden-ci.mjs'])
    const reasons = hits.map((h) => h.why)
    assert.ok(reasons.includes('the loop decision gate'), 'gate.mjs must count')
    assert.ok(reasons.includes('the golden verification gate'), 'golden-ci.mjs must count')
  })

  test('the domain surfaces are covered too', () => {
    const cases = [
      ['packages/authz/src/check.ts', 'authorization'],
      ['packages/identity/src/session.ts', 'identity and sessions'],
      ['packages/data/src/repository.ts', 'tenancy and row-level security'],
      ['packages/kernel/src/adapters/aws/s3.ts', 'cloud credentials'],
      ['schema/nextgen.zed', 'SpiceDB schema'],
      ['.githooks/commit-msg', 'commit-time enforcement'],
    ]
    for (const [file, why] of cases) {
      const hits = securitySurfaces([file]).map((h) => h.why)
      assert.ok(hits.includes(why), `${file} should match "${why}", got ${JSON.stringify(hits)}`)
    }
  })

  test('ordinary application code is not a security surface', () => {
    // The false-positive clause. A detector that fires on every diff is a detector that gets
    // ignored, which is worse than the list it replaced.
    assert.deepEqual(
      securitySurfaces([
        'packages/design/src/atoms/Button.tsx',
        'docs/ROADMAP.md',
        'packages/compiler/src/emitters/data-dictionary.ts',
        'apps/web/app/page.tsx',
      ]),
      [],
    )
  })

  test('a file named for an auth or secret concern counts wherever it lives', () => {
    const hits = securitySurfaces(['apps/api/src/routes/token-refresh.ts']).map((h) => h.why)
    assert.ok(hits.includes('named for an authorization or secret concern'))
  })

  test('one surface is reported once, with an example, not once per file', () => {
    const hits = securitySurfaces([
      'packages/authz/src/a.ts',
      'packages/authz/src/b.ts',
      'packages/authz/src/c.ts',
    ])
    const authz = hits.filter((h) => h.why === 'authorization')
    assert.equal(authz.length, 1)
    assert.match(authz[0].example, /^packages\/authz\//)
  })

  test('the diff range comes from the commits the plan already records', () => {
    // The spec's own progress log is where its diff is written down; deriving the range from it
    // means the check needs no argument at the exit gate and cannot drift from the plan.
    resetState()
    seedPlan('base.md')
    writeFileSync(
      join(REPO, '.ralph', 'IMPLEMENTATION_PLAN.md'),
      '## Phases\n\n- [x] Phase 1: thing (commit abc1234)\n- [x] Phase 2: other (commit def5678)\n',
      'utf8',
    )
    assert.deepEqual(planCommits(), ['abc1234', 'def5678'])
  })

  test('an explicitly named R8 spec still short-circuits', () => {
    const r = securityPass('specs/020-fixture.md')
    assert.equal(r.required, true)
    assert.match(r.reason, /named in standards/)
  })
})

describe('declared risk (test-strategy.md#R20)', () => {
  // Risk was already being assessed in four places with four different proxies -- the regime by
  // hand, the adversarial pass by which files a diff touches, the coverage floor by directory, the
  // test levels by unstated judgment. Declaring the properties once gives them a shared input.

  const RISK_SPEC = join(REPO, 'specs', '906-risk.md')

  function seedSpec(rows, extra = '') {
    const table = ['## Risk', '', '| Property | Answer |', '|---|---|', ...rows, '', extra].join(
      String.fromCharCode(10),
    )
    writeFileSync(
      RISK_SPEC,
      ['# Spec 906 - Risk fixture', '', '| | |', '|---|---|', '| **Regime** | AUTO |', '', table].join(
        String.fromCharCode(10),
      ),
      'utf8',
    )
  }

  after(() => rmSync(RISK_SPEC, { force: true }))

  test('the property vocabulary is closed and each one says whether it is load-bearing', () => {
    // Three raise a requirement today; four are recorded. Saying which is which out loud beats
    // implying all seven are enforced when three are.
    assert.equal(RISK_PROPERTIES.length, 7)
    const raising = RISK_PROPERTIES.filter((p) => p.raises).map((p) => p.key).sort(byPathish)
    assert.deepEqual(raising, ['authorization', 'loop-control', 'tenant-boundary'])
  })

  test('parses answers, tolerating emphasis and spacing', () => {
    seedSpec([
      '| Changes an authorization decision |  **YES**  |',
      '| Can lose or corrupt data | no |',
      '| Reversible | yes |',
    ])
    const risk = parseRisk(RISK_SPEC)
    assert.equal(risk.authorization, 'yes')
    assert.equal(risk['data-loss'], 'no')
    // A guard that fails on a bold answer is a guard someone edits the spec to appease.
  })

  test('a missing Risk section is null, and an all-no section is not', () => {
    // "Considered and cleared" and "never asked" are different answers. Only the second is a gap.
    writeFileSync(RISK_SPEC, '# Spec 906' + String.fromCharCode(10), 'utf8')
    assert.equal(parseRisk(RISK_SPEC), null)

    seedSpec(RISK_PROPERTIES.filter((p) => !p.values).map((p) => `| ${p.label} | no |`))
    const risk = parseRisk(RISK_SPEC)
    assert.ok(risk && risk.authorization === 'no')
  })

  test('a declared risk RAISES the adversarial requirement', () => {
    seedSpec(['| Touches a control the loop relies on | yes |'])
    const r = securityPass(RISK_SPEC)
    assert.equal(r.required, true)
    assert.match(r.reason, /the spec declares/)
    assert.deepEqual(r.declared, ['loop-control'])
  })

  test('a declared no can never LOWER it -- the diff is a fact, the spec is a claim', () => {
    // The asymmetry is the point. A spec asserting it changes no authorization does not exempt a
    // diff that changes authorization; the surface check still runs and still decides.
    const src = readFileSync(GATE, 'utf8')
    const fn = src.slice(src.indexOf('function securityPass('))
    const declaredAt = fn.indexOf('const declared =')
    const surfaceAt = fn.indexOf('securitySurfaces(')
    assert.ok(declaredAt >= 0 && surfaceAt > declaredAt, 'the surface check must still run after')
    assert.ok(
      !/risk\S*\s*===\s*'no'[^]{0,120}required:\s*false/.test(fn),
      'no branch may return not-required on the strength of a declaration',
    )
  })

  test('a declared no that the diff contradicts is reported as a contradiction', () => {
    // This is why the rule uses properties and not a band. Nobody can dispute "medium"; "changes
    // an authorization decision: no" is contradicted the moment the diff touches authz.
    const src = readFileSync(GATE, 'utf8')
    const fn = src.slice(src.indexOf('function securityPass('))
    assert.ok(fn.includes('contradictions'), 'the surface branch must compute contradictions')
    assert.ok(
      fn.includes("risk[p.key] === 'no'"),
      'a contradiction is a declared no against a touched surface',
    )
  })

  test('a spec with no Risk section behaves exactly as before', () => {
    // Backwards compatibility matters here: nine specs predate the section and none of them
    // should change answer because the parser now exists.
    const r = securityPass('specs/900-fixture.md')
    assert.equal(typeof r.required, 'boolean')
  })
})

const byPathish = (a, b) => (a < b ? -1 : a > b ? 1 : 0)

describe('Jira policy (ralph/JIRA.md)', () => {
  // gate.mjs cannot reach Jira -- it is zero-dependency and the Atlassian tools belong to the
  // agent. So it holds the policy and enforces the half that is checkable locally: is a ticket
  // linked, and is it in the right project. The agent asks before it writes.

  const TICKET_SPEC = join(REPO, 'specs', '908-ticket.md')
  after(() => rmSync(TICKET_SPEC, { force: true }))

  function seedSpec(tracksRow) {
    writeFileSync(
      TICKET_SPEC,
      [
        '# Spec 908 - Ticket fixture',
        '',
        '| | |',
        '|---|---|',
        '| **Regime** | AUTO |',
        ...(tracksRow ? [tracksRow] : []),
        '',
      ].join(String.fromCharCode(10)),
      'utf8',
    )
  }

  test('reads the issue key from the front table', () => {
    seedSpec('| **Tracks** | PROJ-142 |')
    assert.equal(specTicket(TICKET_SPEC), 'PROJ-142')
  })

  test('a spec with no Tracks row has no ticket, and that is not an error by itself', () => {
    seedSpec(null)
    assert.equal(specTicket(TICKET_SPEC), null)
  })

  test('the mapping lives in the spec, never in the issue', () => {
    // Direction matters: git is the source of truth and Jira is the mirror. A loop that asked
    // Jira which spec an issue belongs to would depend on a network call to know its own state.
    const src = readFileSync(GATE, 'utf8')
    const fn = src.slice(src.indexOf('function specTicket('), src.indexOf('function jiraPolicy('))
    assert.ok(fn.includes('Tracks'), 'the ticket is read from the spec front table')
    assert.ok(!/fetch|http|api/i.test(fn), 'reading the mapping must not require a network call')
  })

  test('everything outward-facing defaults to off', () => {
    // A wrong local write is invisible and recoverable; a wrong comment is read by colleagues.
    // So the defaults are the safe ones and enabling is a deliberate act.
    const src = readFileSync(GATE, 'utf8')
    const defaults = src.slice(src.indexOf('const CONFIG_DEFAULTS'), src.indexOf('function loadConfig('))
    assert.match(defaults, /enabled:\s*false/)
    assert.match(defaults, /status:\s*false/)
    assert.match(defaults, /comments:\s*false/)
    assert.match(defaults, /requireTicket:\s*false/)
  })

  test('a malformed config halts rather than falling back to defaults', () => {
    // The default is "Jira off", so a silent fallback would quietly disable an integration
    // someone believes is running -- the fail-open shape this harness has been bitten by before.
    const src = readFileSync(GATE, 'utf8')
    const fn = src.slice(src.indexOf('function readJsonConfig('), src.indexOf('function specTicket('))
    assert.ok(fn.includes('throw new Refusal'), 'a JSON parse failure must refuse')
    // The committed config names no infrastructure; a gitignored override supplies the real
    // hostname, tenant and project, so this folder can be published without carrying them.
    assert.ok(fn.includes('CONFIG_LOCAL'), 'the local override is merged over the committed file')
    assert.ok(
      fn.indexOf('CONFIG_DEFAULTS') < fn.indexOf('throw new Refusal') ||
        !/catch[^]{0,80}return CONFIG_DEFAULTS/.test(fn),
      'no catch may return defaults',
    )
  })

  test('creating an issue belongs to /spec and never to the build loop', () => {
    // The prohibition was originally written flat -- "never create issues" -- while thinking
    // only about the unattended loop, which made /spec unable to do the obvious thing. The rule
    // was scoped wrong, not wrong: /spec runs with a person watching who sees the issue appear
    // and can delete it; an unattended loop has nobody watching and no undo.
    const src = readFileSync(GATE, 'utf8')
    const defaults = src.slice(src.indexOf('const CONFIG_DEFAULTS'), src.indexOf('function loadConfig('))
    assert.match(defaults, /createIssue:\s*false/, 'creation defaults to off like every write')

    const contract = readFileSync(join(HERE, 'JIRA.md'), 'utf8')
    assert.match(contract, /build loop never creates? an? issues?/i)
  })

  test('build consults the ticket policy before regime and approval', () => {
    const src = readFileSync(GATE, 'utf8')
    const build = src.slice(src.indexOf("if (mode === 'build')"))
    const jiraAt = build.indexOf('jiraPolicy(')
    const goldenAt = build.indexOf('goldenReviewState()')
    assert.ok(jiraAt >= 0, 'build must consult the Jira policy')
    assert.ok(jiraAt < goldenAt, 'a ticket requirement decides whether work should start at all')
  })
})

describe('usage accounting', () => {
  test('parses the result event into one table row', () => {
    const r = usage(fixPath('logs', 'clean.jsonl'), { iteration: 3, mode: 'build', model: 'x', durationMs: 42000 })
    assert.equal(r.parsed, true)
    assert.match(r.row, /\| 3 \| build \| x \| 6000 \| 250 \| \$0\.1234 \| 42s \|/)
  })

  test('a malformed log still produces a zeroed row', () => {
    // The log is an audit trail, never load-bearing for the build.
    const r = usage(fixPath('logs', 'malformed.jsonl'), { iteration: 1, mode: 'build', model: 'x', durationMs: 1000 })
    assert.equal(r.parsed, false)
    assert.match(r.row, /\| 0 \| 0 \| — \| 1s \|/)
  })

  test('a missing log does not throw', () => {
    const r = usage(fixPath('logs', 'does-not-exist.jsonl'), {})
    assert.equal(r.parsed, false)
  })
})

// ---------------------------------------------------------------- status

describe('status', () => {
  test('reports no ACTIVE_SPEC on fresh state', () => {
    resetState()
    const s = status()
    assert.ok(s.notes.some((n) => /No ACTIVE_SPEC/.test(n)))
  })

  test('reports regime, plan progress, and approval state', () => {
    resetState()
    seedPlan('checked.md')
    writeFileSync(join(REPO, '.ralph', 'ACTIVE_SPEC'), 'specs/901-fixture.md\n', 'utf8')
    const s = status()
    assert.equal(s.activeSpec, 'specs/901-fixture.md')
    assert.equal(s.regime, 'GATED')
    assert.equal(s.plan.phases, 3)
    assert.equal(s.plan.done, 1)
    assert.equal(s.approval.state, 'missing')
    assert.ok(s.notes.some((n) => /build will refuse/.test(n)))
  })

  test('warns rather than throws when ACTIVE_SPEC points nowhere', () => {
    resetState()
    writeFileSync(join(REPO, '.ralph', 'ACTIVE_SPEC'), 'specs/gone.md\n', 'utf8')
    const s = status()
    assert.ok(s.notes.some((n) => /missing file/.test(n)))
  })
})

// ---------------------------------------------------------------- transport: the exit-code contract

// The one thing a direct call cannot prove: that main()'s dispatch maps each outcome to the
// 0/1/2 the drivers branch on. One representative per distinct path — not one per scenario;
// scenario coverage lives in the describe blocks above.
describe('cli transport — exit code contract', () => {
  test('an allow decision exits 0', () => {
    resetState()
    const r = cli(['gate', 'build', 'specs/902-fixture.md'])
    assert.equal(r.code, 0)
  })

  test('a refusal exits 2', () => {
    const r = cli(['gate', 'plan', 'specs/900-fixture.md'])
    assert.equal(r.code, 2)
    assert.match(r.stderr, /HAND regime/)
  })

  test('no arguments is a usage error and exits 1', () => {
    const r = cli([])
    assert.equal(r.code, 1)
    assert.match(r.stderr, /loop decision logic/)
  })

  test('a command missing its required argument exits 1, not 2', () => {
    // Usage errors must be distinguishable from refusals, or the driver cannot tell
    // "you invoked me wrong" from "the loop must halt".
    const r = cli(['regime'])
    assert.equal(r.code, 1)
  })

  test('check-approval in a non-valid state exits 2', () => {
    resetState()
    seedPlan('base.md')
    const r = cli(['check-approval', 'specs/901-fixture.md'])
    assert.equal(r.code, 2)
    assert.equal(r.stdout.trim(), 'missing')
  })

  test('check-approval valid exits 0', () => {
    resetState()
    seedPlan('base.md')
    cli(['approve', 'specs/901-fixture.md', '--by', 'Test'])
    const r = cli(['check-approval', 'specs/901-fixture.md'])
    assert.equal(r.code, 0)
    assert.equal(r.stdout.trim(), 'valid')
  })

  test('promise exits 0 and prints the tag on stdout', () => {
    // The driver consumes stdout, not the exit code - a promise is a signal, not a refusal.
    const r = cli(['promise', '--log', fixPath('logs', 'emits-promise.jsonl')])
    assert.equal(r.code, 0)
    assert.equal(r.stdout.trim(), 'SPEC COMPLETE')
  })

  test('promise exits 0 with empty stdout when nothing was emitted', () => {
    const r = cli(['promise', '--log', fixPath('logs', 'clean.jsonl')])
    assert.equal(r.code, 0)
    assert.equal(r.stdout.trim(), '')
  })

  test('promise on a missing log exits 0 with empty stdout', () => {
    // A vanished log must not halt a 20-iteration unattended run.
    const r = cli(['promise', '--log', fixPath('logs', 'does-not-exist.jsonl')])
    assert.equal(r.code, 0)
    assert.equal(r.stdout.trim(), '')
  })

  test('a clean golden-check exits 0', () => {
    const r = cli(['golden-check', '--log', fixPath('logs', 'clean.jsonl')])
    assert.equal(r.code, 0)
  })

  test('a golden-guard trip exits 2', () => {
    const r = cli(['golden-check', '--log', fixPath('logs', 'invokes-golden.jsonl')])
    assert.equal(r.code, 2)
    assert.match(r.stderr, /accept-golden/)
  })
})
