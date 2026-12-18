import assert from "node:assert/strict";
import { execFile, type ChildProcess, type spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  CHECK_PRESETS,
  LocalCheckScout,
  buildLocalCheckFingerprint,
  detectCheckPreset,
  parseGenericDiagnostics,
  parsePytestOutput,
  parseTscOutput,
} from "../src/scouts/local-check-scout.ts";
import { WORK_ITEM_SEVERITIES, WORK_ITEM_SOURCES } from "../src/state/work-item.ts";
import { WorkQueue } from "../src/state/work-queue.ts";

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CLI_ENTRY = path.resolve(__dirname, "..", "src", "bin", "thirdshift.ts");

interface CapturedSpawnOptions {
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
}

function createMockSpawn(outcome: {
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  error?: NodeJS.ErrnoException;
  hang?: boolean;
}): { spawnImpl: typeof spawn; captured: CapturedSpawnOptions[] } {
  const captured: CapturedSpawnOptions[] = [];

  const spawnImpl = ((
    command: string,
    args: readonly string[] = [],
    options?: { env?: NodeJS.ProcessEnv },
  ) => {
    captured.push({ command, args: [...args], env: options?.env });
    const child = new EventEmitter() as ChildProcess & {
      stdout: PassThrough;
      stderr: PassThrough;
      killed: boolean;
      exitCode: number | null;
      kill: () => boolean;
    };
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    child.stdout = stdout;
    child.stderr = stderr;
    child.killed = false;
    child.exitCode = null;
    child.kill = () => {
      child.killed = true;
      child.exitCode = 1;
      setImmediate(() => {
        child.emit("close", 1);
      });
      return true;
    };

    if (outcome.error !== undefined) {
      setImmediate(() => {
        child.emit("error", outcome.error);
      });
      return child;
    }

    if (outcome.hang) {
      return child;
    }

    setImmediate(() => {
      if (outcome.stdout) stdout.write(outcome.stdout);
      if (outcome.stderr) stderr.write(outcome.stderr);
      stdout.end();
      stderr.end();
      const code = outcome.exitCode ?? 0;
      child.exitCode = code;
      child.emit("close", code);
    });

    return child;
  }) as unknown as typeof spawn;

  return { spawnImpl, captured };
}

