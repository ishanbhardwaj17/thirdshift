import type { SonarClient, SonarImpact, SonarIssue } from "../adapters/sonar-client.ts";
import {
  WORK_ITEM_SEVERITIES,
  WORK_ITEM_SOURCES,
  WORK_ITEM_TYPES,
  type NewWorkItemInput,
  type WorkItemSeverity,
  type WorkItemType,
} from "../state/work-item.ts";
import type { Scout, ScoutContext } from "./scout.ts";

export interface SonarScoutOptions {
  projectKey?: string;
  branch?: string;
  pullRequest?: string;
  maxItems?: number;
  severities?: readonly WorkItemSeverity[];
  types?: readonly WorkItemType[];
}

const NON_ACTIONABLE_STATUSES = new Set([
  "CLOSED",
  "RESOLVED",
  "FALSE_POSITIVE",
  "ACCEPTED",
  "WONTFIX",
]);

const SEVERITY_RANK: Record<WorkItemSeverity, number> = {
  [WORK_ITEM_SEVERITIES.critical]: 0,
  [WORK_ITEM_SEVERITIES.high]: 1,
  [WORK_ITEM_SEVERITIES.medium]: 2,
  [WORK_ITEM_SEVERITIES.low]: 3,
};

function deriveRelativeFilePath(component: string, projectKey: string): string {
  const prefix = `${projectKey}:`;
  let filePath = component.startsWith(prefix) ? component.slice(prefix.length) : component;
  filePath = filePath.replace(/^\/+/, "");
  return filePath.length > 0 ? filePath : component;
}

function mapQualityStringToType(raw: string): WorkItemType {
  const normalized = raw.trim().toUpperCase();
  if (
    normalized === "VULNERABILITY" ||
    normalized === "SECURITY" ||
    normalized === "SECURITY_HOTSPOT"
  ) {
    return WORK_ITEM_TYPES.security;
  }
  if (normalized === "BUG" || normalized === "RELIABILITY") {
    return WORK_ITEM_TYPES.reliability;
  }
  return WORK_ITEM_TYPES.maintainability;
}

function resolveWorkItemType(issue: SonarIssue): WorkItemType {
  if (Array.isArray(issue.impacts) && issue.impacts.length > 0) {
    const qualities = issue.impacts.map((impact) => mapQualityStringToType(impact.softwareQuality));
    if (qualities.includes(WORK_ITEM_TYPES.security)) {
      return WORK_ITEM_TYPES.security;
    }
    if (qualities.includes(WORK_ITEM_TYPES.reliability)) {
      return WORK_ITEM_TYPES.reliability;
    }
  }

  if (typeof issue.type === "string" && issue.type.trim().length > 0) {
    return mapQualityStringToType(issue.type);
  }

  return WORK_ITEM_TYPES.maintainability;
}

function mapClassicSeverity(raw: string): WorkItemSeverity {
  const normalized = raw.trim().toUpperCase();
  if (normalized === "BLOCKER") {
    return WORK_ITEM_SEVERITIES.critical;
  }
  if (normalized === "CRITICAL") {
    return WORK_ITEM_SEVERITIES.high;
  }
  if (normalized === "MAJOR") {
    return WORK_ITEM_SEVERITIES.medium;
  }
  return WORK_ITEM_SEVERITIES.low;
}

function mapImpactSeverity(raw: string): WorkItemSeverity {
  const normalized = raw.trim().toUpperCase();
  if (normalized === "BLOCKER") {
    return WORK_ITEM_SEVERITIES.critical;
  }
  if (normalized === "HIGH") {
    return WORK_ITEM_SEVERITIES.high;
  }
  if (normalized === "MEDIUM") {
    return WORK_ITEM_SEVERITIES.medium;
  }
  return WORK_ITEM_SEVERITIES.low;
}

function selectHighestImpact(impacts: readonly SonarImpact[]): SonarImpact | undefined {
  let best: SonarImpact | undefined;
  let bestRank = Number.POSITIVE_INFINITY;

  for (const impact of impacts) {
    const rank = SEVERITY_RANK[mapImpactSeverity(impact.severity)];
    if (rank < bestRank) {
      best = impact;
      bestRank = rank;
    }
  }
  return best;
}

function resolveWorkItemSeverity(issue: SonarIssue): WorkItemSeverity {
  if (typeof issue.severity === "string" && issue.severity.trim().length > 0) {
    return mapClassicSeverity(issue.severity);
  }

  if (Array.isArray(issue.impacts) && issue.impacts.length > 0) {
    const topImpact = selectHighestImpact(issue.impacts);
    if (topImpact !== undefined) {
      return mapImpactSeverity(topImpact.severity);
    }
  }

  return WORK_ITEM_SEVERITIES.low;
}

