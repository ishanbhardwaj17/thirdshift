import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  SONAR_API_ERROR_CODES,
  SonarApiError,
  SonarClient,
  type SonarIssue,
} from "../src/adapters/sonar-client.ts";
import { SonarScout, mapSonarIssueToWorkItem } from "../src/scouts/sonar-scout.ts";
import {
  WORK_ITEM_SEVERITIES,
  WORK_ITEM_TYPES,
} from "../src/state/work-item.ts";
import { WorkQueue } from "../src/state/work-queue.ts";

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      ...headers,
    },
  });
}

function makeIssue(overrides: Partial<SonarIssue> = {}): SonarIssue {
  return {
    key: "AY-1",
    rule: "typescript:S5852",
    severity: "CRITICAL",
    component: "org_proj:src/utils/parser.ts",
    project: "org_proj",
    line: 42,
    hash: "abc123",
    status: "OPEN",
    message: "Make sure the regex used here cannot lead to denial of service.",
    effort: "10min",
    type: "VULNERABILITY",
    tags: ["cwe", "regex"],
    ...overrides,
  };
}

describe("SonarClient", () => {
  it("paginates /api/issues/search across multiple pages and enforces maxItems cap", async () => {
    const requestedUrls: string[] = [];
    const seenAuthHeaders: string[] = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      requestedUrls.push(url);
      const headers = new Headers(init?.headers);
      seenAuthHeaders.push(headers.get("authorization") ?? "");

      const parsed = new URL(url);
      const page = Number(parsed.searchParams.get("p"));
      if (page === 1) {
        return jsonResponse({
          paging: { pageIndex: 1, pageSize: 2, total: 5 },
          issues: [
            makeIssue({ key: "k1", line: 1 }),
            makeIssue({ key: "k2", line: 2 }),
          ],
        });
      }
      if (page === 2) {
        return jsonResponse({
          paging: { pageIndex: 2, pageSize: 2, total: 5 },
          issues: [
            makeIssue({ key: "k3", line: 3 }),
            makeIssue({ key: "k4", line: 4 }),
          ],
        });
      }
      return jsonResponse({ paging: { pageIndex: page, pageSize: 2, total: 5 }, issues: [] });
    };

    const client = new SonarClient({
      baseUrl: "https://sonarcloud.io/",
      token: "super-secret-sonar-token",
      fetchImpl: mockFetch,
    });

    const issues = await client.searchIssues({
      projectKey: "org_proj",
      branch: "main",
      pageSize: 2,
      maxItems: 3,
    });

    assert.equal(issues.length, 3);
    assert.deepEqual(
      issues.map((item) => item.key),
      ["k1", "k2", "k3"],
    );
    assert.equal(requestedUrls.length, 2);
    assert.match(requestedUrls[0], /^https:\/\/sonarcloud\.io\/api\/issues\/search\?/);
    assert.match(requestedUrls[0], /branch=main/);
    assert.deepEqual(seenAuthHeaders, [
      "Bearer super-secret-sonar-token",
      "Bearer super-secret-sonar-token",
    ]);
  });

  it("maps 401/403/404 errors, retries 429 and 503, and redacts token from all errors", async () => {
    const secretToken = "squ_sensitive_token_999";

    for (const [status, expectedCode] of [
      [401, SONAR_API_ERROR_CODES.UNAUTHORIZED],
      [403, SONAR_API_ERROR_CODES.FORBIDDEN],
      [404, SONAR_API_ERROR_CODES.NOT_FOUND],
    ] as const) {
      const client = new SonarClient({
        token: secretToken,
        maxRetries: 0,
        fetchImpl: async () =>
          jsonResponse({ errors: [{ msg: `Rejected token ${secretToken}` }] }, status),
      });

      await assert.rejects(
        () => client.searchIssues({ projectKey: "org_proj" }),
        (error: unknown) => {
          assert.ok(error instanceof SonarApiError);
          assert.equal(error.code, expectedCode);
          assert.equal(error.statusCode, status);
          assert.ok(!error.message.includes(secretToken));
          assert.match(error.message, /\[REDACTED\]/);
          return true;
        },
      );
    }

    // 429 retry succeeds on second attempt
    let rateLimitCalls = 0;
    const retry429Client = new SonarClient({
      token: secretToken,
      maxRetries: 2,
      retryBaseDelayMs: 1,
      fetchImpl: async () => {
        rateLimitCalls += 1;
        if (rateLimitCalls === 1) {
          return jsonResponse({ errors: [{ msg: "Too many requests" }] }, 429, {
            "retry-after": "0",
          });
        }
        return jsonResponse({ paging: { total: 1 }, issues: [makeIssue({ key: "ok-after-429" })] });
      },
    });
    const after429 = await retry429Client.searchIssues({ projectKey: "org_proj" });
    assert.equal(rateLimitCalls, 2);
    assert.equal(after429[0].key, "ok-after-429");

    // 503 retry exhaustion throws API_ERROR with statusCode 503
    let calls503 = 0;
    const retry503Client = new SonarClient({
      token: secretToken,
      maxRetries: 2,
      retryBaseDelayMs: 1,
      fetchImpl: async () => {
        calls503 += 1;
        return new Response(`Upstream 503 for ${secretToken}`, { status: 503 });
      },
    });

    await assert.rejects(
      () => retry503Client.searchIssues({ projectKey: "org_proj" }),
      (error: unknown) => {
        assert.ok(error instanceof SonarApiError);
        assert.equal(error.code, SONAR_API_ERROR_CODES.API_ERROR);
        assert.equal(error.statusCode, 503);
        assert.ok(!error.message.includes(secretToken));
        return true;
      },
    );
    assert.equal(calls503, 3);
  });

  it("parses quality gate status (OK, ERROR with failing conditions) and rejects malformed JSON", async () => {
    const okClient = new SonarClient({
      token: "tok",
      fetchImpl: async () =>
        jsonResponse({
          projectStatus: {
            status: "OK",
            conditions: [{ status: "OK", metricKey: "new_bugs", actualValue: "0", errorThreshold: "0" }],
          },
        }),
    });
    const okGate = await okClient.getQualityGateStatus({ projectKey: "org_proj" });
    assert.equal(okGate.status, "OK");
    assert.equal(okGate.conditions.length, 1);

    const errClient = new SonarClient({
      token: "tok",
      fetchImpl: async () =>
        jsonResponse({
          projectStatus: {
            status: "ERROR",
            conditions: [
              { status: "ERROR", metricKey: "new_reliability_rating", actualValue: "4", errorThreshold: "1" },
            ],
          },
        }),
    });
    const errGate = await errClient.getQualityGateStatus({ projectKey: "org_proj" });
    assert.equal(errGate.status, "ERROR");
    assert.equal(errGate.conditions[0].metricKey, "new_reliability_rating");

    const malformedClient = new SonarClient({
      token: "tok",
      fetchImpl: async () => new Response("{ not json", { status: 200 }),
    });
    await assert.rejects(
      () => malformedClient.getQualityGateStatus({ projectKey: "org_proj" }),
      (error: unknown) =>
        error instanceof SonarApiError && error.code === SONAR_API_ERROR_CODES.INVALID_RESPONSE,
    );
  });
});

