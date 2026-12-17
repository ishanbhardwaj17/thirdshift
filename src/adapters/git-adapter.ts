import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
import type { WorkItem } from "../state/work-item.ts";
import { redactSensitiveText } from "../workers/tirion-worker.ts";

export const GIT_ERROR_CODES = {
  COMMAND_FAILED: "COMMAND_FAILED",
  NOT_A_REPO: "NOT_A_REPO",
  DIRTY_WORKTREE: "DIRTY_WORKTREE",
  PROTECTED_BRANCH: "PROTECTED_BRANCH",
  SENSITIVE_FILE: "SENSITIVE_FILE",
  INVALID_INPUT: "INVALID_INPUT",
  TIMEOUT: "TIMEOUT",
} as const;

export type GitErrorCode = (typeof GIT_ERROR_CODES)[keyof typeof GIT_ERROR_CODES];

export interface GitAdapterOptions {
  repoPath: string;
  timeoutMs?: number;
  protectedBranches?: readonly string[];
  spawnImpl?: typeof spawn;
}

export interface StageAndCommitParams {
  message: string;
  files?: readonly string[];
  allowProtected?: boolean;
}

export interface StageAndCommitResult {
  sha: string;
  committedFiles: string[];
}

export interface DiffSummary {
  filesChanged: number;
  stat: string;
}

export class GitError extends Error {
  readonly code: GitErrorCode;

  constructor(message: string, code: GitErrorCode, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "GitError";
    this.code = code;
  }
}

const DEFAULT_GIT_TIMEOUT_MS = 30_000;
const DEFAULT_PROTECTED_EXACT = new Set(["main", "master", "develop", "production"]);
const ALLOWED_ENV_TEMPLATES = new Set([".env.example", ".env.sample", ".env.template"]);
const SENSITIVE_BASENAMES = new Set(["credentials.json", "secrets.json", ".npmrc", ".netrc"]);
const ILLEGAL_REF_CHARS = /[\s~^:?*[\]\\]/;
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;

function normalizeBranchRef(branch: string): string {
  const trimmed = branch.trim();
  return trimmed.startsWith("refs/heads/") ? trimmed.slice("refs/heads/".length) : trimmed;
}

export function isProtectedBranch(
  branch: string,
  extraProtected: readonly string[] = [],
): boolean {
  const normalized = normalizeBranchRef(branch).toLowerCase();
  if (normalized.length === 0) {
    return false;
  }
  if (DEFAULT_PROTECTED_EXACT.has(normalized) || normalized.startsWith("release/")) {
    return true;
  }

  for (const rule of extraProtected) {
    const cleanRule = rule.trim().toLowerCase();
    if (cleanRule.length === 0) {
      continue;
    }
    if (cleanRule.endsWith("/*")) {
      const prefix = cleanRule.slice(0, -1);
      if (normalized.startsWith(prefix)) {
        return true;
      }
    } else if (normalized === cleanRule) {
      return true;
    }
  }

  return false;
}

export function validateBranchName(branch: string): string {
  if (typeof branch !== "string" || branch.trim().length === 0) {
    throw new GitError("Branch name must be a non-empty string.", GIT_ERROR_CODES.INVALID_INPUT);
  }

  const trimmed = branch.trim();
  if (
    trimmed.startsWith("-") ||
    trimmed.startsWith("/") ||
    trimmed.endsWith("/") ||
    trimmed.endsWith(".") ||
    trimmed.endsWith(".lock") ||
    trimmed.includes("..") ||
    trimmed.includes("//") ||
    trimmed.includes("@{") ||
    ILLEGAL_REF_CHARS.test(trimmed) ||
    CONTROL_CHARS.test(trimmed)
  ) {
    throw new GitError(`Invalid Git branch name: "${trimmed}".`, GIT_ERROR_CODES.INVALID_INPUT);
  }

  return trimmed;
}

export function buildBranchName(workItem: WorkItem): string {
  const rawSlug = (workItem.ruleId ?? workItem.type)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  const slug = rawSlug.length > 0 ? rawSlug : workItem.type;

  const cleanId = workItem.id
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "")
    .slice(0, 12);
  const shortId =
    cleanId.length > 0
      ? cleanId
      : createHash("sha256").update(workItem.id, "utf8").digest("hex").slice(0, 8);

  return validateBranchName(`thirdshift/${workItem.source}/${slug}-${shortId}`);
}