describe("LocalCheckScout parsers & helpers", () => {
  it("parseTscOutput parses Windows and POSIX paths, strips repoPath, and preserves TS rule IDs", () => {
    const repoPath = path.resolve("E:\\repos\\demo");
    const output = [
      `src\\utils\\parser.ts(12,5): error TS2345: Argument of type 'string' is not assignable to parameter of type 'number'.`,
      `${repoPath}\\src\\index.ts(44,10): error TS2322: Type 'null' is not assignable to type 'string'.`,
      `src/cli.ts(8,1): warning TS6133: 'unused' is declared but its value is never read.`,
    ].join("\n");

    const findings = parseTscOutput(output, repoPath);
    assert.equal(findings.length, 3);
    assert.equal(findings[0].filePath, "src/utils/parser.ts");
    assert.equal(findings[0].line, 12);
    assert.equal(findings[0].ruleId, "TS2345");
    assert.equal(findings[0].severity, WORK_ITEM_SEVERITIES.high);

    assert.equal(findings[1].filePath, "src/index.ts");
    assert.equal(findings[1].line, 44);
    assert.equal(findings[1].ruleId, "TS2322");

    assert.equal(findings[2].filePath, "src/cli.ts");
    assert.equal(findings[2].severity, WORK_ITEM_SEVERITIES.medium);
  });

  it("parsePytestOutput parses FAILED summaries + location lines without duplicating failures", () => {
    const output = [
      "tests/test_cache.py:42: AssertionError: expected 1 == 2",
      "FAILED tests/test_cache.py::test_eviction - AssertionError: expected 1 == 2",
      "FAILED tests/test_auth.py::test_token_expiry - ValueError: expired",
      "2 failed in 0.45s",
    ].join("\n");

    const findings = parsePytestOutput(output, ".");
    assert.equal(findings.length, 2);
    assert.equal(findings[0].filePath, "tests/test_cache.py");
    assert.equal(findings[0].line, 42);
    assert.equal(findings[0].ruleId, "pytest:test_eviction");
    assert.match(findings[0].message, /AssertionError/);

    assert.equal(findings[1].filePath, "tests/test_auth.py");
    assert.equal(findings[1].ruleId, "pytest:test_token_expiry");
  });

  it("parseGenericDiagnostics handles Windows drive letters safely without splitting on drive colon", () => {
    const repoPath = path.resolve("E:\\repo");
    const output = [
      `${repoPath}\\src\\a.ts:10:2: error: Unexpected token`,
      `lib/b.py:25: warning [W0611]: Unused import`,
    ].join("\n");

    const findings = parseGenericDiagnostics(output, repoPath);
    assert.equal(findings.length, 2);
    assert.equal(findings[0].filePath, "src/a.ts");
    assert.equal(findings[0].line, 10);
    assert.equal(findings[0].severity, WORK_ITEM_SEVERITIES.high);

    assert.equal(findings[1].filePath, "lib/b.py");
    assert.equal(findings[1].line, 25);
    assert.equal(findings[1].ruleId, "W0611");
    assert.equal(findings[1].severity, WORK_ITEM_SEVERITIES.medium);

    // Bracketed and unbracketed rule IDs (including colons inside rule IDs)
    const ruleVariants = parseGenericDiagnostics(
      [
        "src/a.ts:10:2: error TS2345: Type mismatch",
        "src/a.ts:10:2: error typescript:S8786: Bad regex",
        "src/a.ts:10:2: error [typescript:S8786]: Bad regex",
      ].join("\n"),
      repoPath,
    );
    assert.equal(ruleVariants.length, 3);
    assert.equal(ruleVariants[0].ruleId, "TS2345");
    assert.equal(ruleVariants[0].message, "Type mismatch");
    assert.equal(ruleVariants[1].ruleId, "typescript:S8786");
    assert.equal(ruleVariants[1].message, "Bad regex");
    assert.equal(ruleVariants[2].ruleId, "typescript:S8786");
    assert.equal(ruleVariants[2].message, "Bad regex");

    // Malformed mismatched brackets are rejected cleanly
    assert.deepEqual(parseGenericDiagnostics("src/a.ts:10:2: error [TS2345: Missing bracket", repoPath), []);
    assert.deepEqual(
      parseGenericDiagnostics("src/a.ts:10:2: error TS2345]: Missing open bracket", repoPath),
      [],
    );

    // Long malformed colon-heavy input completes cleanly in linear time without backtracking
    const longMalformed = `${"a:1:2:".repeat(10_000)} error ${"x".repeat(10_000)}`;
    assert.deepEqual(parseGenericDiagnostics(longMalformed, repoPath), []);
  });

  it("detectCheckPreset detects tsconfig.json (tsc), pyproject.toml (pytest), and returns null on empty dir", async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "thirdshift-preset-detect-"));
    t.after(async () => {
      await rm(root, { recursive: true, force: true });
    });

    const tsDir = path.join(root, "ts-proj");
    await mkdir(tsDir, { recursive: true });
    await writeFile(path.join(tsDir, "tsconfig.json"), "{}", "utf8");
    const tsDetected = await detectCheckPreset(tsDir);
    assert.equal(tsDetected?.preset, "tsc");
    assert.ok(tsDetected?.args.includes("--noEmit"));

    const pyDir = path.join(root, "py-proj");
    await mkdir(pyDir, { recursive: true });
    await writeFile(path.join(pyDir, "pyproject.toml"), "[tool.pytest.ini_options]\n", "utf8");
    const pyDetected = await detectCheckPreset(pyDir);
    assert.equal(pyDetected?.preset, "pytest");
    assert.deepEqual(pyDetected?.args, ["-q", "--tb=short"]);

    const emptyDir = path.join(root, "empty-proj");
    await mkdir(emptyDir, { recursive: true });
    assert.equal(await detectCheckPreset(emptyDir), null);
  });

  it("buildLocalCheckFingerprint is deterministic and distinguishes distinct errors on the same line", () => {
    const a = buildLocalCheckFingerprint(
      {
        filePath: "src/app.ts",
        line: 10,
        ruleId: "TS2345",
        message: "Error A",
        severity: "high",
        type: "reliability",
      },
      "tsc",
    );
    const a2 = buildLocalCheckFingerprint(
      {
        filePath: "src/app.ts",
        line: 10,
        ruleId: "TS2345",
        message: "Error A",
        severity: "high",
        type: "reliability",
      },
      "tsc",
    );
    const b = buildLocalCheckFingerprint(
      {
        filePath: "src/app.ts",
        line: 10,
        ruleId: "TS2345",
        message: "Error B",
        severity: "high",
        type: "reliability",
      },
      "tsc",
    );

    assert.equal(a, a2);
    assert.notEqual(a, b);
  });
});

