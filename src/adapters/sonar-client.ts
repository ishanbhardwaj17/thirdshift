export const SONAR_API_ERROR_CODES = {
  UNAUTHORIZED: "UNAUTHORIZED",
  FORBIDDEN: "FORBIDDEN",
  NOT_FOUND: "NOT_FOUND",
  RATE_LIMITED: "RATE_LIMITED",
  NETWORK: "NETWORK",
  API_ERROR: "API_ERROR",
  INVALID_RESPONSE: "INVALID_RESPONSE",
} as const;

export type SonarApiErrorCode =
  (typeof SONAR_API_ERROR_CODES)[keyof typeof SONAR_API_ERROR_CODES];

export const SONAR_QUALITY_GATE_STATUSES = {
  OK: "OK",
  WARN: "WARN",
  ERROR: "ERROR",
  NONE: "NONE",
} as const;

export type SonarQualityGateStatusValue =
  (typeof SONAR_QUALITY_GATE_STATUSES)[keyof typeof SONAR_QUALITY_GATE_STATUSES];

export interface SonarImpact {
  softwareQuality: string;
  severity: string;
}

export interface SonarTextRange {
  startLine: number;
  endLine: number;
  startOffset: number;
  endOffset: number;
}

export interface SonarIssue {
  key: string;
  rule: string;
  severity?: string;
  component: string;
  project?: string;
  line?: number;
  textRange?: SonarTextRange;
  hash?: string;
  status: string;
  issueStatus?: string;
  message: string;
  effort?: string;
  type?: string;
  tags?: string[];
  impacts?: SonarImpact[];
}

export interface SonarQualityGateCondition {
  status: string;
  metricKey: string;
  comparator?: string;
  errorThreshold?: string;
  actualValue?: string;
}

export interface SonarQualityGateStatus {
  status: SonarQualityGateStatusValue;
  conditions: SonarQualityGateCondition[];
}

export interface SonarClientOptions {
  baseUrl?: string;
  token: string;
  timeoutMs?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  fetchImpl?: typeof fetch;
}

export interface SearchIssuesParams {
  projectKey: string;
  branch?: string;
  pullRequest?: string;
  resolved?: boolean;
  pageSize?: number;
  maxItems?: number;
  signal?: AbortSignal;
}

export interface QualityGateParams {
  projectKey: string;
  branch?: string;
  pullRequest?: string;
  signal?: AbortSignal;
}

export class SonarApiError extends Error {
  readonly code: SonarApiErrorCode;
  readonly statusCode?: number;

  constructor(
    message: string,
    code: SonarApiErrorCode,
    options?: { statusCode?: number; cause?: unknown },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "SonarApiError";
    this.code = code;
    if (options?.statusCode !== undefined) {
      this.statusCode = options.statusCode;
    }
  }
}

const DEFAULT_BASE_URL = "https://sonarcloud.io";
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_BASE_DELAY_MS = 200;
const MAX_RETRY_DELAY_MS = 10_000;
const DEFAULT_PAGE_SIZE = 100;
const DEFAULT_MAX_ITEMS = 200;
const MAX_SONAR_PAGE_SIZE = 500;
const RETRYABLE_HTTP_STATUSES = new Set([429, 502, 503, 504]);
const VALID_QG_STATUSES = new Set<string>(Object.values(SONAR_QUALITY_GATE_STATUSES));

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function redactSecret(text: string, secret: string): string {
  if (secret.length === 0) {
    return text;
  }
  return text.split(secret).join("[REDACTED]");
}

function buildRequestSignal(timeoutMs: number, callerSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (callerSignal === undefined) {
    return timeoutSignal;
  }
  return AbortSignal.any([callerSignal, timeoutSignal]);
}

function parseRetryAfterMs(headerValue: string | null, fallbackMs: number): number {
  if (headerValue === null) {
    return fallbackMs;
  }
  const trimmed = headerValue.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const parsedMs = Math.round(Number(trimmed) * 1000);
    return Math.min(Math.max(parsedMs, 0), MAX_RETRY_DELAY_MS);
  }
  return fallbackMs;
}

