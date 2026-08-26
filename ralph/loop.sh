#!/usr/bin/env bash
# Ralph loop driver (POSIX). Parity port of loop.ps1 — thin by design.
#
# Every decision belongs to ralph/gate.mjs. This script holds no policy, so the two
# drivers cannot drift on regime rules, the approval gate, or the golden guard.
#
#   ./ralph/loop.sh status
#   ./ralph/loop.sh plan 1 specs/004-workspace-packages.md
#   ./ralph/loop.sh build 20
#
#   RALPH_SUPERVISED=1  ask before each action (default is unattended)
#   RALPH_DRY_RUN=1     print the assembled prompt instead of invoking Claude
#   RALPH_MODEL         default model override

set -uo pipefail

MODE="${1:-status}"
MAX_ITERATIONS="${2:-0}"
SPEC_ARG="${3:-}"

RALPH_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(dirname "$RALPH_DIR")"
STATE_DIR="$ROOT/.ralph"
GATE="$RALPH_DIR/gate.mjs"

ACTIVE_SPEC_FILE="$STATE_DIR/ACTIVE_SPEC"
PLAN_FILE="$STATE_DIR/IMPLEMENTATION_PLAN.md"
USAGE_LOG="$STATE_DIR/USAGE_LOG.md"

# See loop.ps1 — spec 003 open question 1.
MODEL_HEAVY="opus"
MODEL_LIGHT="sonnet"

cd "$ROOT"

C_CYAN=$'\033[36m'; C_YELLOW=$'\033[33m'; C_RED=$'\033[31m'
C_GREEN=$'\033[32m'; C_GRAY=$'\033[90m'; C_MAGENTA=$'\033[35m'; C_OFF=$'\033[0m'
[ -t 1 ] || { C_CYAN=""; C_YELLOW=""; C_RED=""; C_GREEN=""; C_GRAY=""; C_MAGENTA=""; C_OFF=""; }

rule() { printf '\n%s  %s%s\n' "$C_CYAN" "$1" "$C_OFF"; printf '  %s\n' "$C_GRAY--------------------------------------------------------------------$C_OFF"; }
die()  { printf '%s[Ralph] ERROR: %s%s\n' "$C_RED" "$1" "$C_OFF" >&2; exit "${2:-1}"; }

# All decisions delegate here. Echoes JSON on success; on refusal prints the gate's own
# reason and hint, then halts the loop.
invoke_gate() {
  local out code
  out="$(node "$GATE" "$@" --json 2>/dev/null)"
  code=$?
  # To stderr, deliberately: this function runs inside $( ), so anything on stdout is
  # swallowed by command substitution instead of reaching the operator.
  if [ $code -eq 0 ]; then printf '%s' "$out"; return 0; fi
  node "$GATE" "$@" 2>&1 | while IFS= read -r l; do printf '%s%s%s\n' "$C_YELLOW" "$l" "$C_OFF" >&2; done
  return $code
}

# Read one top-level string field out of gate.mjs JSON without jq (not installed).
json_field() { printf '%s' "$1" | tr -d '\n' | sed -n "s/.*\"$2\"[[:space:]]*:[[:space:]]*\"\\([^\"]*\\)\".*/\\1/p"; }
json_bool()  { printf '%s' "$1" | tr -d '\n' | grep -q "\"$2\"[[:space:]]*:[[:space:]]*true" && echo 1 || echo 0; }

exit_gate_next() {
  [ -f "$PLAN_FILE" ] || return 1
  local next
  next="$(grep -m1 -E '^[[:space:]]*-[[:space:]]\[[[:space:]]\]' "$PLAN_FILE" || true)"
  [ -n "$next" ] || return 1
  printf '%s' "$next" | grep -qiE 'exit[[:space:]]*gate'
}

