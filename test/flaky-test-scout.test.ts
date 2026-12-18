import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { GitAdapter, buildBranchName } from "../src/adapters/git-adapter.ts";
import { SHIFT_RUN_STATUSES, runOneShiftItem } from "../src/engine/shift-runner.ts";
import {
  FLAKY_PRESETS,
  FlakyTestScout,
  aggregateFlakyFindings,
  buildFlakyFingerprint,
  detectFlakyPreset,
  parseNodeTapOutcomes,
  parsePytestVerboseOutcomes,
  type TestCaseOutcome,
} from "../src/scouts/flaky-test-scout.ts";
import {
  WORK_ITEM_SEVERITIES,
  WORK_ITEM_SOURCES,
  WORK_ITEM_TYPES,
  createWorkItem,
} from "../src/state/work-item.ts";
import { WorkQueue } from "../src/state/work-queue.ts";
import {
  WORKER_STATUSES,
  buildFixPrompt,
  type AgentWorker,
  type WorkerTask,
} from "../src/workers/agent-worker.ts";

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CLI_ENTRY = path.resolve(__dirname, "..", "src", "bin", "thirdshift.ts");

async function gitRaw(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd, windowsHide: true });
  return stdout.trim();
}

async function createTempGitFixture(): Promise<{
  root: string;
  repoDir: string;
  stateDir: string;
  runsDir: string;
}> {
  const root = await mkdtemp(path.join(os.tmpdir(), "thirdshift-flaky-runner-"));
  const bareDir = path.join(root, "remote.git");
  const repoDir = path.join(root, "repo");
  const stateDir = path.join(root, "state");
  const runsDir = path.join(root, "runs");

  await mkdir(bareDir, { recursive: true });
  await gitRaw(bareDir, ["init", "--bare", "--initial-branch=main"]);
  await gitRaw(root, ["clone", bareDir, repoDir]);
  await gitRaw(repoDir, ["config", "user.name", "ThirdShift Flaky Test"]);
  await gitRaw(repoDir, ["config", "user.email", "test@example.invalid"]);

  await writeFile(path.join(repoDir, "counter.js"), "export const stable = false;\n", "utf8");
  await gitRaw(repoDir, ["add", "counter.js"]);
  await gitRaw(repoDir, ["commit", "-m", "chore: initial commit"]);
  await gitRaw(repoDir, ["push", "-u", "origin", "main"]);

  return { root, repoDir, stateDir, runsDir };
}