function mapHttpStatusToErrorCode(status: number): SonarApiErrorCode {
  if (status === 401) {
    return SONAR_API_ERROR_CODES.UNAUTHORIZED;
  }
  if (status === 403) {
    return SONAR_API_ERROR_CODES.FORBIDDEN;
  }
  if (status === 404) {
    return SONAR_API_ERROR_CODES.NOT_FOUND;
  }
  if (status === 429) {
    return SONAR_API_ERROR_CODES.RATE_LIMITED;
  }
  return SONAR_API_ERROR_CODES.API_ERROR;
}

async function readSafeErrorDetail(response: Response, token: string): Promise<string> {
  try {
    const raw = await response.text();
    if (raw.trim().length === 0) {
      return response.statusText || `HTTP ${response.status}`;
    }
    try {
      const parsed = JSON.parse(raw) as { errors?: Array<{ msg?: unknown }> };
      const firstMsg = parsed.errors?.[0]?.msg;
      if (typeof firstMsg === "string" && firstMsg.trim().length > 0) {
        return redactSecret(firstMsg.trim(), token);
      }
    } catch {
      return redactSecret(raw.trim().slice(0, 200), token);
    }
    return redactSecret(raw.trim().slice(0, 200), token);
  } catch {
    return response.statusText || `HTTP ${response.status}`;
  }
}

interface RawIssuesSearchResponse {
  total?: unknown;
  paging?: { total?: unknown; pageIndex?: unknown; pageSize?: unknown };
  issues?: unknown;
}

interface RawQualityGateResponse {
  projectStatus?: {
    status?: unknown;
    conditions?: unknown;
  };
}

