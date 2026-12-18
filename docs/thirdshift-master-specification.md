# ThirdShift — Master Engineering Specification

**Project:** ThirdShift (Autonomous Overnight Repo Maintenance Crew)\
**Hackathon:** WeMakeDevs Night Shift (Sponsored by Sonar & Future AGI)\
**Deadline:** Wed, Dec 23, 2026 — 11:59 PM IST\
**Core Stack:** Node.js (≥ 22.18 ESM) · Future AGI Omega · Sonar Tirion (CLI + Vortex) · SonarQube Cloud

---

## 1. Product Requirements Document (PRD)

### 1.1 Problem Statement

Every engineering team accumulates high-friction, low-glamour maintenance chores: SonarQube code smells and security hotspots, flaky tests that fail intermittently in CI, and README/API documentation drifting out of sync with code. While AI coding agents can fix these issues, teams cannot trust them to run unattended overnight because:

1. Long-running processes crash or hang waiting for human input at 3:00 AM.
2. Unchecked AI edits introduce regressions, security bugs, or duplicate Pull Requests.
3. Engineers wake up to noisy raw logs instead of an actionable, honest handover.

### 1.2 Product Vision

**ThirdShift** is a crash-safe, unattended overnight maintenance daemon for GitHub repositories. You clock out, leave it running for 6+ hours, and wake up to:

* Isolated, verified Pull Requests that only open after passing tests and the **SonarQube Quality Gate**.
* Zero duplicated work or corrupted Git state—even if the process is hard-killed (`SIGKILL`) mid-task.
* A clean, honest **Morning Handover Report** detailing what shipped, what recovered from a crash, what failed/was skipped, and total token/dollar cost.

### 1.3 Target Users

Platform engineers, SREs, and software developers maintaining active TypeScript/JavaScript repositories.

### 1.4 Core Architecture: "1 Engine, 3 Scouts"

Instead of three disconnected bots, ThirdShift uses **one durable Omega execution engine** fed by **three pluggable read-only Scouts**:

1. **Sonar Scout (MVP / Core):** Polls SonarQube Cloud for open, safe-to-fix bugs, code smells, and security hotspots.
2. **Flake Scout (Phase 2):** Runs the target test suite in repeated batches to statistically detect intermittent failures, then verifies fixes with a 20x stress run.
3. **Docs Scout (Phase 3):** Compares exported functions/CLI flags against `README.md` and executes code snippets to detect and repair drift.

### 1.5 Success Criteria (Hackathon Alignment)

* **Qualifying Gate:** Public GitHub repo built with Tirion, SonarQube Cloud Quality Gate passing on `main`, 6+ hour unattended run log in `runs/`, passing pull-the-plug crash recovery test, and ≤ 3-minute demo video.
* **"Best" Tier Integration (20-pt Tie-Breaker):** Omega programmatically invokes Tirion (`tirion --prompt ... --json`) for every code edit and blocks PR creation until tests and SonarQube pass.
* **Best Morning Report Bonus:** Dark-mode single-page HTML dashboard (`runs/morning-report.html`) + optional Discord/Slack webhook summary that honestly reports both wins and failures.

---

## 2. Technical Requirements Document (TRD)

### 2.1 Runtime & Dependencies

* **Runtime:** Node.js `>= 22.18.0` (ES Modules).
* **Omega Packages (STRICT):**
  * `@future-agi/omega-core`
  * `@future-agi/omega-sdk`
  * `@future-agi/omega-memory`
  * *(Never install anything from the `@omega/*` npm scope.)*
* **CLI Tools Required on Host:**
  * `tirion` (authenticated + configured with `/config vortex`)
  * `git` & `gh` (GitHub CLI, authenticated for PR creation)
