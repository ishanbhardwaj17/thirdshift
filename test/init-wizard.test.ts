import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { runInitWizard } from "../src/cli/init-wizard.ts";
import { loadConfig } from "../src/config/load-config.ts";

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CLI_ENTRY = path.resolve(__dirname, "..", "src", "bin", "thirdshift.ts");

describe("runInitWizard", () => {
  it("auto-detects tsc in a TS repo, writes valid thirdshift.config.json parseable by loadConfig, and creates placeholder .env.example", async (t) => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "thirdshift-init-ts-"));
    t.after(async () => {
      await rm(tempDir, { recursive: true, force: true });
    });

    await writeFile(path.join(tempDir, "tsconfig.json"), "{}\n", "utf8");

    const result = await runInitWizard({
      targetDir: tempDir,
      nonInteractive: true,
    });

    assert.equal(result.detectedPreset, "tsc");
    assert.equal(result.createdConfig, true);
    assert.equal(result.createdEnvExample, true);
    assert.deepEqual(result.skippedExisting, []);
    assert.match(result.summary, /thirdshift doctor/);

    const loaded = await loadConfig({
      cwd: tempDir,
      env: {},
      cliOverrides: { dryRun: true },
    });
    assert.equal(loaded.stateDir, path.resolve(tempDir, "./state"));
    assert.equal(loaded.runsDir, path.resolve(tempDir, "./runs"));

    const envExample = await readFile(result.envExamplePath!, "utf8");
    assert.match(envExample, /SONAR_TOKEN=/);
    assert.match(envExample, /TARGET_SONAR_PROJECT_KEY=/);
  });

  it("refuses to overwrite existing files without force and overwrites cleanly with force: true", async (t) => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "thirdshift-init-force-"));
    t.after(async () => {
      await rm(tempDir, { recursive: true, force: true });
    });

    const configPath = path.join(tempDir, "thirdshift.config.json");
    const sentinel = JSON.stringify({ stateDir: "./existing-state" }, null, 2);
    await writeFile(configPath, sentinel, "utf8");

    const first = await runInitWizard({
      targetDir: tempDir,
      nonInteractive: true,
      force: false,
      createEnvExample: false,
    });
    assert.equal(first.createdConfig, false);
    assert.deepEqual(first.skippedExisting, [configPath]);
    assert.equal(await readFile(configPath, "utf8"), sentinel);

    const second = await runInitWizard({
      targetDir: tempDir,
      nonInteractive: true,
      force: true,
      stateDir: "./fresh-state",
      createEnvExample: false,
    });
    assert.equal(second.createdConfig, true);
    assert.deepEqual(second.skippedExisting, []);

    const parsed = JSON.parse(await readFile(configPath, "utf8")) as { stateDir: string };
    assert.equal(parsed.stateDir, "./fresh-state");
  });

  it("supports interactive flow with promptImpl, chooses sonar, records projectKey, and handles invalid input gracefully", async (t) => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "thirdshift-init-interactive-"));
    t.after(async () => {
      await rm(tempDir, { recursive: true, force: true });
    });

    // Answers: invalid scout -> valid "sonar" -> projectKey -> baseBranch -> stateDir -> runsDir
    const answers = [
      "not-a-scout",
      "sonar",
      "myorg_myrepo",
      "main",
      "./custom-state",
      "./custom-runs",
    ];
    let answerIdx = 0;

    const result = await runInitWizard({
      targetDir: tempDir,
      nonInteractive: false,
      promptImpl: async () => answers[answerIdx++] ?? "",
    });

    assert.equal(result.createdConfig, true);
    const parsed = JSON.parse(await readFile(result.configPath, "utf8")) as {
      targetSonarProjectKey: string;
      stateDir: string;
      runsDir: string;
      defaults: { scout: string; baseBranch: string };
    };
    assert.equal(parsed.targetSonarProjectKey, "myorg_myrepo");
    assert.equal(parsed.stateDir, "./custom-state");
    assert.equal(parsed.runsDir, "./custom-runs");
    assert.equal(parsed.defaults.scout, "sonar");
    assert.equal(parsed.defaults.baseBranch, "main");
  });

  it("CLI `thirdshift init --yes` works end-to-end against a temp directory with `--scout all`", async (t) => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "thirdshift-init-cli-"));
    t.after(async () => {
      await rm(tempDir, { recursive: true, force: true });
    });

    const { stdout } = await execFileAsync(
      process.execPath,
      [CLI_ENTRY, "init", "--yes", "--dir", tempDir, "--scout", "all"],
      { windowsHide: true },
    );

    assert.match(stdout, /ThirdShift Init/);
    assert.match(stdout, /Created configuration:/);
    assert.match(stdout, /thirdshift scan --scout all --repo \./);
  });
});
