# ThirdShift

ThirdShift is a crash-safe, unattended overnight repository maintenance CLI built with TypeScript, Node.js ESM, [Future AGI Omega](https://github.com/future-agi/omega), SonarQube Cloud, and [Sonar Tirion](https://docs.sonarsource.com/).

You point ThirdShift at a repository, configure time/item/spend budgets, and leave it running overnight. It discovers maintenance issues, isolates each fix on its own branch, verifies changes before committing, opens draft Pull Requests idempotently, and produces a self-contained dark-mode Morning Handover Report (HTML + Markdown).

---

## Architecture

```text
Scout (SonarScout | LocalCheckScout)
  └─► WorkQueue (<stateDir>/queue/queue.json, priority + fingerprint dedup)
        └─► ShiftDaemon (PID lockfile <stateDir>/.lock + budgets + auto-resume)
              └─► Omega 4-Superstep Workflow (AgentWorkflowRunner + CheckpointSaver)
                    1. prepare  ──► repo & clean-tree checks, isolated work branch
                    2. apply    ──► AgentWorker (headless Tirion, stripped env, heartbeat)
                    3. verify   ──► sensitive-file guard, optional check command & Quality Gate
                    4. publish  ──► IdempotencyLedger-guarded commit -> push -> draft PR
              └─► ShiftEventLog (<runsDir>/events/*.jsonl)
                    └─► MorningReport (<runsDir>/reports/*.html + *.md)
```

### Pluggable Interfaces
- **`Scout`** (`src/scouts/scout.ts`) — Read-only issue discovery. Ships with `SonarScout` (SonarQube Cloud REST API) and `LocalCheckScout` (offline `tsc`, `pytest`, or custom commands).
- **`AgentWorker`** (`src/workers/agent-worker.ts`) — Coding agent execution. Ships with `TirionWorker` (headless `tirion --prompt - --format result-json`).
- **`GitAdapter` & `GitHubPrAdapter`** (`src/adapters/git-adapter.ts`, `src/adapters/github-pr.ts`) — Isolated Git operations and draft PR creation/reconciliation via `git` and `gh`.

---

## Requirements

- **Node.js** `>= 22.18.0` (developed and tested on Node.js v26 with native TypeScript execution)
- **Git** (`git` on `PATH`)
- **Tirion CLI** (`tirion` on `PATH`, configured for headless runs) — required for `run-one` and `shift`
- **GitHub CLI** (`gh` on `PATH`, authenticated via `gh auth login`) — required only when opening PRs (not required with `--no-push` or `--no-pr`)
- **SonarQube Cloud token** (`SONAR_TOKEN`) — required only for `--scout sonar` (not required for `--scout local-check`)

---

## Quickstart

### 1. Install and Build
```bash
npm install
npm run build
```

### 2. Initialize Configuration
```bash
# Interactive wizard (detects tsconfig.json / pytest automatically)
node dist/bin/thirdshift.js init

# Non-interactive with auto-detected defaults
node dist/bin/thirdshift.js init --yes
```

### 3. Validate Environment
```bash
# Local / no-credentials check
node dist/bin/thirdshift.js doctor --dry-run

# Full check (validates SONAR_TOKEN and GROQ_API_KEY)
node dist/bin/thirdshift.js doctor
```

### 4. Scan for Issues (Read-Only by Default)
```bash
# Completely offline scan (no SONAR_TOKEN required)
node dist/bin/thirdshift.js scan --scout local-check --check-preset tsc --repo .

# SonarQube Cloud scan (pass --enqueue to persist into the local WorkQueue)
node dist/bin/thirdshift.js scan --project-key <your_project_key>
node dist/bin/thirdshift.js scan --project-key <your_project_key> --enqueue
```

### 5. Run a Single Item (Safe Local-Only Mode)
```bash
node dist/bin/thirdshift.js run-one --repo <path-to-repo> --no-push
```

### 6. Run an Overnight Shift
```bash
node dist/bin/thirdshift.js shift \
  --repo <path-to-repo> \
  --scan --scout sonar --project-key <your_project_key> \
  --duration 6h \
  --max-items 10 \
  --max-cost-usd 5 \
  --max-consecutive-failures 3
```

### 7. Regenerate or Inspect the Morning Report
```bash
node dist/bin/thirdshift.js report --latest
node dist/bin/thirdshift.js status
```

---

## CLI Reference

| Command | Description |
| :--- | :--- |
| `thirdshift init` | Initialize `thirdshift.config.json` and `.env.example` without overwriting existing files unless `--force` is passed. |
| `thirdshift doctor` | Check Node.js version, config loading, and writable state directory (`--dry-run`, `--state-dir`, `--runs-dir`). |
| `thirdshift dry-run` | Run the offline stubbed 4-superstep Omega workflow end-to-end without API keys (`--thread-id`, `--state-dir`, `--runs-dir`). |
| `thirdshift resume <id>` | Resume a saved dry-run/workflow checkpoint by thread ID (`--state-dir`, `--runs-dir`). |
| `thirdshift scan` | Run `sonar` or `local-check` scout read-only, or persist items with `--enqueue`. |
| `thirdshift status` | Display `WorkQueue` stats, `IdempotencyLedger` stats, saved checkpoints, and `in_progress` items. |
| `thirdshift run-one` | Claim and execute one queued item end-to-end (`--no-push`, `--no-pr`, `--resume <thread-id>`). |
| `thirdshift shift` | Run the multi-item shift daemon with PID locking, budgets, auto-resume, event logging, and auto-reporting. |
| `thirdshift report [<id>]` | Generate HTML and/or Markdown Morning Handover Report (`--latest`, `--out-dir`, `--format <html\|md\|both>`). |

### Key Flags

| Flag | Commands | Purpose |
| :--- | :--- | :--- |
| `--dir <path>`, `--yes`, `--force`, `--no-env-example` | `init` | Control target directory, non-interactive defaults, overwrite behavior, and `.env.example` creation. |
| `--repo <path>` | `scan`, `run-one`, `shift` | Target Git repository path. |
| `--project-key <key>`, `--branch <name>` | `scan`, `run-one`, `shift` | SonarQube project key and optional branch. |
| `--scout <sonar\|local-check>` | `init`, `scan`, `shift` | Choose discovery scout (default: `sonar` for `scan`/`shift`, `local-check` for `init`). |
| `--check-preset <auto\|tsc\|pytest\|custom>` | `init`, `scan`, `shift` | Preset for `local-check` scout. |
| `--check-cmd <bin>`, `--check-arg <arg>` | `scan`, `shift` | Custom executable and repeatable arguments for `local-check`. |
| `--enqueue` / `--scan` | `scan` / `shift` | Persist scan findings into `WorkQueue` / run discovery before starting a shift. |
| `--base <branch>` | `init`, `run-one`, `shift` | Override base branch (defaults to repository default branch). |
| `--duration <dur>` | `shift` | Time budget (`90s`, `30m`, `2h`, `1h30m`, `8h`). |
| `--max-items <n>`, `--max-cost-usd <usd>`, `--max-consecutive-failures <n>` | `shift` | Item cap, spend cap, and consecutive-failure circuit breaker (default: `3`). |
| `--worker-timeout-ms <ms>`, `--provider-profile <profile>`, `--model <name>`, `--effort <level>` | `run-one`, `shift` | Headless Tirion worker timeout and provider/model/reasoning overrides. |
| `--no-push`, `--no-pr`, `--no-report` | `run-one`, `shift` | Local-only commits, push-without-PR, or skip auto-generating reports. |
| `--require-quality-gate` | `run-one`, `shift` | Fail verification when SonarQube Quality Gate returns `ERROR` (`NONE` is always reported honestly as unconfigured). |
| `--state-dir <dir>`, `--runs-dir <dir>` | all state/run commands | Override persistent state and run output directories. |

---

## Configuration & Environment

Precedence order (highest wins):

1. CLI flags
2. Existing `process.env` variables (`.env` never overwrites already-set `process.env` keys)
3. `.env` file in the working directory
4. `thirdshift.config.json` in the working directory
5. Built-in defaults (`stateDir: ./state`, `runsDir: ./runs`, `maxRunUsd: 5`, `shiftDurationMinutes: 360`, `tirionTimeoutSeconds: 300`, `maxRetriesPerItem: 2`)

See [.env.example](.env.example) for placeholder variable names:
- `SONAR_ORG`, `SONAR_PROJECT_KEY`, `TARGET_SONAR_PROJECT_KEY`, `SONAR_TOKEN`
- `TARGET_REPO_PATH`
- `GROQ_API_KEY`
- `THIRDSHIFT_STATE_DIR`, `THIRDSHIFT_RUNS_DIR`
- Optional numeric/mode overrides: `THIRDSHIFT_DRY_RUN`, `THIRDSHIFT_MAX_RUN_USD` (or `MAX_RUN_USD`), `THIRDSHIFT_SHIFT_DURATION_MINUTES`, `THIRDSHIFT_TIRION_TIMEOUT_SECONDS`, `THIRDSHIFT_MAX_RETRIES_PER_ITEM`

---

## Safety & Security Guardrails

- **Branch isolation & protected branch refusal:** Every item runs on a dedicated `thirdshift/<source>/<slug>-<shortId>` branch created off `baseBranch` (never chained). Commits and pushes to `main`, `master`, `develop`, `production`, and `release/*` are refused.
- **Dirty-worktree pre-check:** Before claiming a pending queue item, ThirdShift checks that the target repository is clean so uncommitted user edits are never mixed in and queue attempts are not wasted.
- **Sensitive-file guard:** Staging or committing `.env`, `.env.*` (except `.env.example`/`.env.sample`/`.env.template`), `*.pem`, `*.key`, `id_rsa*`, `id_ed25519*`, `credentials.json`, `secrets.json`, `.npmrc`, or `.netrc` is blocked with `SENSITIVE_FILE`.
- **Subprocess token isolation & redaction:** `SONAR_TOKEN`, `GROQ_API_KEY`, `GH_TOKEN`, `GITHUB_TOKEN`, and `OMEGA_STORE_KEY` are stripped from worker and local-check subprocess environments, and secret patterns are redacted from errors, transcripts, and JSONL event logs.
- **Headless non-hanging execution:** Tirion runs with `--in-process`, `--prompt -`, `--format result-json`, `--prompt-permission-mode fail-on-ask`, `--access workspace`, and bounded `--timeout`.
- **Draft PRs & idempotent crash recovery:** Pull requests default to `--draft`, and `worker.apply`, `git.commit`, `git.push`, and `gh.create_pr` are each guarded by `IdempotencyLedger` with external reconcilers to prevent duplicate commits or PRs after a crash.
- **PID lockfile:** `thirdshift shift` holds `<stateDir>/.lock` exclusively (`wx`), automatically reclaims dead/stale PIDs, and releases on graceful `SIGINT`/`SIGTERM`.
- **XSS-safe, zero-JS HTML reports:** Morning reports escape all dynamic content, restrict `href` attributes strictly to `http:`/`https:`, and include zero external assets or `<script>` tags.

---

## Windows Notes

- **Atomic file writes:** Sibling temp file + `rename` with bounded backoff retries for transient Windows `EPERM`/`EBUSY`/`EACCES` locks.
- **No shell interpolation:** `git`, `gh`, `tirion`, and local checks spawn with `shell: false` and `windowsHide: true`. Multiline prompts (`tirion --prompt -`) and PR bodies (`gh pr create --body-file -`) stream over `stdin` to avoid Windows argv length and escaping limits.
- **Local TypeScript checks:** `LocalCheckScout` invokes `node_modules/typescript/bin/tsc` directly through `process.execPath` so `shell: false` works natively without `.cmd` batch `EINVAL` failures.
- **Process tree cleanup:** On timeout or abort, worker and check child trees are terminated with `taskkill /pid <pid> /T /F` (with fallback to `child.kill()`).
- **Omega run-store compatibility:** If `@future-agi/omega-core`'s encrypted `FileWorkflowRunStore` cannot create its `linkSync` keyfile in a restricted Windows environment, ThirdShift falls back cleanly to writing an atomic JSON run summary under `<runsDir>/workflow-runs/`.

---

## Troubleshooting

- **Provider quota exhausted (`quota_exceeded`):** If Tirion reports `RESOURCE_EXHAUSTED`, daily quota exhaustion, or `refused_before_tokens: true` quota errors, ThirdShift classifies the item as `quota_exceeded` and stops the shift immediately instead of retrying blindly. Switch providers/profiles with `--provider-profile <name>` (or `--model <name>`) and resume once quota resets.
- **Unconfigured SonarQube Quality Gate (`NONE`):** Projects without a New Code baseline return `NONE`. ThirdShift displays `NONE (unconfigured)` honestly in CLI output and Morning Reports without failing unless `--require-quality-gate` is enabled and the gate returns `ERROR`.

---

## Development

```bash
npm run typecheck
npm test
npm run build
```

## License

MIT — see [LICENSE](LICENSE).