* **Reference Patterns (from `github.com/future-agi/omega`):**
  * `examples/cookbook/39-crash-safe-workflow` — Durable disk checkpointing per superstep.
  * `examples/cookbook/41-nightly-scheduled-agent` — Unattended overnight loop/schedule.
  * `examples/cookbook/42-saga-idempotency` — Idempotency keys for external side effects (Git branches, PRs).
  * `examples/cookbook/52-supervise-cli-subagents` — `CommandSubagentRunner` & `SubagentSupervisor` for headless Tirion execution.

### 2.2 Non-Functional Requirements & Guardrails

* **Zero-Hang Guarantee:** All headless Tirion calls MUST use:

  ```bash
  tirion --prompt "<task>" --json --timeout 300 --prompt-permission-mode fail-on-ask
  ```

  This guarantees Tirion exits cleanly with a non-zero code instead of hanging indefinitely waiting for human approval.
* **Branch Isolation:** ThirdShift NEVER pushes directly to `main`. Every `WorkItem` executes on `thirdshift/<work-item-id>`.
* **Cost Ceiling:** Enforce a hard run budget (`MAX_RUN_USD`, default `$5.00`) tracked via Omega's `spendBudget` and Tirion's `--json` usage payload.
* **Retry Cap:** Maximum `2` fix attempts per `WorkItem`. If verification still fails, mark as `SKIPPED_FAILED`, clean up the working tree, log the honest reason, and move to the next item.
* **Security:** Zero hardcoded secrets. All tokens (`SONAR_TOKEN`, `GITHUB_TOKEN`, LLM keys) loaded via `.env` (with `.env.example` committed).

---

## 3. Application Flow

### 3.1 End-to-End Night Shift Lifecycle

```text
[1. BOOT & RECOVERY CHECK]
   │
   ├── Read state/checkpoint.json & state/queue.json
   ├── Incomplete WorkItem found?
   │     ├── YES ──► Log CRASH_RECOVERED event (timestamp + resumed step)
   │     │           Resume exact incomplete step (skip completed steps)
   │     └── NO  ──► Start fresh shift cycle
   ▼
[2. DISCOVERY PHASE — Parallel Read-Only Scouts (Omega Fan-Out)]
   │
   ├── Sonar Scout  ──► Fetch open SonarQube issues
   ├── Flake Scout  ──► Run N test iterations, flag intermittent fails
   └── Docs Scout   ──► Diff exports vs README / run doc snippets
   │
   ▼ (Deduplicate & persist to state/queue.json)
[3. EXECUTION LOOP — Sequential per WorkItem (No Git Conflicts)]
   │
   ├── Step A: PREPARE_BRANCH (Idempotent)
   │     └── Checkout clean `thirdshift/<item-id>` from `main`
   │
   ├── Step B: FIX_WITH_TIRION (Checkpointed)
   │     └── Omega CommandSubagentRunner invokes `tirion --prompt ... --json`
   │     └── Capture `session_id`, `outcome`, `usage` (tokens + USD)
   │
   ├── Step C: VERIFY_QUALITY (Checkpointed)
   │     ├── Run repo unit tests (+ 20x stress test if scoutType === "flake")
   │     └── Check SonarQube Quality Gate status
   │     ├── FAIL & retries < 2 ──► Feed error back to Tirion (`--resume <session_id>`)
   │     └── FAIL & retries >= 2 ─► Mark SKIPPED_FAILED, revert branch, next item
   │
   ├── Step D: PUBLISH_PR (Idempotent via state/side-effects.jsonl)
   │     ├── Check idempotency key `pr:<item-id>`
   │     └── If not already executed ──► `git push` + `gh pr create` + journal key
   │
   ▼ (Repeat until queue empty, shift duration reached, or budget cap hit)
[4. HANDOVER PHASE — Morning Report]
   │
   ├── Generate `runs/morning-report.html` (Dark-mode executive dashboard)
   ├── Finalize `runs/night-shift.log` & `runs/events.jsonl`
   └── Optional: Send summary to Discord/Slack webhook
```

### 3.2 Pull-the-Plug Crash Recovery Flow