describe("FlakyTestScout parsers and aggregation", () => {
  it("parses nested node:test TAP output without double-counting suites", () => {
    const repoPath = path.resolve("E:/repo/demo");
    const tap = [
      "TAP version 13",
      "# Subtest: test/timer.test.ts",
      "    # Subtest: timer suite",
      "        # Subtest: handles jitter",
      "        not ok 1 - handles jitter",
      "          ---",
      "          duration_ms: 4.12",
      "          type: 'test'",
      `          location: '${path.join(repoPath, "test", "timer.test.ts")}:14:5'`,
      "          failureType: 'testCodeFailure'",
      "          error: 'Expected 10 to equal 20'",
      "          ...",
      "        # Subtest: always passes",
      "        ok 2 - always passes",
      "          ---",
      "          duration_ms: 0.44",
      "          type: 'test'",
      `          location: '${path.join(repoPath, "test", "timer.test.ts")}:25:5'`,
      "          ...",
      "        1..2",
      "    not ok 1 - timer suite",
      "      ---",
      "      duration_ms: 5.0",
      "      type: 'suite'",
      `      location: '${path.join(repoPath, "test", "timer.test.ts")}:10:1'`,
      "      ...",
      "    1..1",
      "not ok 1 - test/timer.test.ts",
      "  ---",
      "  duration_ms: 12.0",
      "  ...",
      "1..1",
    ].join("\n");

    const outcomes = parseNodeTapOutcomes(tap, repoPath);
    assert.equal(outcomes.length, 2);

    assert.equal(outcomes[0].passed, false);
    assert.equal(outcomes[0].filePath, "test/timer.test.ts");
    assert.equal(outcomes[0].name, "test/timer.test.ts > timer suite > handles jitter");
    assert.equal(outcomes[0].errorSnippet, "Expected 10 to equal 20");

    assert.equal(outcomes[1].passed, true);
    assert.equal(outcomes[1].filePath, "test/timer.test.ts");
    assert.equal(outcomes[1].name, "test/timer.test.ts > timer suite > always passes");
    assert.equal(outcomes[1].errorSnippet, undefined);
  });

  it("handles large malformed TAP input in linear time", () => {
    const malformed = `not ok ${"9".repeat(20_000)} - ${"x".repeat(20_000)}\n`.repeat(3);
    const startedAt = Date.now();
    const outcomes = parseNodeTapOutcomes(malformed, process.cwd());
    const elapsedMs = Date.now() - startedAt;

    assert.equal(outcomes.length, 3);
    assert.ok(elapsedMs < 500, `Expected linear parsing (<500ms), got ${elapsedMs}ms`);
  });

  it("parses pytest -v --tb=short output and attaches summary failure messages", () => {
    const repoPath = path.resolve("E:/repo/pyproj");
    const output = [
      "============================= test session starts =============================",
      "tests/test_cache.py::test_deterministic PASSED                           [ 33%]",
      "tests/test_cache.py::test_race_condition FAILED                          [ 66%]",
      "tests/test_cache.py::TestClass::test_cleanup PASSED                      [100%]",
      "=========================== short test summary info ===========================",
      "FAILED tests/test_cache.py::test_race_condition - AssertionError: cache miss",
      "1 failed, 2 passed in 0.14s",
    ].join("\n");

    const outcomes = parsePytestVerboseOutcomes(output, repoPath);
    assert.equal(outcomes.length, 3);

    assert.deepEqual(outcomes[0], {
      id: "tests/test_cache.py::test_deterministic",
      name: "test_deterministic",
      filePath: "tests/test_cache.py",
      passed: true,
    });
    assert.deepEqual(outcomes[1], {
      id: "tests/test_cache.py::test_race_condition",
      name: "test_race_condition",
      filePath: "tests/test_cache.py",
      passed: false,
      errorSnippet: "AssertionError: cache miss",
    });
    assert.deepEqual(outcomes[2], {
      id: "tests/test_cache.py::TestClass::test_cleanup",
      name: "TestClass::test_cleanup",
      filePath: "tests/test_cache.py",
      passed: true,
    });
  });

  it("aggregates intermittent flakes separately from deterministic passes and failures", () => {
    const run1: TestCaseOutcome[] = [
      { id: "a.test.ts::stable", name: "stable", filePath: "a.test.ts", passed: true },
      { id: "a.test.ts::flaky", name: "flaky", filePath: "a.test.ts", passed: false, errorSnippet: "race" },
      { id: "a.test.ts::broken", name: "broken", filePath: "a.test.ts", passed: false, errorSnippet: "always fails" },
    ];
    const run2: TestCaseOutcome[] = [
      { id: "a.test.ts::stable", name: "stable", filePath: "a.test.ts", passed: true },
      { id: "a.test.ts::flaky", name: "flaky", filePath: "a.test.ts", passed: true },
      { id: "a.test.ts::broken", name: "broken", filePath: "a.test.ts", passed: false, errorSnippet: "always fails" },
    ];
    const run3: TestCaseOutcome[] = [
      { id: "a.test.ts::stable", name: "stable", filePath: "a.test.ts", passed: true },
      { id: "a.test.ts::flaky", name: "flaky", filePath: "a.test.ts", passed: false, errorSnippet: "race 2" },
      { id: "a.test.ts::broken", name: "broken", filePath: "a.test.ts", passed: false, errorSnippet: "always fails" },
    ];

    const flakyOnly = aggregateFlakyFindings([run1, run2, run3], {
      preset: FLAKY_PRESETS.nodeTest,
      command: process.execPath,
      args: ["--test", "--test-reporter=tap"],
    });

    assert.equal(flakyOnly.length, 1);
    assert.equal(flakyOnly[0].testId, "a.test.ts::flaky");
    assert.equal(flakyOnly[0].passedRuns, 1);
    assert.equal(flakyOnly[0].failedRuns, 2);
    assert.equal(flakyOnly[0].totalRuns, 3);
    assert.equal(flakyOnly[0].sampleError, "race");

    const withDeterministic = aggregateFlakyFindings([run1, run2, run3], {
      preset: FLAKY_PRESETS.nodeTest,
      command: process.execPath,
      args: ["--test", "--test-reporter=tap"],
      includeDeterministic: true,
    });
    assert.equal(withDeterministic.length, 2);
    assert.equal(withDeterministic[0].testId, "a.test.ts::broken");
    assert.equal(withDeterministic[0].flakeRate, 1);
    assert.equal(withDeterministic[1].testId, "a.test.ts::flaky");

    assert.equal(buildFlakyFingerprint(flakyOnly[0]), "flaky:node-test:a.test.ts:a.test.ts::flaky");
  });

  it("detects pytest, node-test, or null on empty directories", async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "thirdshift-flaky-detect-"));
    t.after(async () => {
      await rm(root, { recursive: true, force: true });
    });

    const emptyDir = path.join(root, "empty");
    const pyDir = path.join(root, "py");
    const nodeDir = path.join(root, "node");
    await mkdir(emptyDir, { recursive: true });
    await mkdir(pyDir, { recursive: true });
    await mkdir(nodeDir, { recursive: true });

    await writeFile(path.join(pyDir, "pyproject.toml"), "[tool.pytest.ini_options]\n", "utf8");
    await writeFile(path.join(nodeDir, "package.json"), '{"name":"demo"}\n', "utf8");

    assert.equal(await detectFlakyPreset(emptyDir), null);

    const detectedPy = await detectFlakyPreset(pyDir);
    assert.equal(detectedPy?.preset, "pytest");
    assert.equal(detectedPy?.command, "pytest");

    const detectedNode = await detectFlakyPreset(nodeDir);
    assert.equal(detectedNode?.preset, "node-test");
    assert.equal(detectedNode?.command, process.execPath);
  });

  it("validates runs range in FlakyTestScout constructor", () => {
    assert.throws(() => new FlakyTestScout({ runs: 1 }), /between 2 and 50/);
    assert.throws(() => new FlakyTestScout({ runs: 51 }), /between 2 and 50/);
    assert.throws(() => new FlakyTestScout({ runs: 2.5 }), /between 2 and 50/);
  });
});

