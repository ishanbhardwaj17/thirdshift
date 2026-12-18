import { access } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import {
  CHECK_PRESETS,
  detectCheckPreset,
  type CheckPreset,
} from "../scouts/local-check-scout.ts";
import { atomicWriteFile } from "../utils/atomic-fs.ts";

export const INIT_SCOUT_CHOICES = [
  "all",
  "local-check",
  "sonar",
  "flaky",
  "docs",
] as const;

export type InitScoutChoice = (typeof INIT_SCOUT_CHOICES)[number];

export interface InitOptions {
  targetDir: string;
  projectKey?: string;
  scout?: InitScoutChoice;
  checkPreset?: CheckPreset;
  baseBranch?: string;
  stateDir?: string;
  runsDir?: string;
  providerProfile?: string;
  model?: string;
  effort?: string;
  nonInteractive?: boolean;
  force?: boolean;
  createEnvExample?: boolean;
  promptImpl?: (question: string) => Promise<string>;
}

export interface InitResult {
  configPath: string;
  envExamplePath?: string;
  createdConfig: boolean;
  createdEnvExample: boolean;
  skippedExisting: string[];
  detectedPreset: "tsc" | "pytest" | null;
  summary: string;
}

const DEFAULT_STATE_DIR = "./state";
const DEFAULT_RUNS_DIR = "./runs";

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function askChoice(
  ask: (question: string) => Promise<string>,
  prompt: string,
  allowed: readonly string[],
  fallback: string,
): Promise<string> {
  const allowedSet = new Set(allowed.map((item) => item.toLowerCase()));
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const raw = (await ask(prompt)).trim().toLowerCase();
    if (raw.length === 0) {
      return fallback;
    }
    if (allowedSet.has(raw)) {
      return raw;
    }
  }
  return fallback;
}

async function askText(
  ask: (question: string) => Promise<string>,
  prompt: string,
  fallback: string,
): Promise<string> {
  const raw = (await ask(prompt)).trim();
  return raw.length > 0 ? raw : fallback;
}

function buildEnvExampleContent(projectKey: string): string {
  return [
    "# ThirdShift environment template (copy to .env and fill in real values locally)",
    "SONAR_ORG=your_sonar_org_here",
    "SONAR_PROJECT_KEY=your_thirdshift_project_key_here",
    `TARGET_SONAR_PROJECT_KEY=${projectKey || "your_target_sonar_project_key_here"}`,
    "SONAR_TOKEN=",
    "TARGET_REPO_PATH=.",
    "GROQ_API_KEY=",
    `THIRDSHIFT_STATE_DIR=${DEFAULT_STATE_DIR}`,
    `THIRDSHIFT_RUNS_DIR=${DEFAULT_RUNS_DIR}`,
    "",
  ].join("\n");
}

function buildNextStepsSummary(params: {
  scout: InitScoutChoice;
  checkPreset: CheckPreset;
  projectKey: string;
  configPath: string;
  createdConfig: boolean;
  skippedExisting: readonly string[];
}): string {
  const lines: string[] = [];
  if (params.createdConfig) {
    lines.push(`Created configuration: ${params.configPath}`);
  }
  if (params.skippedExisting.length > 0) {
    lines.push(
      `Preserved existing file(s) (pass --force to overwrite): ${params.skippedExisting.join(", ")}`,
    );
  }

  let scanCmd: string;
  if (params.scout === "local-check") {
    scanCmd = `thirdshift scan --scout local-check --check-preset ${params.checkPreset} --repo .`;
  } else if (params.scout === "sonar") {
    scanCmd = `thirdshift scan --project-key ${params.projectKey || "<project-key>"}`;
  } else if (params.scout === "flaky") {
    scanCmd = "thirdshift scan --scout flaky --repo .";
  } else if (params.scout === "docs") {
    scanCmd = "thirdshift scan --scout docs --repo .";
  } else {
    scanCmd = "thirdshift scan --scout all --repo .";
  }

  lines.push(
    "Next steps:",
    "  1. thirdshift doctor --dry-run",
    `  2. ${scanCmd}`,
    "  3. thirdshift shift --no-push --max-items 1",
  );
  return lines.join("\n");
}