model_for_iteration() {
  [ -n "${RALPH_MODEL:-}" ] && { printf '%s' "$RALPH_MODEL"; return; }
  case "$MODE" in
    plan|review) printf '%s' "$MODEL_HEAVY" ;;
    build)       if exit_gate_next; then printf '%s' "$MODEL_HEAVY"; else printf '%s' "$MODEL_LIGHT"; fi ;;
    *)           printf '%s' "$MODEL_LIGHT" ;;
  esac
}

# ---------------------------------------------------------------- status

if [ "$MODE" = "status" ]; then
  node "$GATE" status
  exit $?
fi

case "$MODE" in
  plan|build|review) ;;
  *) die "unknown mode '$MODE' (plan | build | review | status)" ;;
esac

# ---------------------------------------------------------------- preflight

mkdir -p "$STATE_DIR"

if [ -n "$SPEC_ARG" ]; then
  SPEC="${SPEC_ARG//\\//}"
  [ -f "$SPEC" ] || die "spec not found: $SPEC"
  printf '%s\n' "$SPEC" > "$ACTIVE_SPEC_FILE"
elif [ -f "$ACTIVE_SPEC_FILE" ]; then
  # Strip a UTF-8 BOM: Windows PowerShell 5.1's -Encoding utf8 writes one, and an invisible
  # leading character turns a valid path into "Spec not found".
  SPEC="$(sed '1s/^ï»¿//' "$ACTIVE_SPEC_FILE" | tr -d '
' | head -n1 | xargs)"
else
  printf '%s[Ralph] ERROR: no spec given and no .ralph/ACTIVE_SPEC on record.%s\n' "$C_RED" "$C_OFF" >&2
  printf '%s        Usage: ./ralph/loop.sh plan 1 specs/NNN-title.md%s\n' "$C_GRAY" "$C_OFF" >&2
  exit 1
fi

# Plans are history: they record how a spec was decomposed and what each phase accepted on.
# Archive the outgoing one before plan mode overwrites it.
[ "$MODE" = "plan" ] && node "$GATE" archive-plan >/dev/null 2>&1 || true

PROMPT_FILE="$RALPH_DIR/PROMPT_$MODE.md"
[ -f "$PROMPT_FILE" ] || die "prompt not found: $PROMPT_FILE"

DECISION="$(invoke_gate gate "$MODE" "$SPEC")" || exit $?
REGIME="$(json_field "$DECISION" regime)"

if [ "$MODE" = "plan" ]; then
  if [ "$MAX_ITERATIONS" != "1" ] && [ "$MAX_ITERATIONS" != "0" ]; then
    printf '%s[Ralph] plan mode is clamped to 1 iteration (asked for %s).%s\n' "$C_YELLOW" "$MAX_ITERATIONS" "$C_OFF"
  fi
  MAX_ITERATIONS=1
fi

if [ ! -f "$PLAN_FILE" ] && [ "$MODE" != "plan" ]; then
  printf '%s[Ralph] ERROR: no .ralph/IMPLEMENTATION_PLAN.md.%s\n' "$C_RED" "$C_OFF" >&2
  printf '%s        Run: ./ralph/loop.sh plan 1 %s%s\n' "$C_GRAY" "$SPEC" "$C_OFF" >&2
  exit 1
fi
if [ ! -f "$PLAN_FILE" ]; then
  {
    printf '# Implementation Plan\n\n'
    printf '## Status: Not yet planned\n\n'
    printf '## Active Spec\n`%s`\n\n' "$SPEC"
    printf '## Phases\n\n_The planning iteration writes this section._\n'
  } > "$PLAN_FILE"
  printf '%s[Ralph] Created .ralph/IMPLEMENTATION_PLAN.md%s\n' "$C_GREEN" "$C_OFF"
fi

DRY_RUN=0; [ "${RALPH_DRY_RUN:-}" = "1" ] && DRY_RUN=1
# Unattended by default: a loop that stops to ask is not a loop. RALPH_SUPERVISED=1
# opts out for a first run of an unfamiliar spec.
UNATTENDED=1; [ "${RALPH_SUPERVISED:-}" = "1" ] && UNATTENDED=0

