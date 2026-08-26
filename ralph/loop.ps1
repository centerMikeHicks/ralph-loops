<#
.SYNOPSIS
    Ralph loop driver (Windows). Thin - every decision belongs to ralph/gate.mjs.

.DESCRIPTION
    Iteratively feeds a mode prompt to Claude Code with fresh context each time. State
    lives on disk (.ralph/, git history), not in a context window.

    This script deliberately holds no policy. Regime rules, the approval gate, the golden
    guard and usage accounting are all in gate.mjs, so loop.ps1 and loop.sh cannot drift.

.PARAMETER Mode
    plan | build | review | status

.PARAMETER MaxIterations
    0 = unbounded (Ctrl+C to stop). plan mode is always clamped to 1.

.PARAMETER SpecFile
    Path to the spec. Persisted to .ralph/ACTIVE_SPEC and reused when omitted.

.PARAMETER Model
    Override the model for this run.

.EXAMPLE
    .\ralph\loop.ps1 status
    .\ralph\loop.ps1 plan 1 specs/004-workspace-packages.md
    .\ralph\loop.ps1 build 20

.NOTES
    RALPH_SUPERVISED=1  ask before each action (default is unattended)
    RALPH_DRY_RUN=1     print the assembled prompt instead of invoking Claude
    RALPH_MODEL         default model override
#>
[CmdletBinding()]
param(
    [Parameter(Position = 0)]
    [ValidateSet('plan', 'build', 'review', 'status')]
    [string]$Mode = 'status',

    [Parameter(Position = 1)]
    [int]$MaxIterations = 0,

    [Parameter(Position = 2)]
    [string]$SpecFile = '',

    [string]$Model = ''
)

# Continue, not Stop: Windows PowerShell 5.1 wraps a native executable's stderr in
# ErrorRecords (NativeCommandError) and throws under Stop -- which turned a gate
# refusal into a PowerShell exception. Native exit codes are checked explicitly below.
$ErrorActionPreference = 'Continue'

$RalphDir = $PSScriptRoot
$Root     = Split-Path -Parent $RalphDir
$StateDir = Join-Path $Root '.ralph'
$Gate     = Join-Path $RalphDir 'gate.mjs'

$ActiveSpecFile = Join-Path $StateDir 'ACTIVE_SPEC'
$PlanFile       = Join-Path $StateDir 'IMPLEMENTATION_PLAN.md'
$UsageLog       = Join-Path $StateDir 'USAGE_LOG.md'

# One constant pair. Which IDs to pin, and whether the cheap-build split survives
# Epoch 1, is spec 003 open question 1 - revisit from USAGE_LOG.md at the epoch boundary.
$ModelHeavy = 'opus'
$ModelLight = 'sonnet'

Set-Location $Root

function Write-Rule { param([string]$Text)
    Write-Host ''
    Write-Host "  $Text" -ForegroundColor Cyan
    Write-Host ('  ' + ('-' * 68)) -ForegroundColor DarkGray
}

# All decisions delegate here. Returns the parsed JSON on success.
# On exit 2 the gate has refused: print its reason and hint, and halt the loop.
function Invoke-Gate {
    param([string[]]$GateArgs, [switch]$AllowRefusal)

    # One invocation. 2>&1 merges stderr as ErrorRecords, which we separate rather than
    # discard -- the refusal text lives on stderr and is the whole point of a refusal.
    $merged = & node $Gate @GateArgs '--json' 2>&1
    $code = $LASTEXITCODE

    $out = ($merged | Where-Object { $_ -isnot [System.Management.Automation.ErrorRecord] }) -join "`n"
    $errLines = $merged | Where-Object { $_ -is [System.Management.Automation.ErrorRecord] } |
        ForEach-Object { $_.ToString() }

    if ($code -eq 0) {
        if ([string]::IsNullOrWhiteSpace($out)) { return $null }
        return ($out | ConvertFrom-Json)
    }

    foreach ($line in $errLines) { Write-Host $line -ForegroundColor Yellow }
    if ($AllowRefusal) { return $null }
    exit $code
}

function Test-ExitGateNext {
    if (-not (Test-Path $PlanFile)) { return $false }
    $lines = Get-Content $PlanFile
    $next = $lines | Where-Object { $_ -match '^\s*-\s\[\s\]' } | Select-Object -First 1
    if (-not $next) { return $false }
    return ($next -match '(?i)exit\s*gate')
}

function Get-ModelForIteration {
    if ($Model) { return $Model }
    if ($env:RALPH_MODEL) { return $env:RALPH_MODEL }
    switch ($Mode) {
        'plan'   { return $ModelHeavy }
        'review' { return $ModelHeavy }
        'build'  { if (Test-ExitGateNext) { return $ModelHeavy } else { return $ModelLight } }
        default  { return $ModelLight }
    }
}

# ---------------------------------------------------------------- status

if ($Mode -eq 'status') {
    & node $Gate status
    exit $LASTEXITCODE
}

# ---------------------------------------------------------------- preflight