describe("FlakyTestScout end-to-end execution", () => {
  it("discovers an intermittent custom script, strips orchestrator env, redacts secrets, and deduplicates in WorkQueue", async (t) => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "thirdshift-flaky-custom-"));
    t.after(async () => {
      await rm(tempDir, { recursive: true, force: true });
    });

    const counterFile = path.join(tempDir, "counter.txt");
    const envReportFile = path.join(tempDir, "env-report.json");
    const scriptPath = path.join(tempDir, "flaky-script.mjs");
    const fakeSecret = "sqp_super_secret_token_987654";

    await writeFile(
      scriptPath,
      [
        'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
        `const counterPath = ${JSON.stringify(counterFile)};`,
        `const envReportPath = ${JSON.stringify(envReportFile)};`,
        'const count = existsSync(counterPath) ? Number(readFileSync(counterPath, "utf8")) + 1 : 1;',
        'writeFileSync(counterPath, String(count), "utf8");',
        'writeFileSync(envReportPath, JSON.stringify({',
        '  hasSonar: "SONAR_TOKEN" in process.env,',
        '  hasGh: "GH_TOKEN" in process.env,',
        '  hasGroq: "GROQ_API_KEY" in process.env,',
        '}), "utf8");',
        'if (count % 2 === 1) {',
        `  console.error("Intermittent failure leaked ${fakeSecret}");`,
        "  process.exit(1);",
        "}",
        'console.log("Pass on run " + count);',
      ].join("\n"),
      "utf8",
    );

    const scout = new FlakyTestScout({
      preset: FLAKY_PRESETS.custom,
      command: process.execPath,
      args: [scriptPath],
      runs: 4,
      env: {
        ...process.env,
        SONAR_TOKEN: fakeSecret,
        GH_TOKEN: "ghp_secret_1234567890",
        GROQ_API_KEY: "gsk_secret_1234567890",
      },
    });

    const items = await scout.discover({ repoPath: tempDir });
    assert.equal(items.length, 1);

    const item = items[0];
    assert.equal(item.source, WORK_ITEM_SOURCES.flaky);
    assert.equal(item.type, WORK_ITEM_TYPES.reliability);
    assert.equal(item.severity, WORK_ITEM_SEVERITIES.high);
    assert.equal(item.ruleId, "flaky-test");
    assert.match(item.description, /failed 2\/4 runs \(50% flake rate\)/);
    assert.ok(!item.description.includes(fakeSecret), "Secret must be redacted from description");
    assert.equal(item.metadata?.verifyCommand, process.execPath);
    assert.deepEqual(item.metadata?.verifyArgs, [scriptPath]);

    const envReport = JSON.parse(await readFile(envReportFile, "utf8")) as {
      hasSonar: boolean;
      hasGh: boolean;
      hasGroq: boolean;
    };
    assert.equal(envReport.hasSonar, false);
    assert.equal(envReport.hasGh, false);
    assert.equal(envReport.hasGroq, false);

    // Enqueue twice to verify deterministic fingerprint deduplication
    const stateDir = path.join(tempDir, "state");
    const queue = new WorkQueue(stateDir);
    await queue.load();
    const firstBatch = await queue.enqueueMany(items);
    const secondBatch = await queue.enqueueMany(items);
    assert.equal(firstBatch.added.length, 1);
    assert.equal(secondBatch.added.length, 0);
    assert.equal(secondBatch.skipped.length, 1);
  });

  it("discovers a flaky node:test case using TAP reporter", async (t) => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "thirdshift-flaky-nodetest-"));
    t.after(async () => {
      await rm(tempDir, { recursive: true, force: true });
    });

    const testDir = path.join(tempDir, "test");
    await mkdir(testDir, { recursive: true });
    const counterPath = path.join(tempDir, "runs.txt");
    const testFile = path.join(testDir, "flaky.test.mjs");

    await writeFile(
      testFile,
      [
        'import assert from "node:assert/strict";',
        'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
        'import { it } from "node:test";',
        `const counterPath = ${JSON.stringify(counterPath)};`,
        'it("always stable", () => { assert.equal(1 + 1, 2); });',
        'it("intermittent clock race", () => {',
        '  const n = existsSync(counterPath) ? Number(readFileSync(counterPath, "utf8")) + 1 : 1;',
        '  writeFileSync(counterPath, String(n), "utf8");',
        '  assert.equal(n % 2, 0, "clock skew race");',
        "});",
      ].join("\n"),
      "utf8",
    );

    const scout = new FlakyTestScout({
      preset: FLAKY_PRESETS.nodeTest,
      args: ["--test", "--test-reporter=tap", testFile],
      runs: 4,
    });

    const items = await scout.discover({ repoPath: tempDir });
    assert.equal(items.length, 1);
    assert.match(items[0].title, /intermittent clock race/);
    assert.equal(items[0].filePath, "test/flaky.test.mjs");
    assert.match(items[0].description, /clock skew race/);
    assert.equal(items[0].metadata?.failedRuns, 2);
    assert.equal(items[0].metadata?.passedRuns, 2);
    assert.equal(items[0].metadata?.totalRuns, 4);
    assert.equal(items[0].severity, WORK_ITEM_SEVERITIES.high);
  });
});