export class SonarClient {
  readonly baseUrl: string;
  private readonly token: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: SonarClientOptions) {
    if (typeof options.token !== "string" || options.token.trim().length === 0) {
      throw new SonarApiError(
        "SonarQube token must be a non-empty string.",
        SONAR_API_ERROR_CODES.UNAUTHORIZED,
      );
    }

    const rawBaseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).trim();
    let end = rawBaseUrl.length;
    while (end > 0 && rawBaseUrl[end - 1] === "/") {
      end -= 1;
    }
    this.baseUrl = rawBaseUrl.slice(0, end);
    this.token = options.token.trim();
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  private async requestJson<T>(
    endpointPath: string,
    query: URLSearchParams,
    callerSignal?: AbortSignal,
  ): Promise<T> {
    const url = `${this.baseUrl}${endpointPath}?${query.toString()}`;

    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      const backoffMs = Math.min(this.retryBaseDelayMs * (attempt + 1), MAX_RETRY_DELAY_MS);
      let response: Response;

      try {
        response = await this.fetchImpl(url, {
          method: "GET",
          headers: {
            Authorization: `Bearer ${this.token}`,
            Accept: "application/json",
          },
          signal: buildRequestSignal(this.timeoutMs, callerSignal),
        });
      } catch (error: unknown) {
        if (callerSignal?.aborted || attempt === this.maxRetries) {
          const rawReason = error instanceof Error ? error.message : String(error);
          const safeReason = redactSecret(rawReason, this.token);
          throw new SonarApiError(
            `SonarQube network request failed for ${endpointPath}: ${safeReason}`,
            SONAR_API_ERROR_CODES.NETWORK,
          );
        }
        await sleep(backoffMs);
        continue;
      }

      if (RETRYABLE_HTTP_STATUSES.has(response.status) && attempt < this.maxRetries) {
        const waitMs =
          response.status === 429
            ? parseRetryAfterMs(response.headers.get("retry-after"), backoffMs)
            : backoffMs;
        await sleep(waitMs);
        continue;
      }

      if (!response.ok) {
        const detail = await readSafeErrorDetail(response, this.token);
        throw new SonarApiError(
          `SonarQube API error (${response.status}) on ${endpointPath}: ${detail}`,
          mapHttpStatusToErrorCode(response.status),
          { statusCode: response.status },
        );
      }

      return this.parseJsonResponse<T>(response, endpointPath);
    }

    throw new SonarApiError(
      `SonarQube request exhausted retries for ${endpointPath}.`,
      SONAR_API_ERROR_CODES.NETWORK,
    );
  }

  private async parseJsonResponse<T>(response: Response, endpointPath: string): Promise<T> {
    let rawText: string;
    try {
      rawText = await response.text();
    } catch (error: unknown) {
      const safeReason = redactSecret(
        error instanceof Error ? error.message : String(error),
        this.token,
      );
      throw new SonarApiError(
        `Failed to read SonarQube response body for ${endpointPath}: ${safeReason}`,
        SONAR_API_ERROR_CODES.INVALID_RESPONSE,
        { statusCode: response.status },
      );
    }

    try {
      return JSON.parse(rawText) as T;
    } catch (error: unknown) {
      const safeReason = redactSecret(
        error instanceof Error ? error.message : String(error),
        this.token,
      );
      throw new SonarApiError(
        `Invalid JSON returned by SonarQube for ${endpointPath}: ${safeReason}`,
        SONAR_API_ERROR_CODES.INVALID_RESPONSE,
        { statusCode: response.status },
      );
    }
  }

  async searchIssues(params: SearchIssuesParams): Promise<SonarIssue[]> {
    const projectKey = params.projectKey.trim();
    const maxItems = Math.max(1, params.maxItems ?? DEFAULT_MAX_ITEMS);
    const configuredPageSize = Math.min(
      Math.max(1, params.pageSize ?? DEFAULT_PAGE_SIZE),
      MAX_SONAR_PAGE_SIZE,
    );
    const resolved = params.resolved ?? false;

    const collected: SonarIssue[] = [];
    let page = 1;

    while (collected.length < maxItems) {
      const remaining = maxItems - collected.length;
      const ps = Math.min(configuredPageSize, remaining);
      const query = new URLSearchParams({
        componentKeys: projectKey,
        resolved: resolved ? "true" : "false",
        p: String(page),
        ps: String(ps),
      });

      if (params.branch !== undefined && params.branch.trim().length > 0) {
        query.set("branch", params.branch.trim());
      }
      if (params.pullRequest !== undefined && params.pullRequest.trim().length > 0) {
        query.set("pullRequest", params.pullRequest.trim());
      }

      const payload = await this.requestJson<RawIssuesSearchResponse>(
        "/api/issues/search",
        query,
        params.signal,
      );

      if (!Array.isArray(payload.issues)) {
        throw new SonarApiError(
          'Unexpected SonarQube /api/issues/search payload: missing "issues" array.',
          SONAR_API_ERROR_CODES.INVALID_RESPONSE,
        );
      }

      const pageIssues = payload.issues as SonarIssue[];
      for (const issue of pageIssues) {
        if (collected.length < maxItems) {
          collected.push(issue);
        }
      }

      const totalRaw = payload.paging?.total ?? payload.total;
      const total = typeof totalRaw === "number" ? totalRaw : collected.length;

      if (pageIssues.length === 0 || collected.length >= total || page * ps >= total) {
        break;
      }

      page += 1;
    }

    return collected;
  }

  async getQualityGateStatus(params: QualityGateParams): Promise<SonarQualityGateStatus> {
    const query = new URLSearchParams({
      projectKey: params.projectKey.trim(),
    });

    if (params.branch !== undefined && params.branch.trim().length > 0) {
      query.set("branch", params.branch.trim());
    }
    if (params.pullRequest !== undefined && params.pullRequest.trim().length > 0) {
      query.set("pullRequest", params.pullRequest.trim());
    }

    const payload = await this.requestJson<RawQualityGateResponse>(
      "/api/qualitygates/project_status",
      query,
      params.signal,
    );

    const statusValue = payload.projectStatus?.status;
    if (typeof statusValue !== "string" || !VALID_QG_STATUSES.has(statusValue)) {
      throw new SonarApiError(
        `Unexpected SonarQube quality gate status: "${String(statusValue)}".`,
        SONAR_API_ERROR_CODES.INVALID_RESPONSE,
      );
    }

    const rawConditions = payload.projectStatus?.conditions;
    const conditions: SonarQualityGateCondition[] = Array.isArray(rawConditions)
      ? (rawConditions as SonarQualityGateCondition[])
      : [];

    return {
      status: statusValue as SonarQualityGateStatusValue,
      conditions,
    };
  }
}
