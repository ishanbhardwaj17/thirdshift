import { readFile } from "node:fs/promises";
import path from "node:path";

export interface ThirdShiftConfig {
  cwd: string;
  dryRun: boolean;
  sonarOrg: string;
  sonarProjectKey: string;
  targetSonarProjectKey: string;
  sonarToken: string | null;
  groqApiKey: string | null;
  targetRepoPath: string;
  stateDir: string;
  runsDir: string;
  maxRunUsd: number;
  shiftDurationMinutes: number;
  tirionTimeoutSeconds: number;
  maxRetriesPerItem: number;
}

export interface ConfigOverrides {
  dryRun?: boolean;
  sonarOrg?: string;
  sonarProjectKey?: string;
  targetSonarProjectKey?: string;
  sonarToken?: string | null;
  groqApiKey?: string | null;
  targetRepoPath?: string;
  stateDir?: string;
  runsDir?: string;
  maxRunUsd?: number;
  shiftDurationMinutes?: number;
  tirionTimeoutSeconds?: number;
  maxRetriesPerItem?: number;
}

export interface LoadConfigOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  envFilePath?: string;
  configFilePath?: string;
  cliOverrides?: ConfigOverrides;
}

export class ConfigError extends Error {
  readonly field: string;

  constructor(message: string, field = "config") {
    super(message);
    this.name = "ConfigError";
    this.field = field;
  }
}

interface RawFileConfig {
  dryRun?: unknown;
  sonarOrg?: unknown;
  sonarProjectKey?: unknown;
  targetSonarProjectKey?: unknown;
  sonarToken?: unknown;
  groqApiKey?: unknown;
  targetRepoPath?: unknown;
  stateDir?: unknown;
  runsDir?: unknown;
  maxRunUsd?: unknown;
  shiftDurationMinutes?: unknown;
  tirionTimeoutSeconds?: unknown;
  maxRetriesPerItem?: unknown;
}

const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

const DEFAULTS = {
  dryRun: false,
  sonarOrg: "",
  sonarProjectKey: "",
  targetSonarProjectKey: "",
  targetRepoPath: ".",
  stateDir: "./state",
  runsDir: "./runs",
  maxRunUsd: 5,
  shiftDurationMinutes: 360,
  tirionTimeoutSeconds: 300,
  maxRetriesPerItem: 2,
} as const;

function getErrorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function stripQuotesAndInlineComment(rawValue: string): string {
  const trimmed = rawValue.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === "\"" && last === "\"") || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1);
    }
  }

  const commentIndex = trimmed.indexOf(" #");
  return commentIndex >= 0 ? trimmed.slice(0, commentIndex).trim() : trimmed;
}

export function parseDotEnv(content: string): Record<string, string> {
  const parsed: Record<string, string> = {};
  const lines = content.split(/\r?\n/);

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      continue;
    }

    const line = trimmed.startsWith("export ") ? trimmed.slice(7).trim() : trimmed;
    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }

    const key = line.slice(0, eqIndex).trim();
    if (!ENV_KEY_PATTERN.test(key)) {
      continue;
    }

    const value = stripQuotesAndInlineComment(line.slice(eqIndex + 1));
    parsed[key] = value;
  }

  return parsed;
}

async function readOptionalEnvFile(envFilePath: string): Promise<Record<string, string>> {
  try {
    const content = await readFile(envFilePath, "utf8");
    return parseDotEnv(content);
  } catch (error: unknown) {
    if (getErrorCode(error) === "ENOENT") {
      return {};
    }
    const reason = error instanceof Error ? error.message : String(error);
    throw new ConfigError(`Unable to read env file "${envFilePath}": ${reason}`, "envFilePath");
  }
}

async function readOptionalJsonConfig(configFilePath: string): Promise<RawFileConfig> {
  let raw: string;
  try {
    raw = await readFile(configFilePath, "utf8");
  } catch (error: unknown) {
    if (getErrorCode(error) === "ENOENT") {
      return {};
    }
    const reason = error instanceof Error ? error.message : String(error);
    throw new ConfigError(
      `Unable to read config file "${configFilePath}": ${reason}`,
      "configFilePath",
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ConfigError(
      `Invalid JSON in config file "${configFilePath}": ${reason}`,
      "configFilePath",
    );
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ConfigError(
      `Config file "${configFilePath}" must contain a JSON object.`,
      "configFilePath",
    );
  }

  return parsed as RawFileConfig;
}

function buildEffectiveEnv(
  dotEnv: Record<string, string>,
  processEnv: NodeJS.ProcessEnv,
): Record<string, string | undefined> {
  const merged: Record<string, string | undefined> = { ...dotEnv };
  for (const [key, value] of Object.entries(processEnv)) {
    if (value !== undefined) {
      merged[key] = value;
    }
  }
  return merged;
}

function parseBooleanValue(value: unknown, field: string): boolean {
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "true" || normalized === "1") {
      return true;
    }
    if (normalized === "false" || normalized === "0") {
      return false;
    }
  }
  throw new ConfigError(
    `Invalid boolean for "${field}". Expected true, false, 1, or 0.`,
    field,
  );
}

