import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { CompositeScout } from "../src/scouts/composite-scout.ts";
import type { Scout } from "../src/scouts/scout.ts";
import {
  WORK_ITEM_SEVERITIES,
  WORK_ITEM_SOURCES,
  WORK_ITEM_TYPES,
  type NewWorkItemInput,
} from "../src/state/work-item.ts";

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CLI_ENTRY = path.resolve(__dirname, "..", "src", "bin", "thirdshift.ts");

function makeItem(fingerprint: string, source: NewWorkItemInput["source"], title: string): NewWorkItemInput {
  return {
    fingerprint,
    source,
    type: WORK_ITEM_TYPES.maintainability,
    severity: WORK_ITEM_SEVERITIES.medium,
    title,
    description: title,
  };
}

describe("CompositeScout", () => {
  it("aggregates findings from multiple scouts, deduplicates by fingerprint, and skips optional failures", async () => {
    const scoutA: Scout = {
      name: "check",
      source: WORK_ITEM_SOURCES.check,
      discover: async () => [
        makeItem("fp-shared", WORK_ITEM_SOURCES.check, "Shared item from check"),
        makeItem("fp-check-only", WORK_ITEM_SOURCES.check, "Check only"),
      ],
    };

    const optionalFailingScout: Scout = {
      name: "flaky",
      source: WORK_ITEM_SOURCES.flaky,
      discover: async () => {
        throw new Error("No test runner auto-detected");
      },
    };

    const scoutDocs: Scout = {
      name: "docs",
      source: WORK_ITEM_SOURCES.docs,
      discover: async () => [
        makeItem("fp-shared", WORK_ITEM_SOURCES.docs, "Duplicate shared item from docs"),
        makeItem("fp-docs-only", WORK_ITEM_SOURCES.docs, "Docs only"),
      ],
    };

    const composite = new CompositeScout(
      [
        { name: "local-check", scout: scoutA },
        { name: "flaky", scout: optionalFailingScout, optional: true },
        { name: "docs", scout: scoutDocs },
      ],
      [{ scoutName: "sonar", discovered: 0, skippedReason: "SONAR_TOKEN not configured" }],
    );

    const items = await composite.discover({ repoPath: process.cwd() });
    assert.deepEqual(
      items.map((item) => item.fingerprint),
      ["fp-shared", "fp-check-only", "fp-docs-only"],
    );
    assert.equal(items[0].source, WORK_ITEM_SOURCES.check);

    const reports = composite.getLastRunReports();
    assert.deepEqual(reports, [
      { scoutName: "sonar", discovered: 0, skippedReason: "SONAR_TOKEN not configured" },
      { scoutName: "local-check", discovered: 2 },
      { scoutName: "flaky", discovered: 0, skippedReason: "No test runner auto-detected" },
      { scoutName: "docs", discovered: 1 },
    ]);
  });

  it("propagates errors from required scouts", async () => {
    const requiredBroken: Scout = {
      name: "docs",
      source: WORK_ITEM_SOURCES.docs,
      discover: async () => {
        throw new Error("Required scout boom");
      },
    };

    const composite = new CompositeScout([{ name: "docs", scout: requiredBroken, optional: false }]);
    await assert.rejects(() => composite.discover({ repoPath: process.cwd() }), /Required scout boom/);
    const reports = composite.getLastRunReports();
    assert.equal(reports.length, 1);
    assert.equal(reports[0].error, "Required scout boom");
  });
});

describe("CLI multi-scout & --scout all offline tests", () => {
  it("runs `scan --scout local-check,docs` offline without SONAR_TOKEN", async (t) => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "thirdshift-multi-scout-"));
    t.after(async () => {
      await rm(tempDir, { recursive: true, force: true });
    });

    const checkScript = path.join(tempDir, "fake-check.mjs");
    await writeFile(
      checkScript,
      'console.error("src/app.ts:4:2: error TS2345: Type mismatch"); process.exit(1);\n',
      "utf8",
    );
    await writeFile(path.join(tempDir, "README.md"), "# Demo\n\n[Broken](missing.md)\n", "utf8");

    const env = { ...process.env };
    delete env.SONAR_TOKEN;

    const { stdout } = await execFileAsync(
      process.execPath,
      [
        CLI_ENTRY,
        "scan",
        "--scout",
        "local-check,docs",
        "--check-preset",
        "custom",
        "--check-cmd",
        process.execPath,
        "--check-arg",
        checkScript,
        "--repo",
        tempDir,
        "--state-dir",
        path.join(tempDir, "state"),
      ],
      { env, windowsHide: true },
    );

    assert.match(stdout, /ThirdShift Multi-Scout Scan/);
    assert.match(stdout, /Scout Breakdown:/);
    assert.match(stdout, /local-check: 1 finding\(s\)/);
    assert.match(stdout, /docs: 1 finding\(s\)/);
    assert.match(stdout, /Open Issues:\s+2/);
  });

  it("runs `scan --scout all` offline without SONAR_TOKEN and skips unconfigured optional scouts cleanly", async (t) => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "thirdshift-scout-all-"));
    t.after(async () => {
      await rm(tempDir, { recursive: true, force: true });
    });

    await writeFile(path.join(tempDir, "README.md"), "# Empty Repo\n\n[Missing](nope.md)\n", "utf8");

    const env = { ...process.env };
    delete env.SONAR_TOKEN;

    const { stdout } = await execFileAsync(
      process.execPath,
      [
        CLI_ENTRY,
        "scan",
        "--scout",
        "all",
        "--repo",
        tempDir,
        "--state-dir",
        path.join(tempDir, "state"),
      ],
      { env, windowsHide: true },
    );

    assert.match(stdout, /ThirdShift Multi-Scout Scan.*scouts: all/);
    assert.match(stdout, /sonar: skipped/);
    assert.match(stdout, /local-check: skipped/);
    assert.match(stdout, /flaky: skipped/);
    assert.match(stdout, /docs: 1 finding\(s\)/);
    assert.match(stdout, /Open Issues:\s+1/);
  });

  it("rejects duplicate or unknown scouts in comma-separated --scout spec", async (t) => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "thirdshift-scout-dup-"));
    t.after(async () => {
      await rm(tempDir, { recursive: true, force: true });
    });

    await assert.rejects(
      execFileAsync(
        process.execPath,
        [CLI_ENTRY, "scan", "--scout", "docs,docs", "--repo", tempDir],
        { windowsHide: true },
      ),
      (error: unknown) => {
        const stderr = (error as { stderr?: string }).stderr ?? "";
        assert.match(stderr, /Duplicate scout "docs"/);
        return true;
      },
    );
  });
});
