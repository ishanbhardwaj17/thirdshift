import assert from "node:assert/strict";
import { execFile, type ChildProcess, type spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import {
  GIT_ERROR_CODES,
  GitAdapter,
  GitError,
  buildBranchName,
  isProtectedBranch,
  validateBranchName,
} from "../src/adapters/git-adapter.ts";
import {
  GITHUB_PR_ERROR_CODES,
  GitHubPrAdapter,
  GitHubPrError,
  buildPrBody,
  buildPrTitle,
  type PullRequestResult,
} from "../src/adapters/github-pr.ts";
import { IdempotencyLedger, buildIdempotencyKey } from "../src/state/ledger.ts";
import {
  WORK_ITEM_SEVERITIES,
  WORK_ITEM_SOURCES,
  WORK_ITEM_TYPES,
  createWorkItem,
} from "../src/state/work-item.ts";

const execFileAsync = promisify(execFile);

async function gitRaw(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd, windowsHide: true });
  return stdout.trim();
}

async function createTempGitPair(): Promise<{ root: string; bareDir: string; workDir: string }> {
  const root = await mkdtemp(path.join(os.tmpdir(), "thirdshift-git-test-"));
  const bareDir = path.join(root, "remote.git");
  const workDir = path.join(root, "work");

  await mkdir(bareDir, { recursive: true });
  await gitRaw(bareDir, ["init", "--bare", "--initial-branch=main"]);
  await gitRaw(root, ["clone", bareDir, workDir]);
  await gitRaw(workDir, ["config", "user.name", "ThirdShift Bot"]);
  await gitRaw(workDir, ["config", "user.email", "thirdshift@example.invalid"]);

  await writeFile(path.join(workDir, "README.md"), "# Demo Repo\n", "utf8");
  await gitRaw(workDir, ["add", "README.md"]);
  await gitRaw(workDir, ["commit", "-m", "chore: initial commit"]);
  await gitRaw(workDir, ["push", "-u", "origin", "main"]);

  return { root, bareDir, workDir };
}

interface MockSpawnCall {
  command: string;
  args: string[];
  stdin: string;
}

type MockSpawnBehavior = (
  command: string,
  args: string[],
  stdin: string,
) => {
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  error?: NodeJS.ErrnoException;
  hang?: boolean;
};

function createMockSpawn(behavior: MockSpawnBehavior): {
  spawnImpl: typeof spawn;
  calls: MockSpawnCall[];
} {
  const calls: MockSpawnCall[] = [];

  const spawnImpl = ((command: string, args: readonly string[] = []) => {
    const child = new EventEmitter() as ChildProcess & {
      stdout: PassThrough;
      stderr: PassThrough;
      stdin: PassThrough;
      killed: boolean;
      exitCode: number | null;
      kill: () => boolean;
    };
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const stdin = new PassThrough();
    child.stdout = stdout;
    child.stderr = stderr;
    child.stdin = stdin;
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

    const stdinChunks: Buffer[] = [];
    stdin.on("data", (chunk: Buffer) => {
      stdinChunks.push(chunk);
    });

    stdin.on("finish", () => {
      const stdinText = Buffer.concat(stdinChunks).toString("utf8");
      const argList = [...args];
      calls.push({ command, args: argList, stdin: stdinText });
      const outcome = behavior(command, argList, stdinText);

      if (outcome.error !== undefined) {
        setImmediate(() => {
          child.emit("error", outcome.error);
        });
        return;
      }
      if (outcome.hang) {
        return;
      }

      setImmediate(() => {
        if (outcome.stdout !== undefined && outcome.stdout.length > 0) {
          stdout.write(outcome.stdout);
        }
        if (outcome.stderr !== undefined && outcome.stderr.length > 0) {
          stderr.write(outcome.stderr);
        }
        stdout.end();
        stderr.end();
        const code = outcome.exitCode ?? 0;
        child.exitCode = code;
        child.emit("close", code);
      });
    });

    return child;
  }) as unknown as typeof spawn;

  return { spawnImpl, calls };
}

