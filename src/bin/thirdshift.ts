#!/usr/bin/env node

import { rm } from "node:fs/promises";
import path from "node:path";
import { SonarApiError, SonarClient } from "../adapters/sonar-client.ts";
import { ConfigError, loadConfig, type ConfigOverrides } from "../config/load-config.ts";
import { CheckpointError } from "../engine/checkpoint-saver.ts";
import { resumeShiftWorkflow, runShiftWorkflow } from "../engine/workflow.ts";
import { SonarScout } from "../scouts/sonar-scout.ts";
import { IdempotencyLedger } from "../state/ledger.ts";
import {
  WORK_ITEM_SEVERITIES,
  WORK_ITEM_SOURCES,
  WORK_ITEM_TYPES,
  createWorkItem,
  type NewWorkItemInput,
} from "../state/work-item.ts";
import { WorkQueue } from "../state/work-queue.ts";
import { atomicWriteFile } from "../utils/atomic-fs.ts";

const CLI_VERSION = "0.1.0";
const MIN_NODE_MAJOR = 22;
const MIN_NODE_MINOR = 18;

const HELP_TEXT = `thirdshift v${CLI_VERSION} — Autonomous overnight repository maintenance crew

Usage:
  thirdshift <command> [options]

Commands:
  doctor            Validate Node.js version, configuration, and writable state directory
  dry-run           Run the stubbed crash-safe workflow end-to-end without API credentials
  resume <id>       Resume a saved workflow checkpoint by thread ID
  scan              Scan SonarQube Cloud for open issues and quality gate status (read-only by default)

Options:
  --dry-run            Allow missing API credentials during validation
  --thread-id <id>     Thread ID for dry-run (default: demo-<timestamp>)
  --project-key <key>  SonarQube project key for scan (defaults to TARGET_SONAR_PROJECT_KEY)
  --branch <name>      Optional branch name for scan
  --enqueue            Persist discovered scan issues into the local work queue
  --state-dir <dir>    Override state directory path
  --runs-dir <dir>     Override runs directory path
  -v, --version        Print CLI version
  -h, --help           Show this help message
`;

function isNodeVersionSupported(versionString: string): boolean {
  const parts = versionString.split(".").map((part) => Number.parseInt(part, 10));
  const major = parts[0] ?? 0;
  const minor = parts[1] ?? 0;

  if (major > MIN_NODE_MAJOR) {
    return true;
  }
  return major === MIN_NODE_MAJOR && minor >= MIN_NODE_MINOR;
}

function getFlagValue(argv: string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  if (index === -1 || index + 1 >= argv.length) {
    return undefined;
  }
  const value = argv[index + 1];
  return value.startsWith("--") ? undefined : value;
}

async function verifyWritableDirectory(dirPath: string): Promise<void> {
  const probePath = path.join(dirPath, `.thirdshift-doctor-probe-${process.pid}.tmp`);
  await atomicWriteFile(probePath, "ok\n");
  await rm(probePath, { force: true });
}

async function runDoctor(dryRun: boolean): Promise<number> {
  const nodeVersion = process.versions.node;
  const nodeOk = isNodeVersionSupported(nodeVersion);

  console.log(`ThirdShift Doctor (v${CLI_VERSION})`);
  console.log(
    `  [${nodeOk ? "OK" : "FAIL"}] Node.js v${nodeVersion} (requires >=${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.0)`,
  );

  if (!nodeOk) {
    console.error("Node.js version is below the minimum supported version.");
    return 1;
  }

  let config;
  try {
    config = await loadConfig({ cliOverrides: dryRun ? { dryRun: true } : {} });
  } catch (error: unknown) {
    if (error instanceof ConfigError) {
      console.error(`  [FAIL] Configuration (${error.field}): ${error.message}`);
      return 1;
    }
    throw error;
  }

  console.log(`  [OK] Configuration loaded (mode: ${config.dryRun ? "dry-run" : "live"})`);
  console.log(`       targetRepoPath: ${config.targetRepoPath}`);
  console.log(`       stateDir:       ${config.stateDir}`);
  console.log(`       runsDir:        ${config.runsDir}`);
  console.log(`       SONAR_TOKEN:    ${config.sonarToken ? "[set]" : "[not set]"}`);
  console.log(`       GROQ_API_KEY:   ${config.groqApiKey ? "[set]" : "[not set]"}`);

  try {
    await verifyWritableDirectory(config.stateDir);
    console.log(`  [OK] State directory is writable: ${config.stateDir}`);
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(`  [FAIL] State directory is not writable (${config.stateDir}): ${reason}`);
    return 1;
  }

  console.log("All doctor checks passed.");
  return 0;
}