describe("Flaky fix prompt & shift-runner stability verification", () => {
  it("includes root-cause instructions and anti-masking constraints in buildFixPrompt for flaky items", () => {
    const item = createWorkItem({
      id: "flaky-prompt-1",
      fingerprint: "flaky:node-test:test/a.test.ts:race",
      source: WORK_ITEM_SOURCES.flaky,
      type: WORK_ITEM_TYPES.reliability,
      severity: WORK_ITEM_SEVERITIES.high,
      title: "[flaky-test] clock race (2/4 failed)",
      description: 'Flaky test "clock race" failed 2/4 runs (50% flake rate).',
      filePath: "test/a.test.ts",
      ruleId: "flaky-test",
    });

    const prompt = buildFixPrompt(item, "/tmp/repo");
    assert.match(prompt, /Flaky Test Requirements/);
    assert.match(prompt, /Do NOT hide the flake/);
    assert.equal(buildBranchName(item), "thirdshift/flaky/flaky-test-flakyprompt1");
  });

  it("blocks commit when stability verification fails on run 2 of 3", async (t) => {
    const fixture = await createTempGitFixture();
    t.after(async () => {
      await rm(fixture.root, { recursive: true, force: true });
    });

    const verifyCounter = path.join(fixture.root, "verify-fail-count.txt");
    const verifyScript = path.join(fixture.root, "verify-still-flaky.mjs");
    await writeFile(
      verifyScript,
      [
        'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
        `const counterPath = ${JSON.stringify(verifyCounter)};`,
        'const n = existsSync(counterPath) ? Number(readFileSync(counterPath, "utf8")) + 1 : 1;',
        'writeFileSync(counterPath, String(n), "utf8");',
        'if (n === 2) { console.error("still flaky on run 2"); process.exit(1); }',
      ].join("\n"),
      "utf8",
    );

    const queue = new WorkQueue(fixture.stateDir);
    await queue.load();
    await queue.enqueue({
      id: "flaky-still-bad-1",
      fingerprint: "flaky:custom:counter.js:flaky-1",
      source: WORK_ITEM_SOURCES.flaky,
      type: WORK_ITEM_TYPES.reliability,
      severity: WORK_ITEM_SEVERITIES.high,
      title: "[flaky-test] counter race (2/4 failed)",
      description: "Intermittent race in counter.js",
      filePath: "counter.js",
      ruleId: "flaky-test",
      metadata: {
        verifyCommand: process.execPath,
        verifyArgs: [verifyScript],
      },
    });

    const worker: AgentWorker = {
      name: "fake-worker",
      run: async (task: WorkerTask) => {
        await writeFile(path.join(task.repoPath, "counter.js"), "export const stable = 'partial';\n", "utf8");
        return {
          status: WORKER_STATUSES.succeeded,
          exitCode: 0,
          summary: "Attempted fix.",
          durationMs: 15,
        };
      },
    };

    const result = await runOneShiftItem({
      repoPath: fixture.repoDir,
      stateDir: fixture.stateDir,
      runsDir: fixture.runsDir,
      noPush: true,
      worker,
      workQueue: queue,
    });

    assert.equal(result.status, SHIFT_RUN_STATUSES.failed);
    assert.match(result.error ?? "", /Stability check failed on run 2\/3/);
    assert.equal(result.commitSha, undefined);

    const git = new GitAdapter({ repoPath: fixture.repoDir });
    const match = await git.hasCommitMatching(result.branchName!, "flaky-st");
    assert.equal(match.found, false, "Failed stability check must not commit to the work branch");
  });

  it("commits cleanly when all 3 consecutive stability verification runs pass", async (t) => {
    const fixture = await createTempGitFixture();
    t.after(async () => {
      await rm(fixture.root, { recursive: true, force: true });
    });

    const verifyCounter = path.join(fixture.root, "verify-pass-count.txt");
    const verifyScript = path.join(fixture.root, "verify-stable.mjs");
    await writeFile(
      verifyScript,
      [
        'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
        `const counterPath = ${JSON.stringify(verifyCounter)};`,
        'const n = existsSync(counterPath) ? Number(readFileSync(counterPath, "utf8")) + 1 : 1;',
        'writeFileSync(counterPath, String(n), "utf8");',
        'console.log("stable run " + n);',
      ].join("\n"),
      "utf8",
    );

    const queue = new WorkQueue(fixture.stateDir);
    await queue.load();
    await queue.enqueue({
      id: "flaky-fixed-1",
      fingerprint: "flaky:custom:counter.js:flaky-fixed",
      source: WORK_ITEM_SOURCES.flaky,
      type: WORK_ITEM_TYPES.reliability,
      severity: WORK_ITEM_SEVERITIES.high,
      title: "[flaky-test] counter race (2/4 failed)",
      description: "Intermittent race in counter.js",
      filePath: "counter.js",
      ruleId: "flaky-test",
      metadata: {
        verifyCommand: process.execPath,
        verifyArgs: [verifyScript],
      },
    });

    const worker: AgentWorker = {
      name: "fake-worker",
      run: async (task: WorkerTask) => {
        await writeFile(path.join(task.repoPath, "counter.js"), "export const stable = true;\n", "utf8");
        return {
          status: WORKER_STATUSES.succeeded,
          exitCode: 0,
          summary: "Eliminated shared mutable state race.",
          durationMs: 20,
        };
      },
    };

    const result = await runOneShiftItem({
      repoPath: fixture.repoDir,
      stateDir: fixture.stateDir,
      runsDir: fixture.runsDir,
      noPush: true,
      worker,
      workQueue: queue,
    });

    assert.equal(result.status, SHIFT_RUN_STATUSES.done);
    assert.ok(result.commitSha !== undefined && result.commitSha.length >= 7);
    assert.match(result.branchName ?? "", /^thirdshift\/flaky\/flaky-test-/);

    const verifyRunCount = Number(await readFile(verifyCounter, "utf8"));
    assert.equal(verifyRunCount, 3, "Expected default 3 consecutive stability verification runs");
  });
});