export function isSensitiveFilePath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  const base = path.posix.basename(normalized).toLowerCase();

  if (ALLOWED_ENV_TEMPLATES.has(base)) {
    return false;
  }
  if (base === ".env" || base.startsWith(".env.")) {
    return true;
  }
  if (
    base.endsWith(".pem") ||
    base.endsWith(".key") ||
    base.endsWith(".p12") ||
    base.endsWith(".pfx") ||
    base.endsWith(".jks")
  ) {
    return true;
  }
  if (
    base === "id_rsa" ||
    base.startsWith("id_rsa.") ||
    base === "id_ed25519" ||
    base.startsWith("id_ed25519.") ||
    base.startsWith("id_ecdsa") ||
    base.startsWith("id_dsa")
  ) {
    return true;
  }
  return SENSITIVE_BASENAMES.has(base);
}

function parsePorcelainZ(raw: string): string[] {
  if (raw.length === 0) {
    return [];
  }
  const tokens = raw.split("\0");
  const files: string[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (entry.length < 4) {
      continue;
    }
    const statusX = entry[0];
    const statusY = entry[1];
    const filePath = entry.slice(3);
    if (filePath.length > 0) {
      files.push(filePath);
    }
    if (statusX === "R" || statusX === "C" || statusY === "R" || statusY === "C") {
      i += 1;
    }
  }

  return Array.from(new Set(files));
}

function terminateChildTree(child: ChildProcess): void {
  if (child.exitCode !== null || child.killed) {
    return;
  }
  if (process.platform === "win32" && child.pid !== undefined) {
    try {
      const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.on("error", () => {
        child.kill();
      });
      return;
    } catch {
      child.kill();
      return;
    }
  }
  child.kill("SIGTERM");
}

interface ExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export class GitAdapter {
  readonly repoPath: string;
  private readonly timeoutMs: number;
  private readonly protectedBranches: readonly string[];
  private readonly spawnImpl: typeof spawn;

  constructor(options: GitAdapterOptions) {
    this.repoPath = path.resolve(options.repoPath);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
    this.protectedBranches = options.protectedBranches ?? [];
    this.spawnImpl = options.spawnImpl ?? spawn;
  }

  private assertNotProtected(branchName: string, action: string): void {
    if (isProtectedBranch(branchName, this.protectedBranches)) {
      throw new GitError(
        `Refusing to ${action} on protected branch "${branchName}".`,
        GIT_ERROR_CODES.PROTECTED_BRANCH,
      );
    }
  }