async function loadDryRunDirectories(argv: string[]): Promise<{ stateDir: string; runsDir: string }> {
  const overrides: ConfigOverrides = { dryRun: true };
  const stateDirFlag = getFlagValue(argv, "--state-dir");
  const runsDirFlag = getFlagValue(argv, "--runs-dir");

  if (stateDirFlag !== undefined) {
    overrides.stateDir = stateDirFlag;
  }
  if (runsDirFlag !== undefined) {
    overrides.runsDir = runsDirFlag;
  }

  const config = await loadConfig({ cliOverrides: overrides });
  return { stateDir: config.stateDir, runsDir: config.runsDir };
}

async function runDryRunCommand(argv: string[]): Promise<number> {
  let dirs: { stateDir: string; runsDir: string };
  try {
    dirs = await loadDryRunDirectories(argv);
  } catch (error: unknown) {
    if (error instanceof ConfigError) {
      console.error(`Configuration error (${error.field}): ${error.message}`);
      return 1;
    }
    throw error;
  }

  const threadId = getFlagValue(argv, "--thread-id") ?? `demo-${Date.now()}`;
  const workQueue = new WorkQueue(dirs.stateDir);
  await workQueue.load();
  const ledger = new IdempotencyLedger(dirs.stateDir);
  await ledger.load();

  const demoItem = createWorkItem({
    id: `demo-${threadId}`,
    fingerprint: `manual:demo:${threadId}`,
    source: WORK_ITEM_SOURCES.manual,
    type: WORK_ITEM_TYPES.maintainability,
    severity: WORK_ITEM_SEVERITIES.medium,
    title: "Demo crash-safe maintenance item",
    description: "Offline deterministic dry-run workflow verification.",
    filePath: "src/demo.ts",
    line: 1,
  });

  console.log(`ThirdShift Dry-Run (thread: ${threadId})`);
  const result = await runShiftWorkflow(
    { threadId, workItem: demoItem },
    {
      stateDir: dirs.stateDir,
      runsDir: dirs.runsDir,
      workQueue,
      ledger,
      hooks: {
        onStepCompleted: (stepId) => {
          console.log(`  [STEP] completed: ${stepId}`);
        },
      },
    },
  );

  console.log(`  status:     ${result.status}`);
  console.log(`  checkpoint: ${result.checkpointPath}`);
  console.log(`  ledger:     ${JSON.stringify(ledger.getStats())}`);
  console.log(`  queue:      ${JSON.stringify(workQueue.getStats())}`);
  return result.status === "succeeded" ? 0 : 1;
}

async function runResumeCommand(argv: string[]): Promise<number> {
  const threadId = argv[1];
  if (threadId === undefined || threadId.startsWith("--")) {
    console.error("Missing required <thread-id>. Usage: thirdshift resume <thread-id> [--state-dir <dir>] [--runs-dir <dir>]");
    return 1;
  }

  let dirs: { stateDir: string; runsDir: string };
  try {
    dirs = await loadDryRunDirectories(argv);
  } catch (error: unknown) {
    if (error instanceof ConfigError) {
      console.error(`Configuration error (${error.field}): ${error.message}`);
      return 1;
    }
    throw error;
  }

  const workQueue = new WorkQueue(dirs.stateDir);
  await workQueue.load();
  const ledger = new IdempotencyLedger(dirs.stateDir);
  await ledger.load();

  console.log(`ThirdShift Resume (thread: ${threadId})`);
  try {
    const result = await resumeShiftWorkflow(threadId, {
      stateDir: dirs.stateDir,
      runsDir: dirs.runsDir,
      workQueue,
      ledger,
      hooks: {
        onStepCompleted: (stepId) => {
          console.log(`  [STEP] completed: ${stepId}`);
        },
      },
    });

    console.log(`  status:     ${result.status}`);
    console.log(`  checkpoint: ${result.checkpointPath}`);
    console.log(`  ledger:     ${JSON.stringify(ledger.getStats())}`);
    console.log(`  queue:      ${JSON.stringify(workQueue.getStats())}`);
    return result.status === "succeeded" ? 0 : 1;
  } catch (error: unknown) {
    if (error instanceof CheckpointError) {
      console.error(`Resume failed (${error.code}): ${error.message}`);
      return 1;
    }
    throw error;
  }
}

function summarizeDiscoveredItems(items: readonly NewWorkItemInput[]): {
  bySeverity: Record<string, number>;
  byType: Record<string, number>;
} {
  const bySeverity: Record<string, number> = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
  };
  const byType: Record<string, number> = {
    security: 0,
    reliability: 0,
    maintainability: 0,
  };

  for (const item of items) {
    bySeverity[item.severity] = (bySeverity[item.severity] ?? 0) + 1;
    byType[item.type] = (byType[item.type] ?? 0) + 1;
  }

  return { bySeverity, byType };
}