describe("CLI --scout flaky smoke tests", () => {
  it("runs thirdshift scan --scout flaky offline without SONAR_TOKEN", async (t) => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "thirdshift-flaky-cli-"));
    t.after(async () => {
      await rm(tempDir, { recursive: true, force: true });
    });

    const counterFile = path.join(tempDir, "cli-counter.txt");
    const scriptPath = path.join(tempDir, "cli-flaky.mjs");
    await writeFile(
      scriptPath,
      [
        'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
        `const p = ${JSON.stringify(counterFile)};`,
        'const n = existsSync(p) ? Number(readFileSync(p, "utf8")) + 1 : 1;',
        'writeFileSync(p, String(n), "utf8");',
        "if (n % 2 === 1) process.exit(1);",
      ].join("\n"),
      "utf8",
    );

    const env = { ...process.env };
    delete env.SONAR_TOKEN;

    const { stdout } = await execFileAsync(
      process.execPath,
      [
        CLI_ENTRY,
        "scan",
        "--scout",
        "flaky",
        "--flaky-preset",
        "custom",
        "--flaky-cmd",
        process.execPath,
        "--flaky-arg",
        scriptPath,
        "--flaky-runs",
        "4",
        "--repo",
        tempDir,
        "--state-dir",
        path.join(tempDir, "state"),
      ],
      { env, windowsHide: true },
    );

    assert.match(stdout, /ThirdShift Flaky Test Scan/);
    assert.match(stdout, /Open Issues:\s+1/);
    assert.match(stdout, /\[HIGH\]\[reliability\]/);
  });

  it("rejects --flaky-preset custom without --flaky-cmd", async (t) => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "thirdshift-flaky-cli-err-"));
    t.after(async () => {
      await rm(tempDir, { recursive: true, force: true });
    });

    await assert.rejects(
      execFileAsync(
        process.execPath,
        [
          CLI_ENTRY,
          "scan",
          "--scout",
          "flaky",
          "--flaky-preset",
          "custom",
          "--repo",
          tempDir,
        ],
        { windowsHide: true },
      ),
      (error: unknown) => {
        const stderr = (error as { stderr?: string }).stderr ?? "";
        assert.match(stderr, /requires --flaky-cmd/);
        return true;
      },
    );
  });
});