describe("GitAdapter helpers & real local Git repo integration", () => {
  it("validates branch names, protects release/main branches, and builds deterministic work branch names", () => {
    assert.equal(isProtectedBranch("main"), true);
    assert.equal(isProtectedBranch("master"), true);
    assert.equal(isProtectedBranch("develop"), true);
    assert.equal(isProtectedBranch("production"), true);
    assert.equal(isProtectedBranch("release/1.0"), true);
    assert.equal(isProtectedBranch("thirdshift/sonar/fix-1"), false);

    for (const bad of ["", "-leading", "a..b", "bad space", "bad~name", "bad:ref", "bad.lock"]) {
      assert.throws(
        () => validateBranchName(bad),
        (error: unknown) => error instanceof GitError && error.code === GIT_ERROR_CODES.INVALID_INPUT,
      );
    }

    const item = createWorkItem({
      id: "Item-ABC-1234567890",
      fingerprint: "fp-1",
      source: WORK_ITEM_SOURCES.sonar,
      type: WORK_ITEM_TYPES.reliability,
      severity: WORK_ITEM_SEVERITIES.medium,
      title: "Fix float comparison",
      description: "Use math.isclose",
      ruleId: "python:S1244",
    });

    const branch = buildBranchName(item);
    assert.equal(branch, "thirdshift/sonar/python-s1244-itemabc12345");
    assert.equal(isProtectedBranch(branch), false);
  });

  it("creates work branches idempotently, guards sensitive files, commits, and pushes to a local bare remote", async (t) => {
    const { root, workDir } = await createTempGitPair();
    t.after(async () => {
      await rm(root, { recursive: true, force: true });
    });

    const git = new GitAdapter({ repoPath: workDir });
    assert.equal(await git.isRepo(), true);
    assert.equal(await git.getDefaultBranch(), "main");
    assert.equal(await git.isClean(), true);

    // Protected branches refused for ensureWorkBranch and pushBranch
    for (const protectedName of ["main", "master", "release/1.0"]) {
      await assert.rejects(
        () => git.ensureWorkBranch(protectedName),
        (error: unknown) => error instanceof GitError && error.code === GIT_ERROR_CODES.PROTECTED_BRANCH,
      );
    }
    await assert.rejects(
      () => git.pushBranch("main"),
      (error: unknown) => error instanceof GitError && error.code === GIT_ERROR_CODES.PROTECTED_BRANCH,
    );

    // Idempotent branch creation
    const workBranch = "thirdshift/sonar/python-s1244-abc123";
    const first = await git.ensureWorkBranch(workBranch, "main");
    assert.deepEqual(first, { created: true, branch: workBranch });
    const second = await git.ensureWorkBranch(workBranch, "main");
    assert.deepEqual(second, { created: false, branch: workBranch });

    // Sensitive files (.env and secret.pem) are blocked
    await writeFile(path.join(workDir, ".env"), "SECRET=123\n", "utf8");
    await assert.rejects(
      () => git.stageFilesAndCommit({ message: "chore: bad env" }),
      (error: unknown) => error instanceof GitError && error.code === GIT_ERROR_CODES.SENSITIVE_FILE,
    );
    await rm(path.join(workDir, ".env"));

    await writeFile(path.join(workDir, "secret.pem"), "PRIVATE KEY\n", "utf8");
    await assert.rejects(
      () => git.stageFilesAndCommit({ message: "chore: bad pem", files: ["secret.pem"] }),
      (error: unknown) => error instanceof GitError && error.code === GIT_ERROR_CODES.SENSITIVE_FILE,
    );
    await rm(path.join(workDir, "secret.pem"));

    // .env.example and normal source files are allowed
    await writeFile(path.join(workDir, ".env.example"), "TOKEN=placeholder\n", "utf8");
    await writeFile(path.join(workDir, "app.ts"), "export const ok = true;\n", "utf8");

    const diff = await git.getDiffSummary();
    assert.equal(diff.filesChanged, 2);

    const commit = await git.stageFilesAndCommit({
      message: "fix(reliability): replace float equality [item-42]",
    });
    assert.match(commit.sha, /^[0-9a-f]{40}$/i);
    assert.deepEqual(commit.committedFiles.sort(), [".env.example", "app.ts"]);
    assert.equal(await git.isClean(), true);

    const matched = await git.hasCommitMatching(workBranch, "[item-42]");
    assert.equal(matched.found, true);
    assert.equal(matched.sha, commit.sha);

    assert.equal(await git.hasRemoteBranch(workBranch), false);
    await git.pushBranch(workBranch);
    assert.equal(await git.hasRemoteBranch(workBranch), true);
  });
});