if (-not (Test-Path $StateDir)) { New-Item -ItemType Directory -Path $StateDir | Out-Null }

if ($SpecFile) {
    $normalized = ($SpecFile -replace '\\', '/')
    if (-not (Test-Path $normalized)) {
        Write-Host "[Ralph] ERROR: spec not found: $normalized" -ForegroundColor Red
        exit 1
    }
    # NOT -Encoding utf8: in Windows PowerShell 5.1 that means UTF-8 WITH BOM, and loop.sh
    # then reads an invisible leading character as part of the path.
    [System.IO.File]::WriteAllText($ActiveSpecFile, "$normalized`n", (New-Object System.Text.UTF8Encoding $false))
}
elseif (Test-Path $ActiveSpecFile) {
    $normalized = (Get-Content $ActiveSpecFile -Raw).Trim()
}
else {
    Write-Host '[Ralph] ERROR: no spec given and no .ralph/ACTIVE_SPEC on record.' -ForegroundColor Red
    Write-Host '        Usage: .\ralph\loop.ps1 plan 1 specs/NNN-title.md' -ForegroundColor DarkGray
    exit 1
}

$PromptFile = Join-Path $RalphDir "PROMPT_$Mode.md"
if (-not (Test-Path $PromptFile)) {
    Write-Host "[Ralph] ERROR: prompt not found: $PromptFile" -ForegroundColor Red
    exit 1
}

# The gate decides whether this mode may run against this spec at all.
# Plans are history: they record how a spec was decomposed and what each phase accepted on.
# Archive the outgoing one before plan mode overwrites it.
if ($Mode -eq 'plan') { & node $Gate archive-plan 2>$null | Out-Null }

$decision = Invoke-Gate @('gate', $Mode, $normalized)
$regime = $decision.regime

# plan mode is one iteration by construction: it produces a plan, then stops for a human.
if ($Mode -eq 'plan') {
    if ($MaxIterations -ne 1 -and $MaxIterations -ne 0) {
        Write-Host "[Ralph] plan mode is clamped to 1 iteration (asked for $MaxIterations)." -ForegroundColor Yellow
    }
    $MaxIterations = 1
}

if ((-not (Test-Path $PlanFile)) -and $Mode -ne 'plan') {
    Write-Host '[Ralph] ERROR: no .ralph/IMPLEMENTATION_PLAN.md.' -ForegroundColor Red
    Write-Host "        Run: .\ralph\loop.ps1 plan 1 $normalized" -ForegroundColor DarkGray
    exit 1
}
if (-not (Test-Path $PlanFile)) {
    @(
        '# Implementation Plan',
        '',
        '## Status: Not yet planned',
        '',
        "## Active Spec",
        "``$normalized``",
        '',
        '## Phases',
        '',
        '_The planning iteration writes this section._'
    ) | Set-Content -Path $PlanFile -Encoding utf8
    Write-Host '[Ralph] Created .ralph/IMPLEMENTATION_PLAN.md' -ForegroundColor Green
}

$DryRun = $env:RALPH_DRY_RUN -eq '1'
# Unattended by default: a loop that stops to ask is not a loop. RALPH_SUPERVISED=1
# opts out for a first run of an unfamiliar spec.
$Unattended = $env:RALPH_SUPERVISED -ne '1'

if (-not $DryRun) {
    $claude = Get-Command claude -ErrorAction SilentlyContinue
    if (-not $claude) {
        Write-Host '[Ralph] ERROR: the `claude` CLI is not on PATH.' -ForegroundColor Red
        exit 1
    }
}

$security = Invoke-Gate @('security-pass', $normalized) -AllowRefusal

Write-Rule "Ralph - $($Mode.ToUpper())"
Write-Host "  spec        $normalized"
Write-Host "  regime      $regime"
Write-Host "  prompt      ralph/PROMPT_$Mode.md"
Write-Host "  iterations  $(if ($MaxIterations -gt 0) { $MaxIterations } else { 'unbounded (Ctrl+C to stop)' })"
if ($security -and $security.required) {
    Write-Host '  adversarial REQUIRED at the exit gate (testing.md#R8)' -ForegroundColor Yellow
}
if ($Unattended) {
    Write-Host '  mode        UNATTENDED - permission prompts are skipped' -ForegroundColor Yellow
    Write-Host '              set RALPH_SUPERVISED=1 to be asked before each action' -ForegroundColor DarkGray
} else {
    Write-Host '  mode        supervised - Claude will ask before acting' -ForegroundColor DarkGray
}
if ($DryRun) { Write-Host '  DRY RUN     the prompt is printed, Claude is not invoked' -ForegroundColor Magenta }
Write-Host ''

# ---------------------------------------------------------------- loop