function resolveBoolean(
  field: string,
  cliValue: boolean | undefined,
  envValue: string | undefined,
  fileValue: unknown,
  fallback: boolean,
): boolean {
  if (cliValue !== undefined) {
    return parseBooleanValue(cliValue, field);
  }
  if (envValue !== undefined && envValue.trim().length > 0) {
    return parseBooleanValue(envValue, field);
  }
  if (fileValue !== undefined) {
    return parseBooleanValue(fileValue, field);
  }
  return fallback;
}

function resolveString(
  field: string,
  cliValue: string | null | undefined,
  envValue: string | undefined,
  fileValue: unknown,
  fallback: string,
): string {
  if (cliValue !== undefined && cliValue !== null) {
    return cliValue.trim();
  }
  if (envValue !== undefined) {
    return envValue.trim();
  }
  if (fileValue !== undefined && fileValue !== null) {
    if (typeof fileValue !== "string") {
      throw new ConfigError(`Invalid string for "${field}" in config file.`, field);
    }
    return fileValue.trim();
  }
  return fallback;
}

function resolveOptionalSecret(
  field: string,
  cliValue: string | null | undefined,
  envValue: string | undefined,
  fileValue: unknown,
): string | null {
  if (cliValue !== undefined) {
    if (cliValue === null) {
      return null;
    }
    const trimmed = cliValue.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (envValue !== undefined) {
    const trimmed = envValue.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (fileValue !== undefined && fileValue !== null) {
    if (typeof fileValue !== "string") {
      throw new ConfigError(`Invalid string for "${field}" in config file.`, field);
    }
    const trimmed = fileValue.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  return null;
}

interface NumberBounds {
  min: number;
  max?: number;
  integer?: boolean;
}

function parseNumberValue(value: unknown, field: string, bounds: NumberBounds): number {
  let num: number;
  if (typeof value === "number") {
    num = value;
  } else if (typeof value === "string" && value.trim().length > 0) {
    num = Number(value.trim());
  } else {
    throw new ConfigError(`Invalid number for "${field}". Expected a finite number.`, field);
  }

  if (!Number.isFinite(num)) {
    throw new ConfigError(`Invalid number for "${field}". Expected a finite number.`, field);
  }
  if (bounds.integer && !Number.isInteger(num)) {
    throw new ConfigError(`Invalid integer for "${field}". Expected a whole number.`, field);
  }
  if (num < bounds.min) {
    throw new ConfigError(
      `Invalid value for "${field}": ${num}. Must be at least ${bounds.min}.`,
      field,
    );
  }
  if (bounds.max !== undefined && num > bounds.max) {
    throw new ConfigError(
      `Invalid value for "${field}": ${num}. Must be at most ${bounds.max}.`,
      field,
    );
  }
  return num;
}

function resolveNumber(
  field: string,
  cliValue: number | undefined,
  envValue: string | undefined,
  fileValue: unknown,
  fallback: number,
  bounds: NumberBounds,
): number {
  if (cliValue !== undefined) {
    return parseNumberValue(cliValue, field, bounds);
  }
  if (envValue !== undefined && envValue.trim().length > 0) {
    return parseNumberValue(envValue, field, bounds);
  }
  if (fileValue !== undefined) {
    return parseNumberValue(fileValue, field, bounds);
  }
  return fallback;
}

function resolveRequiredPath(
  cwd: string,
  field: string,
  cliValue: string | undefined,
  envValue: string | undefined,
  fileValue: unknown,
  fallback: string,
): string {
  const raw = resolveString(field, cliValue, envValue, fileValue, fallback);
  if (raw.length === 0) {
    throw new ConfigError(`Path "${field}" cannot be empty.`, field);
  }
  return path.resolve(cwd, raw);
}

export async function loadConfig(options: LoadConfigOptions = {}): Promise<ThirdShiftConfig> {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const envFilePath = options.envFilePath ?? path.join(cwd, ".env");
  const configFilePath = options.configFilePath ?? path.join(cwd, "thirdshift.config.json");
  const cli = options.cliOverrides ?? {};

  const [dotEnv, fileConfig] = await Promise.all([
    readOptionalEnvFile(envFilePath),
    readOptionalJsonConfig(configFilePath),
  ]);
  const env = buildEffectiveEnv(dotEnv, options.env ?? process.env);

  const dryRun = resolveBoolean(
    "dryRun",
    cli.dryRun,
    env.THIRDSHIFT_DRY_RUN,
    fileConfig.dryRun,
    DEFAULTS.dryRun,
  );

  const sonarOrg = resolveString(
    "sonarOrg",
    cli.sonarOrg,
    env.SONAR_ORG,
    fileConfig.sonarOrg,
    DEFAULTS.sonarOrg,
  );
  const sonarProjectKey = resolveString(
    "sonarProjectKey",
    cli.sonarProjectKey,
    env.SONAR_PROJECT_KEY,
    fileConfig.sonarProjectKey,
    DEFAULTS.sonarProjectKey,
  );
  const targetSonarProjectKey = resolveString(
    "targetSonarProjectKey",
    cli.targetSonarProjectKey,
    env.TARGET_SONAR_PROJECT_KEY,
    fileConfig.targetSonarProjectKey,
    DEFAULTS.targetSonarProjectKey,
  );

  const sonarToken = resolveOptionalSecret(
    "sonarToken",
    cli.sonarToken,
    env.SONAR_TOKEN,
    fileConfig.sonarToken,
  );
  const groqApiKey = resolveOptionalSecret(
    "groqApiKey",
    cli.groqApiKey,
    env.GROQ_API_KEY,
    fileConfig.groqApiKey,
  );

  const targetRepoPath = resolveRequiredPath(
    cwd,
    "targetRepoPath",
    cli.targetRepoPath,
    env.TARGET_REPO_PATH,
    fileConfig.targetRepoPath,
    DEFAULTS.targetRepoPath,
  );
  const stateDir = resolveRequiredPath(
    cwd,
    "stateDir",
    cli.stateDir,
    env.THIRDSHIFT_STATE_DIR,
    fileConfig.stateDir,
    DEFAULTS.stateDir,
  );
  const runsDir = resolveRequiredPath(
    cwd,
    "runsDir",
    cli.runsDir,
    env.THIRDSHIFT_RUNS_DIR,
    fileConfig.runsDir,
    DEFAULTS.runsDir,
  );

  if (stateDir === runsDir) {
    throw new ConfigError(
      `stateDir and runsDir must be distinct directories (both resolved to "${stateDir}").`,
      "stateDir",
    );
  }

  const maxRunUsd = resolveNumber(
    "maxRunUsd",
    cli.maxRunUsd,
    env.THIRDSHIFT_MAX_RUN_USD ?? env.MAX_RUN_USD,
    fileConfig.maxRunUsd,
    DEFAULTS.maxRunUsd,
    { min: 0.01 },
  );
  const shiftDurationMinutes = resolveNumber(
    "shiftDurationMinutes",
    cli.shiftDurationMinutes,
    env.THIRDSHIFT_SHIFT_DURATION_MINUTES,
    fileConfig.shiftDurationMinutes,
    DEFAULTS.shiftDurationMinutes,
    { min: 1, integer: true },
  );
  const tirionTimeoutSeconds = resolveNumber(
    "tirionTimeoutSeconds",
    cli.tirionTimeoutSeconds,
    env.THIRDSHIFT_TIRION_TIMEOUT_SECONDS,
    fileConfig.tirionTimeoutSeconds,
    DEFAULTS.tirionTimeoutSeconds,
    { min: 10, max: 3600, integer: true },
  );
  const maxRetriesPerItem = resolveNumber(
    "maxRetriesPerItem",
    cli.maxRetriesPerItem,
    env.THIRDSHIFT_MAX_RETRIES_PER_ITEM,
    fileConfig.maxRetriesPerItem,
    DEFAULTS.maxRetriesPerItem,
    { min: 0, max: 10, integer: true },
  );

  if (!dryRun) {
    if (sonarToken === null) {
      throw new ConfigError(
        "Missing required SONAR_TOKEN. Set SONAR_TOKEN in your environment or .env file, or run with dryRun enabled.",
        "sonarToken",
      );
    }
    if (groqApiKey === null) {
      throw new ConfigError(
        "Missing required GROQ_API_KEY. Set GROQ_API_KEY in your environment or .env file, or run with dryRun enabled.",
        "groqApiKey",
      );
    }
  }

  return {
    cwd,
    dryRun,
    sonarOrg,
    sonarProjectKey,
    targetSonarProjectKey,
    sonarToken,
    groqApiKey,
    targetRepoPath,
    stateDir,
    runsDir,
    maxRunUsd,
    shiftDurationMinutes,
    tirionTimeoutSeconds,
    maxRetriesPerItem,
  };
}