if [ $DRY_RUN -eq 0 ]; then
  command -v claude >/dev/null 2>&1 || die "the 'claude' CLI is not on PATH"
fi

SECURITY="$(node "$GATE" security-pass "$SPEC" --json 2>/dev/null || true)"
SECURITY_REQUIRED="$(json_bool "$SECURITY" required)"

rule "Ralph — $(printf '%s' "$MODE" | tr '[:lower:]' '[:upper:]')"
printf '  spec        %s\n' "$SPEC"
printf '  regime      %s\n' "$REGIME"
printf '  prompt      ralph/PROMPT_%s.md\n' "$MODE"
if [ "$MAX_ITERATIONS" -gt 0 ]; then
  printf '  iterations  %s\n' "$MAX_ITERATIONS"
else
  printf '  iterations  unbounded (Ctrl+C to stop)\n'
fi
[ "$SECURITY_REQUIRED" = "1" ] && printf '%s  adversarial REQUIRED at the exit gate (testing.md#R8)%s\n' "$C_YELLOW" "$C_OFF"
if [ $UNATTENDED -eq 1 ]; then
  printf '%s  mode        UNATTENDED — permission prompts are skipped%s\n' "$C_YELLOW" "$C_OFF"
  printf '%s              set RALPH_SUPERVISED=1 to be asked before each action%s\n' "$C_GRAY" "$C_OFF"
else
  printf '%s  mode        supervised — Claude will ask before acting%s\n' "$C_GRAY" "$C_OFF"
fi
[ $DRY_RUN -eq 1 ] && printf '%s  DRY RUN     the prompt is printed, Claude is not invoked%s\n' "$C_MAGENTA" "$C_OFF"
printf '\n'

# ---------------------------------------------------------------- loop

iteration=0
while true; do
  iteration=$((iteration + 1))
  if [ "$MAX_ITERATIONS" -gt 0 ] && [ "$iteration" -gt "$MAX_ITERATIONS" ]; then
    printf '%s[Ralph] Reached max iterations (%s).%s\n' "$C_YELLOW" "$MAX_ITERATIONS" "$C_OFF"
    break
  fi

  MODEL="$(model_for_iteration)"
  rule "Iteration $iteration  ·  $MODEL"

  PROMPT_TEXT="$(cat "$PROMPT_FILE")"
  PROMPT_TEXT="$PROMPT_TEXT

---

