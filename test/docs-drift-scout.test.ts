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
  DOCS_DRIFT_RULES,
  DocsDriftScout,
  buildDocsDriftFingerprint,
  extractFlagsFromHelpOutput,
  extractMarkdownHeadings,
  scanMarkdownDocument,
  slugifyMarkdownHeading,
} from "../src/scouts/docs-drift-scout.ts";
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

async function createTempDocsGitFixture(): Promise<{
  root: string;
  repoDir: string;
  stateDir: string;
  runsDir: string;
}> {
  const root = await mkdtemp(path.join(os.tmpdir(), "thirdshift-docs-runner-"));
  const bareDir = path.join(root, "remote.git");
  const repoDir = path.join(root, "repo");
  const stateDir = path.join(root, "state");
  const runsDir = path.join(root, "runs");

  await mkdir(bareDir, { recursive: true });
  await gitRaw(bareDir, ["init", "--bare", "--initial-branch=main"]);
  await gitRaw(root, ["clone", bareDir, repoDir]);
  await gitRaw(repoDir, ["config", "user.name", "ThirdShift Docs Test"]);
  await gitRaw(repoDir, ["config", "user.email", "test@example.invalid"]);

  await writeFile(path.join(repoDir, "LICENSE"), "MIT\n", "utf8");
  await writeFile(
    path.join(repoDir, "README.md"),
    "# Demo\n\nSee [Missing Guide](docs/missing.md) and [License](LICENSE).\n",
    "utf8",
  );
  await gitRaw(repoDir, ["add", "LICENSE", "README.md"]);
  await gitRaw(repoDir, ["commit", "-m", "chore: initial docs"]);
  await gitRaw(repoDir, ["push", "-u", "origin", "main"]);

  return { root, repoDir, stateDir, runsDir };
}