  private async runGit(args: readonly string[], allowFailure = false): Promise<ExecResult> {
    let timedOut = false;

    const result = await new Promise<ExecResult>((resolve, reject) => {
      const child = this.spawnImpl("git", args, {
        cwd: this.repoPath,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];

      const timer = setTimeout(() => {
        timedOut = true;
        terminateChildTree(child);
      }, this.timeoutMs);

      child.stdout?.on("data", (chunk: Buffer) => {
        stdoutChunks.push(chunk);
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderrChunks.push(chunk);
      });

      child.once("error", (error: Error) => {
        clearTimeout(timer);
        reject(
          new GitError(
            `Failed to execute git: ${redactSensitiveText(error.message, [], process.env)}`,
            GIT_ERROR_CODES.COMMAND_FAILED,
            { cause: error },
          ),
        );
      });

      child.once("close", (exitCode: number | null) => {
        clearTimeout(timer);
        resolve({
          exitCode,
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
        });
      });
    });

    if (timedOut) {
      throw new GitError(
        `Git command timed out after ${this.timeoutMs}ms: git ${args[0] ?? ""}`,
        GIT_ERROR_CODES.TIMEOUT,
      );
    }

    if (!allowFailure && result.exitCode !== 0) {
      const safeDetail = redactSensitiveText(
        (result.stderr.trim() || result.stdout.trim() || `exit code ${String(result.exitCode)}`),
        [],
        process.env,
      );
      if (/not a git repository/i.test(safeDetail)) {
        throw new GitError(
          `Path "${this.repoPath}" is not a Git repository.`,
          GIT_ERROR_CODES.NOT_A_REPO,
        );
      }
      throw new GitError(
        `Git command failed (git ${args[0] ?? ""}): ${safeDetail}`,
        GIT_ERROR_CODES.COMMAND_FAILED,
      );
    }

    return result;
  }

  async isRepo(): Promise<boolean> {
    const res = await this.runGit(["rev-parse", "--is-inside-work-tree"], true);
    return res.exitCode === 0 && res.stdout.trim() === "true";
  }

  async getCurrentBranch(): Promise<string> {
    const res = await this.runGit(["rev-parse", "--abbrev-ref", "HEAD"]);
    return res.stdout.trim();
  }

  async getDefaultBranch(remote = "origin"): Promise<string> {
    const sym = await this.runGit(
      ["symbolic-ref", "--quiet", "--short", `refs/remotes/${remote}/HEAD`],
      true,
    );
    if (sym.exitCode === 0 && sym.stdout.trim().length > 0) {
      const ref = sym.stdout.trim();
      const prefix = `${remote}/`;
      return ref.startsWith(prefix) ? ref.slice(prefix.length) : ref;
    }

    if (await this.hasLocalBranch("main")) {
      return "main";
    }
    if (await this.hasLocalBranch("master")) {
      return "master";
    }
    return this.getCurrentBranch();
  }

  async getChangedFiles(): Promise<string[]> {
    const res = await this.runGit(["status", "--porcelain=v1", "-z"]);
    return parsePorcelainZ(res.stdout);
  }

  async isClean(): Promise<boolean> {
    const changed = await this.getChangedFiles();
    return changed.length === 0;
  }

  async getDiffSummary(): Promise<DiffSummary> {
    const changedFiles = await this.getChangedFiles();
    const diffRes = await this.runGit(["diff", "--stat", "HEAD"], true);
    const stat =
      diffRes.exitCode === 0 && diffRes.stdout.trim().length > 0
        ? diffRes.stdout.trim()
        : changedFiles.join("\n");

    return {
      filesChanged: changedFiles.length,
      stat,
    };
  }

  async getHeadSha(): Promise<string> {
    const res = await this.runGit(["rev-parse", "HEAD"]);
    return res.stdout.trim();
  }

  async hasLocalBranch(branchName: string): Promise<boolean> {
    const valid = validateBranchName(branchName);
    const res = await this.runGit(["show-ref", "--verify", "--quiet", `refs/heads/${valid}`], true);
    return res.exitCode === 0;
  }

  async hasRemoteBranch(branchName: string, remote = "origin"): Promise<boolean> {
    const valid = validateBranchName(branchName);
    const res = await this.runGit(["ls-remote", "--heads", remote, valid]);
    return res.stdout.trim().length > 0;
  }

  async checkoutBranch(branchName: string): Promise<void> {
    const valid = validateBranchName(branchName);
    await this.runGit(["checkout", valid]);
  }

  async ensureWorkBranch(
    branchName: string,
    baseRef?: string,
  ): Promise<{ created: boolean; branch: string }> {
    const valid = validateBranchName(branchName);
    this.assertNotProtected(valid, "create or switch to work branch");

    const current = await this.getCurrentBranch();
    if (current === valid) {
      return { created: false, branch: valid };
    }

    if (await this.hasLocalBranch(valid)) {
      await this.runGit(["checkout", valid]);
      return { created: false, branch: valid };
    }

    const checkoutArgs =
      baseRef !== undefined && baseRef.trim().length > 0
        ? ["checkout", "-b", valid, baseRef.trim()]
        : ["checkout", "-b", valid];

    await this.runGit(checkoutArgs);
    return { created: true, branch: valid };
  }

  async stageFilesAndCommit(params: StageAndCommitParams): Promise<StageAndCommitResult> {
    const message = params.message.trim();
    if (message.length === 0) {
      throw new GitError("Commit message must be non-empty.", GIT_ERROR_CODES.INVALID_INPUT);
    }

    const currentBranch = await this.getCurrentBranch();
    if (!params.allowProtected) {
      this.assertNotProtected(currentBranch, "commit");
    }

    const candidateFiles =
      params.files !== undefined ? Array.from(params.files) : await this.getChangedFiles();

    if (candidateFiles.length === 0) {
      throw new GitError("No changed files to stage and commit.", GIT_ERROR_CODES.INVALID_INPUT);
    }

    for (const file of candidateFiles) {
      if (isSensitiveFilePath(file)) {
        throw new GitError(
          `Refusing to stage sensitive file "${file}".`,
          GIT_ERROR_CODES.SENSITIVE_FILE,
        );
      }
    }

    await this.runGit(["add", "--", ...candidateFiles]);
    await this.runGit(["commit", "-m", message]);
    const sha = await this.getHeadSha();

    return {
      sha,
      committedFiles: candidateFiles,
    };
  }

  async pushBranch(branchName: string, remote = "origin"): Promise<void> {
    const valid = validateBranchName(branchName);
    this.assertNotProtected(valid, "push");
    await this.runGit(["push", "-u", remote, valid]);
  }

  async hasCommitMatching(
    branchName: string,
    messageSubstring: string,
  ): Promise<{ found: boolean; sha?: string }> {
    const valid = validateBranchName(branchName);
    const trimmedNeedle = messageSubstring.trim();
    if (trimmedNeedle.length === 0) {
      throw new GitError(
        "Commit search substring must be non-empty.",
        GIT_ERROR_CODES.INVALID_INPUT,
      );
    }

    const res = await this.runGit(
      ["log", valid, "--fixed-strings", `--grep=${trimmedNeedle}`, "-n", "1", "--format=%H"],
      true,
    );
    if (res.exitCode !== 0 || res.stdout.trim().length === 0) {
      return { found: false };
    }

    return {
      found: true,
      sha: res.stdout.trim(),
    };
  }
}