1. During Step B or Step C, the user (or judge) sends `SIGKILL` / closes the terminal.
2. Because every step transition flushes atomically to `state/checkpoint.json` and `state/side-effects.jsonl`:
   * On restart, ThirdShift detects `status: "IN_PROGRESS"` for `item-id` at `step: "VERIFY_QUALITY"`.
   * It does **not** re-run Discovery or re-invoke Tirion for already-completed edits.
   * It logs `CRASH_RECOVERED` with the downtime gap, resumes `VERIFY_QUALITY`, and checks the idempotency journal before opening any PR.

---

## 4. Backend & Persistence Schemas (Disk-Backed JSON / JSONL)

All persistent state lives under `state/` (gitignored except `.gitkeep`), and all audit logs/reports live under `runs/`.

### 4.1 `WorkItem` Schema (`state/queue.json`)

```json
{
  "id": "sonar-AZ1x9k2",
  "scoutType": "sonar",
  "status": "QUEUED | IN_PROGRESS | SHIPPED | SKIPPED_FAILED | PARKED_FOR_HUMAN",
  "priority": 1,
  "targetFile": "src/utils/parser.ts",
  "summary": "Fix ReDoS vulnerability in regex (typescript:S5852)",
  "evidence": {
    "ruleId": "typescript:S5852",
    "line": 42,
    "details": "Make sure the regex used here cannot lead to denial of service."
  },
  "branchName": "thirdshift/sonar-AZ1x9k2",
  "attempts": 0,
  "tirionSessionId": null,
  "prUrl": null,
  "failureReason": null,
  "costUsd": 0.0,
  "createdAt": "2026-12-18T00:05:00.000Z",
  "updatedAt": "2026-12-18T00:05:00.000Z"
}
```

### 4.2 `Checkpoint` Schema (`state/checkpoint.json`)

```json
{
  "shiftId": "shift-2026-12-18",
  "startedAt": "2026-12-18T00:00:00.000Z",
  "lastHeartbeatAt": "2026-12-18T03:12:04.000Z",
  "activeWorkItemId": "sonar-AZ1x9k2",
  "currentStep": "PREPARE_BRANCH | FIX_WITH_TIRION | VERIFY_QUALITY | PUBLISH_PR | IDLE",
  "completedStepsForActiveItem": ["PREPARE_BRANCH", "FIX_WITH_TIRION"],
  "totalSpendUsd": 0.42,
  "crashRecoveryCount": 1
}
```

### 4.3 `SideEffectJournal` Schema (`state/side-effects.jsonl`)

Append-only JSONL to guarantee external side effects never duplicate after a crash:

```jsonl
{"key":"branch:sonar-AZ1x9k2","action":"CREATE_BRANCH","status":"DONE","timestamp":"2026-12-18T03:10:00.000Z"}
{"key":"pr:sonar-AZ1x9k2","action":"CREATE_PR","status":"DONE","meta":{"prUrl":"https://github.com/user/repo/pull/14"},"timestamp":"2026-12-18T03:15:22.000Z"}
```

### 4.4 `RunEvent` Schema (`runs/events.jsonl`)

Structured telemetry backing both `runs/night-shift.log` and `runs/morning-report.html`:

```json
{"ts":"2026-12-18T03:13:01.000Z","level":"WARN","event":"CRASH_RECOVERED","workItemId":"sonar-AZ1x9k2","message":"Process restarted after 57s gap; resuming at step VERIFY_QUALITY"}
```

---

## 5. Implementation Plan (Mini-Phases for Team-Lead Delegation)

**Workflow Rule:** For every mini-phase below, we paste a scoped prompt into **Tirion** (with `/config vortex` active). Tirion plans and writes the code; we review the diff, verify tests + SonarQube checks, and commit to GitHub.

### Phase 0: Environment & Repo Bootstrap (Manual Setup)

* Verify Node.js ≥ 22.18, install Tirion + Omega CLI, star `future-agi/omega`.
* Create public GitHub repo `thirdshift` with `LICENSE` (MIT) and `docs/THIRDSHIFT_SPEC.md`.
* Connect repo to SonarQube Cloud and bind Tirion via `/config vortex`.