describe("DocsDriftScout pure Markdown & CLI parsers", () => {
  it("slugifies GitHub headings and handles duplicate headings while ignoring fenced blocks", () => {
    assert.equal(slugifyMarkdownHeading("Quickstart & Setup"), "quickstart-setup");
    assert.equal(slugifyMarkdownHeading("1. Install `[CLI](https://x.test)` ##"), "1-install-cli");

    const md = [
      "# Overview",
      "",
      "```markdown",
      "# Fake Heading Inside Code",
      "```",
      "",
      "## Setup",
      "## Setup",
      "## Setup",
    ].join("\n");

    const headings = extractMarkdownHeadings(md);
    assert.equal(headings.has("overview"), true);
    assert.equal(headings.has("setup"), true);
    assert.equal(headings.has("setup-1"), true);
    assert.equal(headings.has("setup-2"), true);
    assert.equal(headings.has("fake-heading-inside-code"), false);
  });

  it("detects broken links, anchors, stale npm scripts, invalid JSON, and stale CLI flags", () => {
    const repoPath = path.resolve("E:/repo/docs-demo");
    const guideMd = "# Guide\n\n## Real Section\n";
    const readmeMd = [
      "# Project",
      "",
      "## Usage",
      "",
      "Valid external: [Example](https://example.com/nope) and [Mail](mailto:a@b.com).",
      "Valid local: [Guide](docs/guide.md#real-section) and [Same](#usage).",
      "Broken link: [Gone](docs/missing.md) and ![Img](assets/missing.png).",
      "Escaping link: [Escape](../outside.txt).",
      "Broken anchors: [Bad Local](#no-such-heading) and [Bad Remote](docs/guide.md#missing-sec).",
      "Inline code link ignored: `[Ignored](docs/not-checked.md)`.",
      "Inline scripts: `npm run build`, `npm run ghost`, `npm run <script-name>`.",
      "",
      "```bash",
      "# comment: npm run commented-out",
      "npm run test",
      "npm run phantom-script",
      "mycli scan \\",
      "  --valid-flag \\",
      "  --stale-flag",
      "othertool --totally-unrelated-flag",
      "```",
      "",
      "```json",
      '{ "valid": true }',
      "```",
      "",
      "```json",
      '{ "illustrative": ... }',
      "```",
      "",
      "```jsonc",
      "{ /* comments allowed in jsonc */ }",
      "```",
      "",
      "```json",
      '{ "broken": }',
      "```",
    ].join("\n");

    const existingFiles = new Set<string>(["README.md", "docs", "docs/guide.md"]);
    const headingsByFile = new Map<string, Set<string>>([
      ["README.md", extractMarkdownHeadings(readmeMd)],
      ["docs/guide.md", extractMarkdownHeadings(guideMd)],
    ]);
    const validCliFlags = extractFlagsFromHelpOutput(
      "Usage: mycli [options]\n  --valid-flag   Enable valid mode\n  -h, --help     Help\n",
    );
    assert.equal(validCliFlags.has("--valid-flag"), true);
    assert.equal(validCliFlags.has("--help"), true);

    const findings = scanMarkdownDocument(readmeMd, {
      filePath: "README.md",
      repoPath,
      existingFiles,
      headingsByFile,
      npmScripts: new Set<string>(["build", "test"]),
      validCliFlags,
      cliBinaryName: "mycli",
    });

    const byRule = (ruleId: string) => findings.filter((f) => f.ruleId === ruleId);

    assert.deepEqual(
      byRule(DOCS_DRIFT_RULES.brokenLink).map((f) => f.target),
      ["docs/missing.md", "assets/missing.png", "../outside.txt"],
    );
    assert.deepEqual(
      byRule(DOCS_DRIFT_RULES.brokenAnchor).map((f) => f.target),
      ["#no-such-heading", "docs/guide.md#missing-sec"],
    );
    assert.deepEqual(
      byRule(DOCS_DRIFT_RULES.staleNpmScript).map((f) => f.target),
      ["ghost", "phantom-script"],
    );
    assert.equal(byRule(DOCS_DRIFT_RULES.invalidJsonBlock).length, 1);
    assert.deepEqual(
      byRule(DOCS_DRIFT_RULES.staleCliFlag).map((f) => f.target),
      ["--stale-flag"],
    );

    const fp = buildDocsDriftFingerprint(byRule(DOCS_DRIFT_RULES.staleCliFlag)[0]);
    assert.match(fp, /^docs:docs-stale-cli-flag:README\.md:\d+:--stale-flag$/);
  });

  it("handles 20k-char malformed Markdown in strictly linear time", () => {
    const hugeMalformed = `${"[unclosed(".repeat(2_000)}\n${"`unclosed".repeat(2_000)}\n${"--".repeat(2_000)}`;
    const startedAt = Date.now();
    const findings = scanMarkdownDocument(hugeMalformed, {
      filePath: "README.md",
      repoPath: process.cwd(),
      existingFiles: new Set<string>(["README.md"]),
      headingsByFile: new Map<string, Set<string>>([["README.md", new Set<string>()]]),
      npmScripts: new Set<string>(["test"]),
      validCliFlags: new Set<string>(["--help"]),
      cliBinaryName: "thirdshift",
    });
    const elapsedMs = Date.now() - startedAt;

    assert.equal(Array.isArray(findings), true);
    assert.ok(elapsedMs < 500, `Expected linear Markdown scan (<500ms), got ${elapsedMs}ms`);
  });
});

