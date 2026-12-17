#!/usr/bin/env node

import { rm } from "node:fs/promises";
import path from "node:path";
import { ConfigError, loadConfig } from "../config/load-config.ts";
import { atomicWriteFile } from "../utils/atomic-fs.ts";

const CLI_VERSION = "0.1.0";
const MIN_NODE_MAJOR = 22;
const MIN_NODE_MINOR = 18;

const HELP_TEXT = `thirdshift v${CLI_VERSION} — Autonomous overnight repository maintenance crew

Usage:
  thirdshift <command> [options]

Commands:
  doctor            Validate Node.js version, configuration, and writable state directory

Options:
  --dry-run         Allow missing API credentials during validation
  -v, --version     Print CLI version
  -h, --help        Show this help message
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

async function verifyWritableDirectory(dirPath: string): Promise<void> {
  const probePath = path.join(dirPath, `.thirdshift-doctor-probe-${process.pid}.tmp`);
  await atomicWriteFile(probePath, "ok\n");
  await rm(probePath, { force: true });
}

async function runDoctor(dryRun: boolean): Promise<number> {
  const nodeVersion = process.versions.node;
  const nodeOk = isNodeVersionSupported(nodeVersion);

  console.log(`ThirdShift Doctor (v${CLI_VERSION})`);
  console.log(`  [${nodeOk ? "OK" : "FAIL"}] Node.js v${nodeVersion} (requires >=${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.0)`);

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

  console.error(`Unknown command: ${command}`);
  console.error("Run 'thirdshift --help' for usage.");
  return 1;
}

const exitCode = await main(process.argv.slice(2));
process.exitCode = exitCode;