async function runScanCommand(argv: string[]): Promise<number> {
  const stateDirFlag = getFlagValue(argv, "--state-dir");
  const projectKeyFlag = getFlagValue(argv, "--project-key");
  const branchFlag = getFlagValue(argv, "--branch");
  const shouldEnqueue = argv.includes("--enqueue");

  const overrides: ConfigOverrides = { dryRun: true };
  if (stateDirFlag !== undefined) {
    overrides.stateDir = stateDirFlag;
  }

  let config;
  try {
    config = await loadConfig({ cliOverrides: overrides });
  } catch (error: unknown) {
    if (error instanceof ConfigError) {
      console.error(`Configuration error (${error.field}): ${error.message}`);
      return 1;
    }
    throw error;
  }

  if (config.sonarToken === null) {
    console.error("Missing required SONAR_TOKEN. Set SONAR_TOKEN in your environment or .env file.");
    return 1;
  }

  const projectKey = (projectKeyFlag ?? config.targetSonarProjectKey).trim();
  if (projectKey.length === 0) {
    console.error(
      "Missing SonarQube project key. Pass --project-key <key> or set TARGET_SONAR_PROJECT_KEY.",
    );
    return 1;
  }

  const client = new SonarClient({ token: config.sonarToken });
  const scout = new SonarScout(client, { projectKey, branch: branchFlag });

  console.log(
    `ThirdShift Sonar Scan (project: ${projectKey}${branchFlag ? `, branch: ${branchFlag}` : ""})`,
  );

  try {
    const [items, qualityGate] = await Promise.all([
      scout.discover({
        repoPath: config.targetRepoPath,
        projectKey,
        branch: branchFlag,
      }),
      client.getQualityGateStatus({
        projectKey,
        branch: branchFlag,
      }),
    ]);

    console.log(`  Quality Gate: ${qualityGate.status}`);
    const failingConditions = qualityGate.conditions.filter((cond) => cond.status !== "OK");
    for (const cond of failingConditions) {
      console.log(
        `    - ${cond.metricKey}: ${cond.status} (actual=${cond.actualValue ?? "n/a"}, threshold=${cond.errorThreshold ?? "n/a"})`,
      );
    }

    const summary = summarizeDiscoveredItems(items);
    console.log(`  Open Issues:  ${items.length}`);
    console.log(`  By Severity:  ${JSON.stringify(summary.bySeverity)}`);
    console.log(`  By Type:      ${JSON.stringify(summary.byType)}`);

    const topItems = items.slice(0, 10);
    if (topItems.length > 0) {
      console.log(`  Top Findings (showing ${topItems.length} of ${items.length}):`);
      for (const item of topItems) {
        const location = item.line !== undefined ? `${item.filePath ?? ""}:${item.line}` : (item.filePath ?? "");
        console.log(`    [${item.severity.toUpperCase()}][${item.type}] ${location} — ${item.title}`);
      }
    }

    if (shouldEnqueue) {
      const queue = new WorkQueue(config.stateDir);
      await queue.load();
      const batch = await queue.enqueueMany(items);
      console.log(
        `  Queue Update: added=${batch.added.length}, deduplicated=${batch.skipped.length}, total=${queue.getStats().total}`,
      );
    } else {
      console.log("  Queue Update: read-only mode (pass --enqueue to persist findings)");
    }

    return 0;
  } catch (error: unknown) {
    if (error instanceof SonarApiError) {
      console.error(`SonarQube scan failed (${error.code}): ${error.message}`);
      return 1;
    }
    throw error;
  }
}

async function main(argv: string[]): Promise<number> {
  if (argv.includes("--version") || argv.includes("-v")) {
    console.log(CLI_VERSION);
    return 0;
  }

  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
    console.log(HELP_TEXT);
    return 0;
  }

  const command = argv[0];
  if (command === "doctor") {
    const dryRun = argv.includes("--dry-run");
    return runDoctor(dryRun);
  }
  if (command === "dry-run") {
    return runDryRunCommand(argv);
  }
  if (command === "resume") {
    return runResumeCommand(argv);
  }
  if (command === "scan") {
    return runScanCommand(argv);
  }

  console.error(`Unknown command: ${command}`);
  console.error("Run 'thirdshift --help' for usage.");
  return 1;
}

const exitCode = await main(process.argv.slice(2));
process.exitCode = exitCode;