describe("DocsDriftScout end-to-end discovery & env stripping", () => {
  it("discovers doc drift, strips env from opt-in helpCommand, and deduplicates in WorkQueue", async (t) => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "thirdshift-docs-scout-"));
    t.after(async () => {
      await rm(tempDir, { recursive: true, force: true });
    });

    const envReportPath = path.join(tempDir, "help-env.json");
    const helpScriptPath = path.join(tempDir, "fake-cli.mjs");
    await writeFile(
      helpScriptPath,
      [
        'import { writeFileSync } from "node:fs";',
        `writeFileSync(${JSON.stringify(envReportPath)}, JSON.stringify({`,
        '  hasSonar: "SONAR_TOKEN" in process.env,',
        '  hasGh: "GH_TOKEN" in process.env,',
        '  hasGroq: "GROQ_API_KEY" in process.env,',
        '}), "utf8");',
        'console.log("Usage: democli [options]\\n  --real-flag  Real option\\n  --help       Show help");',
      ].join("\n"),
      "utf8",
    );

    await writeFile(
      path.join(tempDir, "package.json"),
      JSON.stringify({ name: "demo", scripts: { build: "echo ok" } }),
      "utf8",
    );
    await writeFile(
      path.join(tempDir, "README.md"),
      [
        "# Demo",
        "",
        "Broken: [Missing](docs/nope.md)",
        "Stale script: `npm run old-script`",
        "Stale flag: `democli run --real-flag --removed-flag`",
      ].join("\n"),
      "utf8",
    );

    const scout = new DocsDriftScout({
      helpCommand: process.execPath,
      helpArgs: [helpScriptPath],
      cliName: "democli",
      env: {
        ...process.env,
        SONAR_TOKEN: "sqp_secret_123456",
        GH_TOKEN: "ghp_secret_123456",
        GROQ_API_KEY: "gsk_secret_123456",
      },
    });

    const items = await scout.discover({ repoPath: tempDir });
    assert.equal(items.length, 3);
    assert.deepEqual(
      items.map((item) => item.ruleId).sort(),
      [
        DOCS_DRIFT_RULES.brokenLink,
        DOCS_DRIFT_RULES.staleCliFlag,
        DOCS_DRIFT_RULES.staleNpmScript,
      ],
    );
    for (const item of items) {
      assert.equal(item.source, WORK_ITEM_SOURCES.docs);
      assert.equal(item.type, WORK_ITEM_TYPES.maintainability);
      assert.equal(item.severity, WORK_ITEM_SEVERITIES.high);
    }

    const envReport = JSON.parse(await readFile(envReportPath, "utf8")) as {
      hasSonar: boolean;
      hasGh: boolean;
      hasGroq: boolean;
    };
    assert.equal(envReport.hasSonar, false);
    assert.equal(envReport.hasGh, false);
    assert.equal(envReport.hasGroq, false);

    // Idempotent WorkQueue deduplication
    const queue = new WorkQueue(path.join(tempDir, "state"));
    await queue.load();
    const first = await queue.enqueueMany(items);
    const second = await queue.enqueueMany(items);
    assert.equal(first.added.length, 3);
    assert.equal(second.added.length, 0);
    assert.equal(second.skipped.length, 3);
  });
});