ACTIVE SPEC: $SPEC
REGIME: $REGIME
"

  if [ $DRY_RUN -eq 1 ]; then
    printf '%s\n' "$PROMPT_TEXT"
    break
  fi

  HEAD_BEFORE="$(git rev-parse HEAD 2>/dev/null || echo none)"
  LOG_FILE="$(mktemp -t "ralph-$MODE-$iteration-XXXXXX")"
  STARTED=$(date +%s)

  CLAUDE_ARGS=(-p --output-format stream-json --verbose --model "$MODEL")
  [ $UNATTENDED -eq 1 ] && CLAUDE_ARGS+=(--dangerously-skip-permissions)

  printf '%s' "$PROMPT_TEXT" | claude "${CLAUDE_ARGS[@]}" | tee "$LOG_FILE"
  CLAUDE_EXIT=${PIPESTATUS[1]}
  ELAPSED_MS=$(( ($(date +%s) - STARTED) * 1000 ))

  # testing.md#R6 — halt, do not warn. Any non-zero exit, not just 2: a guard that cannot read
  # its input (missing log, EISDIR, crash) exits 1, and treating that as success is precisely
  # how a tampered or vanished transcript reads as innocent.
  node "$GATE" golden-check --log "$LOG_FILE"
  GOLDEN_EXIT=$?
  if [ $GOLDEN_EXIT -ne 0 ]; then
    printf '%s[Ralph] Halting: golden guard exited %s.%s\n' "$C_RED" "$GOLDEN_EXIT" "$C_OFF" >&2
    rm -f "$LOG_FILE"
    exit 2
  fi

  # Mid-run stop, but only when the review is genuinely REQUIRED — which, while the spec still
  # has unchecked phases, it is not. Golden changes accumulate and are read once, at the end.
  if node "$GATE" golden-review >/dev/null 2>&1; then :; else
    printf '%s[Ralph] Stopping: golden review outstanding.%s\n' "$C_YELLOW" "$C_OFF"
    node "$GATE" golden-review 2>&1 | sed 's/^/          /'
    printf '%s          node ralph/gate.mjs approve-golden --by "<your name>"%s\n' "$C_GRAY" "$C_OFF"
    rm -f "$LOG_FILE"
    break
  fi

  # PROMPT_build.md tells the agent to emit <promise>...</promise> when the spec is done or
  # when it is stuck. Nothing read it until now, so every run went to its iteration ceiling
  # and a halted agent livelocked. Capture before the log is deleted.
  PROMISE="$(node "$GATE" promise --log "$LOG_FILE" 2>/dev/null || true)"

  # What the agent says it did, merged with what git says happened. `USAGE_LOG` answers what an
  # iteration cost; this answers whether anything happened, which is the question a run that
  # produces no commits leaves open until someone reads the transcript by hand.
  node "$GATE" iteration --log "$LOG_FILE" --head-before "$HEAD_BEFORE"     --iteration "$iteration" --mode "$MODE" --model "$MODEL" --ms "$ELAPSED_MS" >/dev/null 2>&1 || true
  rm -f "$RALPH_DIR/../.ralph/ITERATION_STATUS.json"

  ROW="$(node "$GATE" usage --log "$LOG_FILE" --iteration "$iteration" --mode "$MODE" --model "$MODEL" --ms "$ELAPSED_MS" 2>/dev/null || true)"
  if [ -n "$ROW" ]; then
    if [ ! -f "$USAGE_LOG" ]; then
      {
        printf '# Usage Log\n\n'
        printf '| when | iter | mode | model | in | out | cost | elapsed |\n'
        printf '|---|---|---|---|---|---|---|---|\n'
      } > "$USAGE_LOG"
    fi
    printf '%s\n' "$ROW" >> "$USAGE_LOG"
  fi
  rm -f "$LOG_FILE"

  if [ "$CLAUDE_EXIT" -ne 0 ]; then
    printf '%s[Ralph] Claude exited %s — stopping.%s\n' "$C_RED" "$CLAUDE_EXIT" "$C_OFF" >&2
    exit "$CLAUDE_EXIT"
  fi

  if [ -n "$PROMISE" ]; then
    # This is the one stop per spec. A spec is not done while its golden corpus is unread, so
    # a SPEC COMPLETE arriving over an outstanding review becomes a request for that review
    # rather than a clean finish.
    if node "$GATE" golden-review >/dev/null 2>&1; then
      printf '\n%s[Ralph] %s%s\n' "$C_GREEN" "$PROMISE" "$C_OFF"
    else
      printf '\n%s[Ralph] %s%s\n' "$C_YELLOW" "$PROMISE" "$C_OFF"
      printf '%s[Ralph] Golden review outstanding before this spec closes:%s\n' "$C_YELLOW" "$C_OFF"
      node "$GATE" golden-review 2>&1 | sed 's/^/          /'
      printf '%s          node ralph/gate.mjs approve-golden --by "<your name>"%s\n' "$C_GRAY" "$C_OFF"
    fi
    break
  fi

  if [ "$MODE" = "plan" ]; then
    printf '\n%s[Ralph] Plan written. Read it, then approve:%s\n' "$C_GREEN" "$C_OFF"
    printf '%s          node ralph/gate.mjs approve %s --by "<your name>"%s\n' "$C_GRAY" "$SPEC" "$C_OFF"
    printf '%s          ./ralph/loop.sh build 20%s\n' "$C_GRAY" "$C_OFF"
    break
  fi
done

printf '\n'
node "$GATE" status
exit 0