describe("LocalCheckScout.discover() & offline CLI smoke", () => {
  it("returns [] on exit 0, maps & deduplicates non-zero tsc findings, and strips orchestrator tokens from env", async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "thirdshift-local-scout-"));
    t.after(async () => {
      await rm(root, { recursive: true, force: true });
    });

    // Exit 0 => []
    const okMock = createMockSpawn({ exitCode: 0, stdout: "" });
    const okScout = new LocalCheckScout({
      preset: CHECK_PRESETS.tsc,
      command: "tsc",
      spawnImpl: okMock.spawnImpl,
      env: {
        PATH: process.env.PATH,
        SONAR_TOKEN: "squ_secret_12345678",
        GH_TOKEN: "ghp_secret_12345678",
        GROQ_API_KEY: "gsk_secret_12345678",
        SAFE_VAR: "keep",
      },
    });
    assert.deepEqual(await okScout.discover({ repoPath: root }), []);
    assert.equal(okMock.captured[0].env?.SONAR_TOKEN, undefined);
    assert.equal(okMock.captured[0].env?.GH_TOKEN, undefined);
    assert.equal(okMock.captured[0].env?.GROQ_API_KEY, undefined);
    assert.equal(okMock.captured[0].env?.SAFE_VAR, "keep");

    // Non-zero tsc output => mapped items & idempotent WorkQueue enqueue
    const failMock = createMockSpawn({
      exitCode: 2,
      stdout: [
        "src/a.ts(5,3): error TS2322: Type 'number' is not assignable to type 'string'.",
        "src/a.ts(5,12): error TS2345: Argument of type 'boolean' is not assignable to parameter of type 'string'.",
      ].join("\n"),
    });
    const failScout = new LocalCheckScout({
      preset: CHECK_PRESETS.tsc,
      command: "tsc",
      spawnImpl: failMock.spawnImpl,
    });

    const items = await failScout.discover({ repoPath: root });
    assert.equal(items.length, 2);
    assert.equal(items[0].source, WORK_ITEM_SOURCES.check);
    assert.equal(items[0].ruleId, "TS2322");

    const queue = new WorkQueue(path.join(root, "state"));
    await queue.load();
    const batch1 = await queue.enqueueMany(items);
    assert.equal(batch1.added.length, 2);
    const batch2 = await queue.enqueueMany(items);
    assert.equal(batch2.added.length, 0);
    assert.equal(batch2.skipped.length, 2);
  });

  it("emits 1 redacted fallback finding on unparseable crash and surfaces ENOENT & timeout cleanly", async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "thirdshift-local-errors-"));
    t.after(async () => {
      await rm(root, { recursive: true, force: true });
    });

    const secretToken = "squ_crash_secret_987654321";
    const crashScout = new LocalCheckScout({
      preset: CHECK_PRESETS.custom,
      command: "mycheck",
      spawnImpl: createMockSpawn({
        exitCode: 1,
        stderr: `Segmentation fault while reading ${secretToken}`,
      }).spawnImpl,
      env: { SONAR_TOKEN: secretToken },
    });

    const fallbackItems = await crashScout.discover({ repoPath: root });
    assert.equal(fallbackItems.length, 1);
    assert.ok(!fallbackItems[0].description.includes(secretToken));
    assert.match(fallbackItems[0].description, /\[REDACTED\]/);

    // ENOENT
    const enoentErr = Object.assign(new Error("spawn missing ENOENT"), { code: "ENOENT" });
    const missingToolScout = new LocalCheckScout({
      preset: CHECK_PRESETS.custom,
      command: "nonexistent-tool",
      spawnImpl: createMockSpawn({ error: enoentErr }).spawnImpl,
    });
    await assert.rejects(() => missingToolScout.discover({ repoPath: root }), /was not found in PATH/);

    // Timeout
    const timeoutScout = new LocalCheckScout({
      preset: CHECK_PRESETS.custom,
      command: "slow-tool",
      timeoutMs: 80,
      spawnImpl: createMockSpawn({ hang: true }).spawnImpl,
    });
    await assert.rejects(() => timeoutScout.discover({ repoPath: root }), /timed out/);
  });

  it("CLI `thirdshift scan --scout local-check` works completely offline with zero SONAR_TOKEN", async (t) => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "thirdshift-cli-local-scan-"));
    t.after(async () => {
      await rm(tempDir, { recursive: true, force: true });
    });

    const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
    delete cleanEnv.SONAR_TOKEN;
    delete cleanEnv.GROQ_API_KEY;

    const { stdout } = await execFileAsync(
      process.execPath,
      [
        CLI_ENTRY,
        "scan",
        "--scout",
        "local-check",
        "--check-preset",
        "custom",
        "--check-cmd",
        process.execPath,
        "--check-arg",
        "-e",
        "--check-arg",
        "process.exit(0)",
        "--repo",
        tempDir,
      ],
      { cwd: tempDir, env: cleanEnv, windowsHide: true },
    );

    assert.match(stdout, /ThirdShift Local Check Scan/);
    assert.match(stdout, /Open Issues:\s+0/);
  });
});
