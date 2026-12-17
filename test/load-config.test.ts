import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { ConfigError, loadConfig } from "../src/config/load-config.ts";

describe("load-config", () => {
  let tempRoot = "";

  before(async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), "thirdshift-config-"));
  });

  after(async () => {
    if (tempRoot.length > 0) {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("applies precedence: CLI overrides > process.env > .env > config file > defaults", async () => {
    const workDir = path.join(tempRoot, "precedence");
    await mkdir(workDir, { recursive: true });

    await writeFile(
      path.join(workDir, "thirdshift.config.json"),
      JSON.stringify({
        sonarOrg: "org-from-file",
        sonarProjectKey: "proj-from-file",
        targetSonarProjectKey: "target-from-file",
        maxRunUsd: 7.5,
        shiftDurationMinutes: 120,
        tirionTimeoutSeconds: 180,
      }),
      "utf8",
    );

    await writeFile(
      path.join(workDir, ".env"),
      [
        "# Comment line",
        "SONAR_ORG=org-from-dotenv",
        "SONAR_PROJECT_KEY=\"proj-from-dotenv\"",
        "SONAR_TOKEN=token-from-dotenv",
        "GROQ_API_KEY=groq-from-dotenv",
        "THIRDSHIFT_SHIFT_DURATION_MINUTES=240",
      ].join("\n"),
      "utf8",
    );

    const config = await loadConfig({
      cwd: workDir,
      env: {
        SONAR_ORG: "org-from-process-env",
        THIRDSHIFT_STATE_DIR: "./custom-state",
      },
      cliOverrides: {
        sonarOrg: "org-from-cli",
        maxRunUsd: 12.25,
      },
    });

    assert.equal(config.sonarOrg, "org-from-cli");
    assert.equal(config.sonarProjectKey, "proj-from-dotenv");
    assert.equal(config.targetSonarProjectKey, "target-from-file");
    assert.equal(config.sonarToken, "token-from-dotenv");
    assert.equal(config.groqApiKey, "groq-from-dotenv");
    assert.equal(config.stateDir, path.resolve(workDir, "./custom-state"));
    assert.equal(config.runsDir, path.resolve(workDir, "./runs"));
    assert.equal(config.maxRunUsd, 12.25);
    assert.equal(config.shiftDurationMinutes, 240);
    assert.equal(config.tirionTimeoutSeconds, 180);
    assert.equal(config.maxRetriesPerItem, 2);
  });

  it("does not allow .env to overwrite existing process.env values", async () => {
    const workDir = path.join(tempRoot, "no-overwrite");
    await mkdir(workDir, { recursive: true });

    await writeFile(
      path.join(workDir, ".env"),
      "SONAR_TOKEN=dotenv-token\nGROQ_API_KEY=dotenv-groq\n",
      "utf8",
    );

    const config = await loadConfig({
      cwd: workDir,
      env: {
        SONAR_TOKEN: "process-env-token",
        GROQ_API_KEY: "process-env-groq",
      },
    });

    assert.equal(config.sonarToken, "process-env-token");
    assert.equal(config.groqApiKey, "process-env-groq");
  });

  it("allows missing API tokens in dryRun mode but requires them in live mode", async () => {
    const workDir = path.join(tempRoot, "dry-run-vs-live");
    await mkdir(workDir, { recursive: true });

    const dryConfig = await loadConfig({
      cwd: workDir,
      env: {},
      cliOverrides: { dryRun: true },
    });
    assert.equal(dryConfig.dryRun, true);
    assert.equal(dryConfig.sonarToken, null);
    assert.equal(dryConfig.groqApiKey, null);

    await assert.rejects(
      () => loadConfig({ cwd: workDir, env: {} }),
      (error: unknown) => {
        assert.ok(error instanceof ConfigError);
        assert.equal(error.field, "sonarToken");
        assert.match(error.message, /SONAR_TOKEN/);
        return true;
      },
    );

    await assert.rejects(
      () => loadConfig({ cwd: workDir, env: { SONAR_TOKEN: "present" } }),
      (error: unknown) => {
        assert.ok(error instanceof ConfigError);
        assert.equal(error.field, "groqApiKey");
        assert.match(error.message, /GROQ_API_KEY/);
        return true;
      },
    );
  });

  it("throws actionable ConfigError messages on invalid numeric, boolean, and path values", async () => {
    const workDir = path.join(tempRoot, "invalid-values");
    await mkdir(workDir, { recursive: true });

    await assert.rejects(
      () =>
        loadConfig({
          cwd: workDir,
          env: { THIRDSHIFT_TIRION_TIMEOUT_SECONDS: "5" },
          cliOverrides: { dryRun: true },
        }),
      (error: unknown) => {
        assert.ok(error instanceof ConfigError);
        assert.equal(error.field, "tirionTimeoutSeconds");
        assert.match(error.message, /at least 10/);
        return true;
      },
    );

    await assert.rejects(
      () =>
        loadConfig({
          cwd: workDir,
          env: { THIRDSHIFT_DRY_RUN: "maybe" },
        }),
      (error: unknown) => {
        assert.ok(error instanceof ConfigError);
        assert.equal(error.field, "dryRun");
        assert.match(error.message, /Invalid boolean/);
        return true;
      },
    );

    await assert.rejects(
      () =>
        loadConfig({
          cwd: workDir,
          env: {},
          cliOverrides: {
            dryRun: true,
            stateDir: "./same-dir",
            runsDir: "./same-dir",
          },
        }),
      (error: unknown) => {
        assert.ok(error instanceof ConfigError);
        assert.equal(error.field, "stateDir");
        assert.match(error.message, /distinct directories/);
        return true;
      },
    );

    await assert.rejects(
      () =>
        loadConfig({
          cwd: workDir,
          env: {},
          cliOverrides: {
            dryRun: true,
            targetRepoPath: "   ",
          },
        }),
      (error: unknown) => {
        assert.ok(error instanceof ConfigError);
        assert.equal(error.field, "targetRepoPath");
        assert.match(error.message, /cannot be empty/);
        return true;
      },
    );
  });
});