export async function runInitWizard(options: InitOptions): Promise<InitResult> {
  const targetDir = path.resolve(options.targetDir);
  const detected = await detectCheckPreset(targetDir);
  const detectedPreset = detected?.preset ?? null;

  const isInteractive =
    options.nonInteractive !== true &&
    (options.promptImpl !== undefined || Boolean(process.stdin.isTTY));

  let scout: InitScoutChoice = options.scout ?? "local-check";
  let checkPreset: CheckPreset =
    options.checkPreset ?? (detectedPreset ?? CHECK_PRESETS.auto);
  let projectKey = options.projectKey?.trim() ?? "";
  let baseBranch = options.baseBranch?.trim() ?? "";
  let stateDir = options.stateDir?.trim() || DEFAULT_STATE_DIR;
  let runsDir = options.runsDir?.trim() || DEFAULT_RUNS_DIR;

  if (isInteractive) {
    let rl: ReturnType<typeof createInterface> | null = null;
    const ask =
      options.promptImpl ??
      (async (question: string) => {
        if (rl === null) {
          rl = createInterface({ input: process.stdin, output: process.stdout });
        }
        return rl.question(question);
      });

    try {
      const scoutChoice = await askChoice(
        ask,
        `Default scout (all/local-check/sonar/flaky/docs) [${scout}]: `,
        INIT_SCOUT_CHOICES,
        scout,
      );
      scout = scoutChoice as InitScoutChoice;

      if (scout === "sonar" || scout === "all") {
        projectKey = await askText(
          ask,
          `SonarQube project key [${projectKey || "optional"}]: `,
          projectKey,
        );
      }
      if (scout === "local-check" || scout === "all") {
        const presetChoice = await askChoice(
          ask,
          `Local check preset (auto/tsc/pytest/custom) [${checkPreset}]: `,
          Object.values(CHECK_PRESETS),
          checkPreset,
        );
        checkPreset = presetChoice as CheckPreset;
      }

      baseBranch = await askText(
        ask,
        `Base branch (leave blank to auto-detect) [${baseBranch || "auto"}]: `,
        baseBranch,
      );
      stateDir = await askText(ask, `State directory [${stateDir}]: `, stateDir);
      runsDir = await askText(ask, `Runs directory [${runsDir}]: `, runsDir);
    } finally {
      if (rl !== null) {
        (rl as ReturnType<typeof createInterface>).close();
      }
    }
  }

  const configObject: Record<string, unknown> = {
    targetRepoPath: ".",
    stateDir,
    runsDir,
    maxRunUsd: 5,
    shiftDurationMinutes: 360,
    tirionTimeoutSeconds: 300,
    maxRetriesPerItem: 2,
  };

  if (projectKey.length > 0) {
    configObject.targetSonarProjectKey = projectKey;
  }

  const defaultsMeta: Record<string, string> = {
    scout,
    checkPreset,
  };
  if (baseBranch.length > 0) defaultsMeta.baseBranch = baseBranch;
  if (options.providerProfile?.trim()) defaultsMeta.providerProfile = options.providerProfile.trim();
  if (options.model?.trim()) defaultsMeta.model = options.model.trim();
  if (options.effort?.trim()) defaultsMeta.effort = options.effort.trim();
  configObject.defaults = defaultsMeta;

  const configPath = path.join(targetDir, "thirdshift.config.json");
  const skippedExisting: string[] = [];
  const force = options.force ?? false;

  let createdConfig = false;
  if ((await fileExists(configPath)) && !force) {
    skippedExisting.push(configPath);
  } else {
    await atomicWriteFile(configPath, `${JSON.stringify(configObject, null, 2)}\n`);
    createdConfig = true;
  }

  let envExamplePath: string | undefined;
  let createdEnvExample = false;
  if (options.createEnvExample !== false) {
    envExamplePath = path.join(targetDir, ".env.example");
    if ((await fileExists(envExamplePath)) && !force) {
      skippedExisting.push(envExamplePath);
    } else {
      await atomicWriteFile(envExamplePath, buildEnvExampleContent(projectKey));
      createdEnvExample = true;
    }
  }

  const summary = buildNextStepsSummary({
    scout,
    checkPreset,
    projectKey,
    configPath,
    createdConfig,
    skippedExisting,
  });

  const result: InitResult = {
    configPath,
    createdConfig,
    createdEnvExample,
    skippedExisting,
    detectedPreset,
    summary,
  };
  if (envExamplePath !== undefined) {
    result.envExamplePath = envExamplePath;
  }

  return result;
}