describe("SonarScout & mapSonarIssueToWorkItem", () => {
  let tempRoot = "";

  before(async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), "thirdshift-sonar-scout-"));
  });

  after(async () => {
    if (tempRoot.length > 0) {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("maps both classic type/severity and Clean Code impacts with deterministic fingerprints", () => {
    const classicMapped = mapSonarIssueToWorkItem(
      makeIssue({
        component: "org_proj:src/auth/login.ts",
        type: "VULNERABILITY",
        severity: "BLOCKER",
        line: 19,
        textRange: { startLine: 19, startOffset: 4, endLine: 19, endOffset: 28 },
      }),
      "org_proj",
    );

    assert.equal(classicMapped.filePath, "src/auth/login.ts");
    assert.equal(classicMapped.type, WORK_ITEM_TYPES.security);
    assert.equal(classicMapped.severity, WORK_ITEM_SEVERITIES.critical);
    assert.equal(
      classicMapped.fingerprint,
      "sonar:org_proj:typescript:S5852:src/auth/login.ts:19:4-19:28",
    );
    assert.equal(classicMapped.line, 19);
    assert.equal(classicMapped.metadata?.sonarIssueKey, "AY-1");
    assert.equal(classicMapped.metadata?.projectKey, "org_proj");

    // Clean Code impacts without classic severity/type and without line/textRange (falls back to issue.key)
    const cleanCodeMapped = mapSonarIssueToWorkItem(
      {
        key: "AY-2",
        rule: "typescript:S1854",
        component: "org_proj:src/worker.ts",
        hash: "hash-xyz",
        status: "OPEN",
        message: "Remove this useless assignment.",
        impacts: [
          { softwareQuality: "MAINTAINABILITY", severity: "LOW" },
          { softwareQuality: "RELIABILITY", severity: "HIGH" },
        ],
      },
      "org_proj",
    );

    assert.equal(cleanCodeMapped.filePath, "src/worker.ts");
    assert.equal(cleanCodeMapped.type, WORK_ITEM_TYPES.reliability);
    assert.equal(cleanCodeMapped.severity, WORK_ITEM_SEVERITIES.high);
    assert.equal(cleanCodeMapped.line, undefined);
    assert.equal(
      cleanCodeMapped.fingerprint,
      "sonar:org_proj:typescript:S1854:src/worker.ts:0:AY-2",
    );
  });

  it("skips non-actionable statuses and deduplicates idempotently into WorkQueue", async () => {
    const mockIssues: SonarIssue[] = [
      makeIssue({ key: "open-1", line: 10, status: "OPEN", type: "BUG", severity: "MAJOR" }),
      makeIssue({ key: "closed-1", line: 11, status: "CLOSED", type: "BUG", severity: "MAJOR" }),
      makeIssue({
        key: "fp-1",
        line: 12,
        status: "OPEN",
        issueStatus: "FALSE_POSITIVE",
        type: "CODE_SMELL",
        severity: "MINOR",
      }),
      makeIssue({ key: "open-2", line: 20, status: "OPEN", type: "VULNERABILITY", severity: "BLOCKER" }),
    ];

    const client = new SonarClient({
      token: "tok",
      fetchImpl: async () => jsonResponse({ paging: { total: mockIssues.length }, issues: mockIssues }),
    });
    const scout = new SonarScout(client, { projectKey: "org_proj" });

    const discovered = await scout.discover({ repoPath: "." });
    assert.equal(discovered.length, 2);
    assert.deepEqual(
      discovered.map((item) => item.metadata?.sonarIssueKey),
      ["open-1", "open-2"],
    );

    // Enqueue twice into WorkQueue -> second batch must be 100% deduplicated
    const queue = new WorkQueue(path.join(tempRoot, "queue-idempotency"));
    await queue.load();

    const firstBatch = await queue.enqueueMany(discovered);
    assert.equal(firstBatch.added.length, 2);
    assert.equal(firstBatch.skipped.length, 0);

    const secondBatch = await queue.enqueueMany(discovered);
    assert.equal(secondBatch.added.length, 0);
    assert.equal(secondBatch.skipped.length, 2);
    assert.equal(queue.getStats().total, 2);
  });

  it("enqueues multiple same-rule, same-line issues without fingerprint collisions", async () => {
    const issueA = makeIssue({
      key: "AZ-float-1",
      rule: "python:S1244",
      component: "org_proj:shared/semantic_cache.py",
      line: 122,
      textRange: { startLine: 122, startOffset: 8, endLine: 122, endOffset: 20 },
      type: "BUG",
      severity: "MAJOR",
      message: "Do not perform equality checks with floating point values.",
    });
    const issueB = makeIssue({
      key: "AZ-float-2",
      rule: "python:S1244",
      component: "org_proj:shared/semantic_cache.py",
      line: 122,
      textRange: { startLine: 122, startOffset: 28, endLine: 122, endOffset: 40 },
      type: "BUG",
      severity: "MAJOR",
      message: "Do not perform equality checks with floating point values.",
    });

    const mappedA = mapSonarIssueToWorkItem(issueA, "org_proj");
    const mappedB = mapSonarIssueToWorkItem(issueB, "org_proj");
    assert.notEqual(mappedA.fingerprint, mappedB.fingerprint);
    assert.equal(mappedA.metadata?.sonarIssueKey, "AZ-float-1");
    assert.equal(mappedB.metadata?.sonarIssueKey, "AZ-float-2");

    const queue = new WorkQueue(path.join(tempRoot, "same-line-regression"));
    await queue.load();

    const batch = await queue.enqueueMany([mappedA, mappedB]);
    assert.equal(batch.added.length, 2);
    assert.equal(batch.skipped.length, 0);
    assert.equal(queue.getStats().total, 2);
  });
});
