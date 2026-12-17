# NightShift Crew

Autonomous, crash-safe **Night Shift engineering crew** built with **Tirion** (Sonar) + **Omega** (`@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory`) + **SonarQube Cloud**.

## Why NightShift Crew

Engineering teams wake up to flaky tests, SonarQube code smells, and stale minor issues. **NightShift Crew** runs unattended overnight on isolated branches, hands bounded fixes to headless `tirion --prompt`, refuses to mark anything ready until tests + SonarQube Cloud pass, survives mid-shift power cuts with zero repeated side effects, and serves an honest 07:00 AM Morning Brief.

## Closed-Loop Architecture ("Best" Tool Synergy Tier)

```text
+----------------------------------------------------------------------+
|          Unattended 6h+ Supervisor (`scripts/run-6h-shift.mjs`)       |
+----------------------------------+-----------------------------------+
                                   |
                                   v
+----------------------------------------------------------------------+
|   Omega AgentWorkflowRunner + Atomic CheckpointStore + EffectsLedger |
|    state/checkpoint.json (tmp + renameSync)  |  state/effects.jsonl  |
+--------+--------------------+---------------------+------------------+
         |                    |                     |
         v                    v                     v
+-----------------+  +--------------------+  +------------------------+
| 1. ShiftScout   |  | 2. FixerSupervisor |  | 3. QualityGatekeeper   |
| SonarQube API   |->| Omega Subagent     |->| npm test + SonarQube   |
| GitHub Issues   |  | -> tirion --prompt |  | Cloud Gate (<=2 retries|
| Flaky Tests     |  | (isolated branch)  |  | + clean rollback)      |
+-----------------+  +--------------------+  +-----------+------------+
                                                         |
                                                         v
                                             +------------------------+
                                             | 4. MorningBrief        |
                                             | @future-agi/omega-memory|
                                             | reports/morning-report |
                                             | .md & .html (dark mode)|
                                             +------------------------+
```

## Safety Guardrails

- **Branch isolation:** Only operates on `nightshift/<YYYY-MM-DD>/<task>` branches; **never** commits or pushes directly to `main` or `master`.
- **Diff budget:** Rejects and rolls back patches exceeding `5` changed files or `250` changed lines.
- **Protected paths:** Blocks modifications to `.env*`, `.github/workflows/**`, lockfiles, and `.pem`/`.key` secrets.
- **Draft PRs only:** Pushes isolated branches as Draft PRs awaiting human morning approval.

## Setup

```bash
git clone https://github.com/briantrivo/nightshift-crew.git
cd nightshift-crew
npm install
cp .env.example .env
```

Fill `.env` locally (never commit `.env`):

- `SONAR_TOKEN` — SonarQube Cloud token for `briantrivo_nightshift-crew`
- `OMEGA_LIVE_MODEL` — model configuration for Omega / Tirion
- `TIRION_BIN` — optional explicit path to `tirion` executable (defaults to PATH or `%LOCALAPPDATA%\Programs\tirion\tirion.exe` on Windows)

## Commands

```bash
# Run unit, integration, and crash-recovery tests
npm test

# Start a new shift (add --dry-run to simulate without live external mutations)
node src/cli.mjs start --dry-run

# Inspect current checkpoint & idempotency ledger state
npm run status

# Resume an interrupted shift from the last completed superstep
npm run resume

# Generate reports/morning-report.md and reports/morning-report.html
npm run report
```

## Pull-the-Plug Crash Recovery Drill

Spawns a real child Node process running a multi-item Omega workflow, hard-kills it mid-shift (`taskkill /F` on Windows / `SIGKILL` on POSIX), restarts via `src/cli.mjs resume`, and asserts:

1. `[RECOVERY]` is logged in `runs/night-shift.log` showing skipped completed nodes.
2. Execution continues at the exact next incomplete superstep.
3. `state/effects.jsonl` has **0 duplicate side-effect keys**.

```bash
npm run demo-crash
```

## 6-Hour+ Unattended Overnight Run

```bash
# Default: 6.25 hours with 15-minute heartbeat cycles
node scripts/run-6h-shift.mjs

# Dry-run verification with bounded cycles
node scripts/run-6h-shift.mjs --dry-run --max-cycles 2 --interval-min 1
```

Logs are written continuously to `runs/night-shift.log` and `runs/night-shift.jsonl`, and the final handover is generated at `reports/morning-report.md` and `reports/morning-report.html`.

## License

MIT — see [LICENSE](LICENSE).