### Phase 1: Project Skeleton & Durable State Layer

* **Goal:** Initialize ESM Node.js project with `@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory`.
* **Deliverables:**
  * `src/config.js` (env validation + defaults)
  * `src/state/store.js` (atomic read/write for `queue.json`, `checkpoint.json`, `side-effects.jsonl`)
  * `src/logger.js` (dual writer to `runs/events.jsonl` and human-readable `runs/night-shift.log`)
  * `.env.example` & basic unit tests for atomic checkpointing.
* **Lead Review Gate:** Verify zero `@omega/*` packages, atomic file writes (write temp + rename), and green SonarQube check.

### Phase 2: Headless Tirion Subagent & Git Safety Layer

* **Goal:** Wire Omega's `CommandSubagentRunner` / `SubagentSupervisor` (Cookbook 52) to execute Tirion headlessly.
* **Deliverables:**
  * `src/workers/tirion-runner.js` (invokes `tirion --prompt ... --json --timeout 300 --prompt-permission-mode fail-on-ask`, parses `session_id`, `outcome`, and `usage`).
  * `src/workers/git-ops.js` (idempotent branch checkout, commit, push, `gh pr create`, and rollback on failure).
* **Lead Review Gate:** Test a dry-run headless Tirion call on a dummy file and verify JSON parsing + timeout handling.

### Phase 3: Core Omega Engine + Sonar Scout (MVP Complete)

* **Goal:** Build the crash-safe state machine and connect the first real Scout.
* **Deliverables:**
  * `src/scouts/sonar-scout.js` (fetches open issues from SonarQube Cloud API, filters safe-to-fix rules, enqueues `WorkItem`s).
  * `src/verifier/quality-gate.js` (runs repo tests + polls SonarQube Quality Gate).
  * `src/engine/runner.js` (Omega workflow loop with checkpoint resume, retry cap, budget cap, and `PAUSE_FOR_DRILL=1` hook for demoing crash recovery).
* **Lead Review Gate:** Run the **Pull-the-Plug Test** manually (`Ctrl+C` / kill terminal mid-job, restart, verify resume without duplicate PRs).

### Phase 4: Morning Handover Report Generator

* **Goal:** Build the bonus-prize-worthy Morning Report.
* **Deliverables:**
  * `src/reporter/morning-report.js` (reads `state/queue.json` + `runs/events.jsonl` and renders a sleek dark-mode `runs/morning-report.html` with 3 sections: **Shipped & Verified**, **Crashed & Recovered**, **Skipped / Honest Failures**, plus total cost/time).
  * Optional Discord/Slack webhook notifier.
* **Lead Review Gate:** Open `runs/morning-report.html` in browser and verify it looks sharp on desktop for the demo video.

### Phase 5: Plug-in Scouts (Flake Scout & Docs Scout)

* **Goal:** Expand from 1 Scout to all 3 Scouts using the exact same `WorkItem` queue.
* **Deliverables:**
  * `src/scouts/flake-scout.js` (runs test suite N times, detects intermittent fails, triggers 20x stress verification in Verifier).
  * `src/scouts/docs-scout.js` (checks exported symbols/CLI flags vs `README.md` and flags drift).
* **Lead Review Gate:** Verify all 3 scouts run cleanly in parallel fan-out and feed the unified queue.

### Phase 6: 6-Hour Unattended Shift, Demo Video & Submission

* **Goal:** Execute the real overnight run and package the submission.
* **Deliverables:**
  * Real 6–8 hour unattended run log committed in `runs/`.
  * Passing SonarQube Cloud Quality Gate on `main`.
  * ≤ 3-minute demo video (Tirion + Vortex build → ThirdShift running → live pull-the-plug recovery → Morning Report).
  * X + LinkedIn posts tagging Sonar, Future AGI, and WeMakeDevs + sponsor feedback form.