describe("GitHubPrAdapter & IdempotencyLedger reconciliation", () => {
  const samplePr: PullRequestResult = {
    number: 17,
    url: "https://github.com/org/repo/pull/17",
    headRefName: "thirdshift/sonar/python-s1244-abc123",
    baseRefName: "main",
    title: "fix(reliability): Avoid float equality",
    state: "OPEN",
    isDraft: true,
  };

  it("formats concise PR titles and Markdown bodies", () => {
    const item = createWorkItem({
      id: "item-99",
      fingerprint: "fp-99",
      source: WORK_ITEM_SOURCES.sonar,
      type: WORK_ITEM_TYPES.security,
      severity: WORK_ITEM_SEVERITIES.high,
      title: "Pin package versions",
      description: "Avoid unpinned packages.",
      filePath: "Dockerfile",
      line: 14,
      ruleId: "docker:S8544",
    });

    assert.equal(buildPrTitle(item), "fix(security): Pin package versions");
    const body = buildPrBody({
      workItem: item,
      summary: "Pinned dependencies in Dockerfile.",
      verificationNotes: "Docker build succeeded.",
      branchName: "thirdshift/sonar/docker-s8544-item99",
    });
    assert.match(body, /## Summary/);
    assert.match(body, /`docker:S8544`/);
    assert.match(body, /`Dockerfile:14`/);
    assert.match(body, /## Verification/);
  });

  it("finds open PRs, creates draft PRs via stdin --body-file -, and rejects malformed JSON", async () => {
    const { spawnImpl, calls } = createMockSpawn((_cmd, args) => {
      if (args[0] === "pr" && args[1] === "list") {
        return { stdout: JSON.stringify([samplePr]) };
      }
      if (args[0] === "pr" && args[1] === "create") {
        return { stdout: `${samplePr.url}\n` };
      }
      if (args[0] === "pr" && args[1] === "view") {
        return { stdout: JSON.stringify(samplePr) };
      }
      return { stdout: "[]" };
    });

    const adapter = new GitHubPrAdapter({ repoPath: process.cwd(), spawnImpl });
    const found = await adapter.findOpenPrByHead(samplePr.headRefName, "main");
    assert.deepEqual(found, samplePr);

    const multilineBody = "## Summary\nLine 1 `code` & $VAR\nLine 2";
    const created = await adapter.createPullRequest({
      title: samplePr.title,
      body: multilineBody,
      head: samplePr.headRefName,
      base: "main",
    });

    assert.deepEqual(created, samplePr);
    const createCall = calls.find((call) => call.args[1] === "create");
    assert.ok(createCall !== undefined);
    assert.ok(createCall.args.includes("--draft"));
    assert.ok(createCall.args.includes("--body-file"));
    assert.ok(createCall.args.includes("-"));
    assert.equal(createCall.stdin, multilineBody);

    // Malformed JSON -> INVALID_RESPONSE
    const badJsonAdapter = new GitHubPrAdapter({
      repoPath: process.cwd(),
      spawnImpl: createMockSpawn(() => ({ stdout: "{ broken" })).spawnImpl,
    });
    await assert.rejects(
      () => badJsonAdapter.findOpenPrByHead("branch-x"),
      (error: unknown) =>
        error instanceof GitHubPrError && error.code === GITHUB_PR_ERROR_CODES.INVALID_RESPONSE,
    );
  });

  it("maps ENOENT to GH_NOT_FOUND, auth failures to UNAUTHORIZED, and hangs to TIMEOUT", async () => {
    const enoentErr = Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" });
    const missingGh = new GitHubPrAdapter({
      repoPath: process.cwd(),
      spawnImpl: createMockSpawn(() => ({ error: enoentErr })).spawnImpl,
    });
    await assert.rejects(
      () => missingGh.findOpenPrByHead("b1"),
      (error: unknown) =>
        error instanceof GitHubPrError && error.code === GITHUB_PR_ERROR_CODES.GH_NOT_FOUND,
    );

    const unauthGh = new GitHubPrAdapter({
      repoPath: process.cwd(),
      spawnImpl: createMockSpawn(() => ({
        exitCode: 1,
        stderr: "You are not logged into any GitHub hosts. Run gh auth login.",
      })).spawnImpl,
    });
    await assert.rejects(
      () => unauthGh.findOpenPrByHead("b1"),
      (error: unknown) =>
        error instanceof GitHubPrError && error.code === GITHUB_PR_ERROR_CODES.UNAUTHORIZED,
    );

    const hangingGh = new GitHubPrAdapter({
      repoPath: process.cwd(),
      timeoutMs: 100,
      spawnImpl: createMockSpawn(() => ({ hang: true })).spawnImpl,
    });
    await assert.rejects(
      () => hangingGh.findOpenPrByHead("b1"),
      (error: unknown) =>
        error instanceof GitHubPrError && error.code === GITHUB_PR_ERROR_CODES.TIMEOUT,
    );
  });

  it("reconciles an in-flight crashed PR creation in IdempotencyLedger without calling gh pr create again", async (t) => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "thirdshift-pr-reconcile-"));
    t.after(async () => {
      await rm(tempDir, { recursive: true, force: true });
    });

    const key = buildIdempotencyKey({
      runId: "shift-1",
      workItemId: "item-17",
      step: "gh.create_pr",
    });

    // Simulate process 1 crashing right after recording "started"
    const ledgerBeforeCrash = new IdempotencyLedger(tempDir);
    await ledgerBeforeCrash.load();
    await ledgerBeforeCrash.recordStarted(key, "gh.create_pr", "item-17");

    // Process 2 restarts and reconciles via GitHubPrAdapter
    let createCalls = 0;
    const { spawnImpl } = createMockSpawn((_cmd, args) => {
      if (args[0] === "pr" && args[1] === "list") {
        return { stdout: JSON.stringify([samplePr]) };
      }
      if (args[0] === "pr" && args[1] === "create") {
        createCalls += 1;
        return { stdout: `${samplePr.url}\n` };
      }
      return { stdout: "[]" };
    });

    const prAdapter = new GitHubPrAdapter({ repoPath: process.cwd(), spawnImpl });
    const ledgerAfterCrash = new IdempotencyLedger(tempDir);
    await ledgerAfterCrash.load();

    const outcome = await ledgerAfterCrash.runOnce(
      key,
      "gh.create_pr",
      async () => {
        createCalls += 1;
        return prAdapter.createPullRequest({
          title: samplePr.title,
          body: "body",
          head: samplePr.headRefName,
          base: "main",
        });
      },
      {
        workItemId: "item-17",
        reconcile: prAdapter.createPrReconciler(samplePr.headRefName, "main"),
      },
    );

    assert.equal(createCalls, 0);
    assert.equal(outcome.executed, false);
    assert.equal(outcome.reconciled, true);
    assert.deepEqual(outcome.result, samplePr);
    assert.equal(ledgerAfterCrash.hasCompleted(key), true);
  });
});