function formatTextRangeSpan(issue: SonarIssue): string | null {
  const range = issue.textRange;
  if (
    range !== undefined &&
    Number.isInteger(range.startLine) &&
    Number.isInteger(range.startOffset) &&
    Number.isInteger(range.endLine) &&
    Number.isInteger(range.endOffset)
  ) {
    return `${range.startLine}:${range.startOffset}-${range.endLine}:${range.endOffset}`;
  }
  return null;
}

function buildSonarFingerprint(issue: SonarIssue, projectKey: string, filePath: string): string {
  const base = `sonar:${projectKey}:${issue.rule}:${filePath}`;
  const span = formatTextRangeSpan(issue);
  if (span !== null) {
    return `${base}:${span}`;
  }
  const line =
    typeof issue.line === "number" && Number.isInteger(issue.line) && issue.line >= 1
      ? issue.line
      : 0;
  return `${base}:${line}:${issue.key}`;
}

function isActionableIssue(issue: SonarIssue): boolean {
  const status = issue.status.trim().toUpperCase();
  const issueStatus = issue.issueStatus?.trim().toUpperCase();
  if (NON_ACTIONABLE_STATUSES.has(status)) {
    return false;
  }
  if (issueStatus !== undefined && NON_ACTIONABLE_STATUSES.has(issueStatus)) {
    return false;
  }
  return true;
}

export function mapSonarIssueToWorkItem(issue: SonarIssue, projectKey: string): NewWorkItemInput {
  const filePath = deriveRelativeFilePath(issue.component, projectKey);
  const type = resolveWorkItemType(issue);
  const severity = resolveWorkItemSeverity(issue);
  const fingerprint = buildSonarFingerprint(issue, projectKey, filePath);
  const topImpact =
    Array.isArray(issue.impacts) && issue.impacts.length > 0
      ? selectHighestImpact(issue.impacts)
      : undefined;

  const locationLabel =
    typeof issue.line === "number" && issue.line >= 1 ? `${filePath}:${issue.line}` : filePath;

  const metadata: Record<string, unknown> = {
    sonarIssueKey: issue.key,
    projectKey,
    rule: issue.rule,
    sonarSeverity: issue.severity ?? topImpact?.severity ?? "UNKNOWN",
    sonarType: issue.type ?? topImpact?.softwareQuality ?? "UNKNOWN",
    status: issue.issueStatus ?? issue.status,
  };

  if (issue.effort !== undefined) {
    metadata.effort = issue.effort;
  }
  if (Array.isArray(issue.tags)) {
    metadata.tags = [...issue.tags];
  }

  const input: NewWorkItemInput = {
    fingerprint,
    source: WORK_ITEM_SOURCES.sonar,
    type,
    severity,
    title: `[${issue.rule}] ${issue.message}`,
    description: `SonarQube issue ${issue.rule} at ${locationLabel}: ${issue.message}`,
    filePath,
    ruleId: issue.rule,
    metadata,
  };

  if (typeof issue.line === "number" && Number.isInteger(issue.line) && issue.line >= 1) {
    input.line = issue.line;
  }

  return input;
}

export class SonarScout implements Scout {
  readonly name = "sonar";
  readonly source = WORK_ITEM_SOURCES.sonar;
  private readonly client: SonarClient;
  private readonly options: SonarScoutOptions;

  constructor(client: SonarClient, options: SonarScoutOptions = {}) {
    this.client = client;
    this.options = options;
  }

  async discover(ctx: ScoutContext): Promise<NewWorkItemInput[]> {
    const projectKey = (ctx.projectKey ?? this.options.projectKey ?? "").trim();
    if (projectKey.length === 0) {
      throw new Error("SonarScout requires a non-empty projectKey.");
    }

    const issues = await this.client.searchIssues({
      projectKey,
      branch: ctx.branch ?? this.options.branch,
      pullRequest: this.options.pullRequest,
      resolved: false,
      maxItems: this.options.maxItems,
      signal: ctx.signal,
    });

    const allowedSeverities =
      this.options.severities !== undefined ? new Set(this.options.severities) : null;
    const allowedTypes = this.options.types !== undefined ? new Set(this.options.types) : null;

    const results: NewWorkItemInput[] = [];
    for (const issue of issues) {
      if (!isActionableIssue(issue)) {
        continue;
      }

      const mapped = mapSonarIssueToWorkItem(issue, projectKey);
      if (allowedSeverities !== null && !allowedSeverities.has(mapped.severity)) {
        continue;
      }
      if (allowedTypes !== null && !allowedTypes.has(mapped.type)) {
        continue;
      }

      results.push(mapped);
    }

    return results;
  }
}