describe("Docs drift fix prompt & shift-runner re-verification", () => {
  it("adds Documentation Drift Requirements in buildFixPrompt for docs items", () => {
    const item = createWorkItem({
      id: "docs-prompt-1",
      fingerprint: "docs:docs-broken-link:README.md:3:docs/missing.md",
      source: WORK_ITEM_SOURCES.docs,
      type: WORK_ITEM_TYPES.maintainability,
      severity: WORK_ITEM_SEVERITIES.high,
      title: "[docs-broken-link] README.md:3 (docs/missing.md)",
      description: 'Broken relative link target "docs/missing.md".',
      filePath: "README.md",
      line: 3,
      ruleId: DOCS_DRIFT_RULES.brokenLink,
    });

    const prompt = buildFixPrompt(item, "/tmp/repo");
    assert.match(prompt, /Documentation Drift Requirements/);
    assert.match(prompt, /Do NOT modify production source code/);
    assert.equal(buildBranchName(item), "thirdshift/docs/docs-broken-link-docsprompt1");
  });

  it("blocks commit when the broken link is still present after apply", async (t) => {
    const fixture = await createTempDocsGitFixture();
    t.after(async () => {
      await rm(fixture.root, { recursive: true, force: true });
    });

    const queue = new WorkQueue(fixture.stateDir);
    await queue.load();
    await queue.enqueue({
      id: "docs-unfixed-1",
      fingerprint: "docs:docs-broken-link:README.md:3:docs/missing.md",
      source: WORK_ITEM_SOURCES.docs,
      type: WORK_ITEM_TYPES.maintainability,
      severity: WORK_ITEM_SEVERITIES.high,
      title: "[docs-broken-link] README.md:3 (docs/missing.md)",
      description: 'Broken relative link target "docs/missing.md".',
      filePath: "README.md",
      line: 3,
      ruleId: DOCS_DRIFT_RULES.brokenLink,
      metadata: { target: "docs/missing.md", checkType: "docs" },
    });

    const worker: AgentWorker = {
      name: "fake-worker",
      run: async (task: WorkerTask) => {
        // Modifies README without fixing the broken link
        await writeFile(
          path.join(task.repoPath, "README.md"),
          "# Demo\n\nIntro line.\n\nSee [Missing Guide](docs/missing.md) and [License](LICENSE).\n",
          "utf8",
        );
        return {
          status: WORKER_STATUSES.succeeded,
          exitCode: 0,
          summary: "Added intro line.",
          durationMs: 12,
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
    assert.match(result.error ?? "", /Docs drift verification failed/);
    assert.equal(result.commitSha, undefined);

    const git = new GitAdapter({ repoPath: fixture.repoDir });
    const match = await git.hasCommitMatching(result.branchName!, "docs-unf");
    assert.equal(match.found, false);
  });

  it("passes verification and commits cleanly once the broken link is fixed", async (t) => {
    const fixture = await createTempDocsGitFixture();
    t.after(async () => {
      await rm(fixture.root, { recursive: true, force: true });
    });

    const queue = new WorkQueue(fixture.stateDir);
    await queue.load();
    await queue.enqueue({
      id: "docs-fixed-1",
      fingerprint: "docs:docs-broken-link:README.md:3:docs/missing.md",
      source: WORK_ITEM_SOURCES.docs,
      type: WORK_ITEM_TYPES.maintainability,
      severity: WORK_ITEM_SEVERITIES.high,
      title: "[docs-broken-link] README.md:3 (docs/missing.md)",
      description: 'Broken relative link target "docs/missing.md".',
      filePath: "README.md",
      line: 3,
      ruleId: DOCS_DRIFT_RULES.brokenLink,
      metadata: { target: "docs/missing.md", checkType: "docs" },
    });

    const worker: AgentWorker = {
      name: "fake-worker",
      run: async (task: WorkerTask) => {
        await writeFile(
          path.join(task.repoPath, "README.md"),
          "# Demo\n\nSee [License](LICENSE).\n",
          "utf8",
        );
        return {
          status: WORKER_STATUSES.succeeded,
          exitCode: 0,
          summary: "Removed broken docs/missing.md link.",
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

    assert.equal(result.status, SHIFT_RUN_STATUSES.done);
    assert.ok(result.commitSha !== undefined && result.commitSha.length >= 7);
    assert.match(result.branchName ?? "", /^thirdshift\/docs\/docs-broken-link-/);
  });
});

describe("CLI --scout docs smoke tests", () => {
  it("runs thirdshift scan --scout docs offline without SONAR_TOKEN", async (t) => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "thirdshift-docs-cli-"));
    t.after(async () => {
      await rm(tempDir, { recursive: true, force: true });
    });

    await writeFile(path.join(tempDir, "README.md"), "# Temp\n\n[Broken](missing.md)\n", "utf8");

    const env = { ...process.env };
    delete env.SONAR_TOKEN;

    const { stdout } = await execFileAsync(
      process.execPath,
      [
        CLI_ENTRY,
        "scan",
        "--scout",
        "docs",
        "--repo",
        tempDir,
        "--state-dir",
        path.join(tempDir, "state"),
      ],
      { env, windowsHide: true },
    );

    assert.match(stdout, /ThirdShift Docs Drift Scan/);
    assert.match(stdout, /Open Issues:\s+1/);
    assert.match(stdout, /docs-broken-link/);
  });

  it("rejects --docs-help-cmd when --docs-cli-name is missing", async (t) => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "thirdshift-docs-cli-err-"));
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
          "docs",
          "--docs-help-cmd",
          process.execPath,
          "--repo",
          tempDir,
        ],
        { windowsHide: true },
      ),
      (error: unknown) => {
        const stderr = (error as { stderr?: string }).stderr ?? "";
        assert.match(stderr, /requires --docs-cli-name/);
        return true;
      },
    );
  });
});