$iteration = 0
while ($true) {
    $iteration++
    if ($MaxIterations -gt 0 -and $iteration -gt $MaxIterations) {
        Write-Host "[Ralph] Reached max iterations ($MaxIterations)." -ForegroundColor Yellow
        break
    }

    $model = Get-ModelForIteration
    Write-Rule "Iteration $iteration  |  $model"

    $promptText = Get-Content $PromptFile -Raw
    $promptText = "$promptText`n`n---`n`nACTIVE SPEC: $normalized`nREGIME: $regime`n"

    if ($DryRun) {
        Write-Host $promptText
        break
    }

    $headBefore = (& git rev-parse HEAD 2>$null); if (-not $headBefore) { $headBefore = "none" }
    $logFile = Join-Path $env:TEMP "ralph-$Mode-$iteration-$PID.jsonl"
    $started = Get-Date

    $claudeArgs = @('-p', '--output-format', 'stream-json', '--verbose', '--model', $model)
    if ($Unattended) { $claudeArgs += '--dangerously-skip-permissions' }

    $promptText | & claude @claudeArgs | Tee-Object -FilePath $logFile
    $claudeExit = $LASTEXITCODE
    $elapsedMs = [int]((Get-Date) - $started).TotalMilliseconds

    # testing.md#R6 - halt, do not warn. A warning inside a 20-iteration unattended run
    # is a line of scrollback nobody reads.
    # Any non-zero, not just 2. A guard that cannot read its input - missing log, EISDIR on a
    # pre-created path, a crash - exits 1, and treating that as success is exactly how a
    # tampered or vanished transcript reads as innocent.
    & node $Gate golden-check --log $logFile
    $goldenExit = $LASTEXITCODE
    if ($goldenExit -ne 0) {
        Write-Host "[Ralph] Halting: golden guard exited $goldenExit." -ForegroundColor Red
        Remove-Item $logFile -ErrorAction SilentlyContinue
        exit 2
    }

    # Mid-run stop, but only when the review is genuinely REQUIRED - which, while the spec
    # still has unchecked phases, it is not. Golden changes accumulate and are read once.
    $pendingOut = & node $Gate golden-review
    if ($LASTEXITCODE -eq 2) {
        Write-Host ''
        Write-Host '[Ralph] Stopping: golden review outstanding.' -ForegroundColor Yellow
        $pendingOut | ForEach-Object { Write-Host "          $_" -ForegroundColor DarkGray }
        Write-Host '          node ralph/gate.mjs approve-golden --by "<your name>"' -ForegroundColor DarkGray
        Remove-Item $logFile -ErrorAction SilentlyContinue
        break
    }

    # PROMPT_build.md tells the agent to emit <promise>...</promise> when the spec is done
    # or when it is stuck. Nothing read it until now, so every run went to its iteration
    # ceiling and a halted agent livelocked. Capture before the log is deleted.
    $promise = & node $Gate promise --log $logFile
    if ($LASTEXITCODE -ne 0) { $promise = '' }

    # What the agent says it did, merged with what git says happened. USAGE_LOG answers what an
    # iteration cost; this answers whether anything happened at all.
    & node $Gate iteration --log $logFile --head-before $headBefore `
        --iteration $iteration --mode $Mode --model $model --ms $elapsedMs | Out-Null
    Remove-Item (Join-Path $StateDir "ITERATION_STATUS.json") -ErrorAction SilentlyContinue

    $row = & node $Gate usage --log $logFile --iteration $iteration --mode $Mode --model $model --ms $elapsedMs
    if ($LASTEXITCODE -eq 0 -and $row) {
        if (-not (Test-Path $UsageLog)) {
            @('# Usage Log', '', '| when | iter | mode | model | in | out | cost | elapsed |', '|---|---|---|---|---|---|---|---|') |
                Set-Content -Path $UsageLog -Encoding utf8
        }
        Add-Content -Path $UsageLog -Value $row -Encoding utf8
    }
    Remove-Item $logFile -ErrorAction SilentlyContinue

    if ($claudeExit -ne 0) {
        Write-Host "[Ralph] Claude exited $claudeExit - stopping." -ForegroundColor Red
        exit $claudeExit
    }

    if ($promise) {
        # The one stop per spec. A spec is not done while its golden corpus is unread, so a
        # SPEC COMPLETE arriving over an outstanding review becomes a request for that review.
        $reviewOut = & node $Gate golden-review
        if ($LASTEXITCODE -eq 0) {
            Write-Host ''
            Write-Host "[Ralph] $promise" -ForegroundColor Green
        } else {
            Write-Host ''
            Write-Host "[Ralph] $promise" -ForegroundColor Yellow
            Write-Host '[Ralph] Golden review outstanding before this spec closes:' -ForegroundColor Yellow
            $reviewOut | ForEach-Object { Write-Host "          $_" -ForegroundColor DarkGray }
            Write-Host '          node ralph/gate.mjs approve-golden --by "<your name>"' -ForegroundColor DarkGray
        }
        break
    }

    if ($Mode -eq 'plan') {
        Write-Host ''
        Write-Host '[Ralph] Plan written. Read it, then approve:' -ForegroundColor Green
        Write-Host "          node ralph/gate.mjs approve $normalized --by '<your name>'" -ForegroundColor DarkGray
        Write-Host "          .\ralph\loop.ps1 build 20" -ForegroundColor DarkGray
        break
    }
}

Write-Host ''
& node $Gate status
exit 0
