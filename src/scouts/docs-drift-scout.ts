import { spawn } from "node:child_process";
import { access, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { buildWorkerEnv } from "../engine/shift-runner.ts";
import {
  WORK_ITEM_SEVERITIES,
  WORK_ITEM_SOURCES,
  WORK_ITEM_TYPES,
  type NewWorkItemInput,
  type WorkItemSeverity,
} from "../state/work-item.ts";
import { terminateChildProcessTree } from "../utils/process-tree.ts";
import { redactSensitiveText } from "../workers/tirion-worker.ts";
import type { Scout, ScoutContext } from "./scout.ts";

export const DOCS_DRIFT_RULES = {
  brokenLink: "docs-broken-link",
  brokenAnchor: "docs-broken-anchor",
  staleNpmScript: "docs-stale-npm-script",
  invalidJsonBlock: "docs-invalid-json",
  staleCliFlag: "docs-stale-cli-flag",
} as const;

export type DocsDriftRuleId = (typeof DOCS_DRIFT_RULES)[keyof typeof DOCS_DRIFT_RULES];

export interface DocsDriftFinding {
  filePath: string;
  line: number;
  ruleId: DocsDriftRuleId;
  severity: WorkItemSeverity;
  message: string;
  target?: string;
}

export interface DocsDriftScanContext {
  filePath: string;
  repoPath: string;
  existingFiles: Set<string>;
  headingsByFile: Map<string, Set<string>>;
  npmScripts?: Set<string>;
  validCliFlags?: Set<string>;
  cliBinaryName?: string;
}

export interface DocsDriftScoutOptions {
  paths?: readonly string[];
  helpCommand?: string;
  helpArgs?: readonly string[];
  cliName?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  maxFindings?: number;
  spawnImpl?: typeof spawn;
  env?: NodeJS.ProcessEnv;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_OUTPUT_BYTES = 524_288;
const DEFAULT_MAX_FINDINGS = 100;
const MAX_WALK_DEPTH = 12;
const MAX_INDEXED_FILES = 10_000;

const IGNORED_DIRS = new Set<string>([
  "node_modules",
  ".git",
  "dist",
  "state",
  "runs",
  ".thirdshift",
]);

const DEFAULT_ROOT_DOCS = ["README.md", "CONTRIBUTING.md", "CHANGELOG.md"];

const SHELL_FENCE_LANGS = new Set<string>([
  "",
  "sh",
  "bash",
  "zsh",
  "shell",
  "console",
  "powershell",
  "pwsh",
  "ps1",
  "cmd",
  "bat",
  "text",
  "txt",
]);

const CLI_FENCE_LANGS = new Set<string>([
  "",
  "sh",
  "bash",
  "zsh",
  "shell",
  "console",
  "powershell",
  "pwsh",
  "ps1",
  "cmd",
  "bat",
]);

function isAsciiLower(code: number): boolean {
  return code >= 97 && code <= 122;
}

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isFlagBodyChar(code: number): boolean {
  return isAsciiLower(code) || isAsciiDigit(code) || code === 45;
}

function isWhitespaceChar(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\r" || ch === "\n";
}

function toPosixRelative(filePath: string): string {
  let normalized = filePath.replace(/\\/g, "/");
  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  while (normalized.endsWith("/") && normalized.length > 1) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

function splitLines(text: string): string[] {
  const raw = text.split("\n");
  for (let i = 0; i < raw.length; i += 1) {
    const line = raw[i];
    if (line.endsWith("\r")) {
      raw[i] = line.slice(0, -1);
    }
  }
  return raw;
}

interface FenceMarker {
  char: "`" | "~";
  length: number;
  language: string;
}

function parseFenceOpen(line: string): FenceMarker | null {
  let cursor = 0;
  while (cursor < line.length && cursor < 3 && line[cursor] === " ") {
    cursor += 1;
  }
  const ch = line[cursor];
  if (ch !== "`" && ch !== "~") {
    return null;
  }
  let count = 0;
  while (cursor + count < line.length && line[cursor + count] === ch) {
    count += 1;
  }
  if (count < 3) {
    return null;
  }
  const info = line.slice(cursor + count).trim();
  if (ch === "`" && info.includes("`")) {
    return null;
  }
  const spaceIdx = info.search(/[ \t]/);
  const lang = (spaceIdx === -1 ? info : info.slice(0, spaceIdx)).toLowerCase();
  return { char: ch, length: count, language: lang };
}

function isFenceClose(line: string, open: FenceMarker): boolean {
  let cursor = 0;
  while (cursor < line.length && cursor < 3 && line[cursor] === " ") {
    cursor += 1;
  }
  let count = 0;
  while (cursor + count < line.length && line[cursor + count] === open.char) {
    count += 1;
  }
  if (count < open.length) {
    return false;
  }
  return line.slice(cursor + count).trim().length === 0;
}

function unwrapInlineLinksForSlug(text: string): string {
  let result = "";
  let i = 0;
  while (i < text.length) {
    if (text[i] === "[" && (i === 0 || text[i - 1] !== "\\")) {
      const closeBracket = text.indexOf("]", i + 1);
      if (closeBracket !== -1 && text[closeBracket + 1] === "(") {
        const closeParen = text.indexOf(")", closeBracket + 2);
        if (closeParen !== -1) {
          result += text.slice(i + 1, closeBracket);
          i = closeParen + 1;
          continue;
        }
      }
    }
    const ch = text[i];
    if (ch !== "`" && ch !== "*" && ch !== "~") {
      result += ch;
    }
    i += 1;
  }
  return result;
}

export function slugifyMarkdownHeading(heading: string): string {
  let trimmed = heading.trim();
  // Strip optional closing ATX hashes preceded by space/tab
  let end = trimmed.length;
  while (end > 0 && trimmed[end - 1] === "#") {
    end -= 1;
  }
  if (end < trimmed.length && (end === 0 || trimmed[end - 1] === " " || trimmed[end - 1] === "\t")) {
    trimmed = trimmed.slice(0, end).trim();
  }

  const plain = unwrapInlineLinksForSlug(trimmed).toLowerCase();
  let filtered = "";
  for (let i = 0; i < plain.length; i += 1) {
    const ch = plain[i];
    const code = plain.charCodeAt(i);
    if (isAsciiLower(code) || isAsciiDigit(code) || ch === "-" || ch === "_") {
      filtered += ch;
    } else if (ch === " " || ch === "\t") {
      filtered += " ";
    }
  }

  const clean = filtered.trim();
  let slug = "";
  let inSpace = false;
  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (ch === " ") {
      if (!inSpace) {
        slug += "-";
        inSpace = true;
      }
    } else {
      slug += ch;
      inSpace = false;
    }
  }
  return slug;
}

function extractAtxHeadingText(line: string): string | null {
  let cursor = 0;
  while (cursor < line.length && cursor < 3 && line[cursor] === " ") {
    cursor += 1;
  }
  let hashes = 0;
  while (cursor + hashes < line.length && line[cursor + hashes] === "#") {
    hashes += 1;
  }
  if (hashes < 1 || hashes > 6) {
    return null;
  }
  const afterHashes = cursor + hashes;
  if (afterHashes < line.length && line[afterHashes] !== " " && line[afterHashes] !== "\t") {
    return null;
  }
  return line.slice(afterHashes).trim();
}

export function extractMarkdownHeadings(markdown: string): Set<string> {
  const lines = splitLines(markdown);
  const slugs = new Set<string>();
  const counts = new Map<string, number>();
  let openFence: FenceMarker | null = null;

  for (const line of lines) {
    if (openFence !== null) {
      if (isFenceClose(line, openFence)) {
        openFence = null;
      }
      continue;
    }

    const fence = parseFenceOpen(line);
    if (fence !== null) {
      openFence = fence;
      continue;
    }

    const headingText = extractAtxHeadingText(line);
    if (headingText === null) {
      continue;
    }

    const baseSlug = slugifyMarkdownHeading(headingText);
    if (baseSlug.length === 0) {
      continue;
    }

    const seen = counts.get(baseSlug) ?? 0;
    const uniqueSlug = seen === 0 ? baseSlug : `${baseSlug}-${seen}`;
    counts.set(baseSlug, seen + 1);
    slugs.add(uniqueSlug);
  }

  return slugs;
}

function isFlagBoundaryBefore(ch: string | undefined): boolean {
  if (ch === undefined) {
    return true;
  }
  return (
    isWhitespaceChar(ch) ||
    ch === "," ||
    ch === "(" ||
    ch === "[" ||
    ch === "|" ||
    ch === "/" ||
    ch === "`" ||
    ch === "'" ||
    ch === '"'
  );
}

export function extractFlagsFromHelpOutput(helpOutput: string): Set<string> {
  const flags = new Set<string>();
  const len = helpOutput.length;

  let i = 0;
  while (i < len - 2) {
    if (helpOutput[i] === "-" && helpOutput[i + 1] === "-" && isFlagBoundaryBefore(helpOutput[i - 1])) {
      const start = i + 2;
      const firstCode = helpOutput.toLowerCase().charCodeAt(start);
      if (isAsciiLower(firstCode) || isAsciiDigit(firstCode)) {
        let cursor = start + 1;
        while (cursor < len && isFlagBodyChar(helpOutput.toLowerCase().charCodeAt(cursor))) {
          cursor += 1;
        }
        let end = cursor;
        while (end > start && helpOutput[end - 1] === "-") {
          end -= 1;
        }
        if (end > start) {
          flags.add(`--${helpOutput.slice(start, end).toLowerCase()}`);
        }
        i = cursor;
        continue;
      }
    }
    i += 1;
  }

  return flags;
}

interface ParsedInlineLine {
  links: string[];
  codeSpans: string[];
}

function scanLinkDestination(line: string, openParenIdx: number): { target: string; nextIndex: number } | null {
  let cursor = openParenIdx + 1;
  while (cursor < line.length && (line[cursor] === " " || line[cursor] === "\t")) {
    cursor += 1;
  }
  if (cursor >= line.length) {
    return null;
  }

  if (line[cursor] === "<") {
    const closeAngle = line.indexOf(">", cursor + 1);
    if (closeAngle === -1) {
      return null;
    }
    const closeParen = line.indexOf(")", closeAngle + 1);
    if (closeParen === -1) {
      return null;
    }
    return { target: line.slice(cursor + 1, closeAngle).trim(), nextIndex: closeParen + 1 };
  }

  let depth = 1;
  let inQuote: string | null = null;
  const start = cursor;
  while (cursor < line.length && depth > 0) {
    const ch = line[cursor];
    if (ch === "\\" && cursor + 1 < line.length) {
      cursor += 2;
      continue;
    }
    if (inQuote !== null) {
      if (ch === inQuote) {
        inQuote = null;
      }
      cursor += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
    } else if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        break;
      }
    }
    cursor += 1;
  }

  if (depth !== 0) {
    return null;
  }

  const rawInside = line.slice(start, cursor).trim();
  const target = extractLinkUrlFromDestination(rawInside);
  return { target, nextIndex: cursor + 1 };
}

function extractLinkUrlFromDestination(rawInside: string): string {
  // Strip optional trailing "title" or 'title' after whitespace
  let i = 0;
  while (i < rawInside.length && !isWhitespaceChar(rawInside[i])) {
    i += 1;
  }
  return rawInside.slice(0, i).trim();
}

function parseProseLine(line: string): ParsedInlineLine {
  const links: string[] = [];
  const codeSpans: string[] = [];
  const len = line.length;
  let i = 0;

  while (i < len) {
    const ch = line[i];
    if (ch === "\\" && i + 1 < len) {
      i += 2;
      continue;
    }

    if (ch === "`") {
      let tickCount = 0;
      while (i + tickCount < len && line[i + tickCount] === "`") {
        tickCount += 1;
      }
      const closer = "`".repeat(tickCount);
      const closeIdx = line.indexOf(closer, i + tickCount);
      if (closeIdx === -1) {
        i += tickCount;
        continue;
      }
      codeSpans.push(line.slice(i + tickCount, closeIdx));
      i = closeIdx + tickCount;
      continue;
    }

    if (ch === "[") {
      // Find matching unescaped closing bracket (linear bounded scan)
      let bracketDepth = 1;
      let j = i + 1;
      while (j < len && bracketDepth > 0) {
        if (line[j] === "\\" && j + 1 < len) {
          j += 2;
          continue;
        }
        if (line[j] === "`") {
          const endTick = line.indexOf("`", j + 1);
          j = endTick === -1 ? j + 1 : endTick + 1;
          continue;
        }
        if (line[j] === "[") {
          bracketDepth += 1;
        } else if (line[j] === "]") {
          bracketDepth -= 1;
        }
        j += 1;
      }

      if (bracketDepth === 0 && j < len && line[j] === "(") {
        const dest = scanLinkDestination(line, j);
        if (dest !== null) {
          links.push(dest.target);
          i = dest.nextIndex;
          continue;
        }
      }
    }

    i += 1;
  }

  return { links, codeSpans };
}

function isExternalScheme(target: string): boolean {
  const lower = target.toLowerCase();
  return (
    lower.startsWith("http://") ||
    lower.startsWith("https://") ||
    lower.startsWith("mailto:") ||
    lower.startsWith("tel:") ||
    lower.startsWith("data:") ||
    lower.startsWith("javascript:")
  );
}

function safeDecodeUriComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function validateLinkTarget(
  rawTarget: string,
  lineNumber: number,
  ctx: DocsDriftScanContext,
): DocsDriftFinding | null {
  const trimmed = rawTarget.trim();
  if (trimmed.length === 0 || isExternalScheme(trimmed)) {
    return null;
  }

  const hashIdx = trimmed.indexOf("#");
  const beforeHash = hashIdx === -1 ? trimmed : trimmed.slice(0, hashIdx);
  const rawFragment = hashIdx === -1 ? "" : trimmed.slice(hashIdx + 1);
  const queryIdx = beforeHash.indexOf("?");
  const rawPathPart = (queryIdx === -1 ? beforeHash : beforeHash.slice(0, queryIdx)).trim();
  const normalizedCurrent = toPosixRelative(ctx.filePath);

  if (rawPathPart.length === 0) {
    if (rawFragment.length === 0) {
      return null;
    }
    const anchor = safeDecodeUriComponent(rawFragment).toLowerCase();
    const headings = ctx.headingsByFile.get(normalizedCurrent);
    if (headings !== undefined && !headings.has(anchor)) {
      return {
        filePath: normalizedCurrent,
        line: lineNumber,
        ruleId: DOCS_DRIFT_RULES.brokenAnchor,
        severity: WORK_ITEM_SEVERITIES.medium,
        message: `Broken same-file heading anchor "#${rawFragment}" in ${normalizedCurrent}.`,
        target: `#${rawFragment}`,
      };
    }
    return null;
  }

  const decodedPath = safeDecodeUriComponent(rawPathPart);
  const resolvedRepo = path.resolve(ctx.repoPath);
  const currentDir = path.dirname(path.resolve(resolvedRepo, normalizedCurrent));
  const candidateAbs = decodedPath.startsWith("/")
    ? path.resolve(resolvedRepo, decodedPath.slice(1))
    : path.resolve(currentDir, decodedPath);

  const relFromRepo = path.relative(resolvedRepo, candidateAbs);
  if (relFromRepo.startsWith("..") || path.isAbsolute(relFromRepo)) {
    return {
      filePath: normalizedCurrent,
      line: lineNumber,
      ruleId: DOCS_DRIFT_RULES.brokenLink,
      severity: WORK_ITEM_SEVERITIES.high,
      message: `Relative link "${trimmed}" escapes outside repository root.`,
      target: trimmed,
    };
  }

  const relPosix = toPosixRelative(relFromRepo);
  if (relPosix.length > 0 && !ctx.existingFiles.has(relPosix)) {
    return {
      filePath: normalizedCurrent,
      line: lineNumber,
      ruleId: DOCS_DRIFT_RULES.brokenLink,
      severity: WORK_ITEM_SEVERITIES.high,
      message: `Broken relative link target "${trimmed}" (resolved "${relPosix}" does not exist).`,
      target: trimmed,
    };
  }

  if (rawFragment.length > 0 && relPosix.toLowerCase().endsWith(".md")) {
    const targetHeadings = ctx.headingsByFile.get(relPosix);
    const anchor = safeDecodeUriComponent(rawFragment).toLowerCase();
    if (targetHeadings !== undefined && !targetHeadings.has(anchor)) {
      return {
        filePath: normalizedCurrent,
        line: lineNumber,
        ruleId: DOCS_DRIFT_RULES.brokenAnchor,
        severity: WORK_ITEM_SEVERITIES.medium,
        message: `Broken heading anchor "#${rawFragment}" in target document "${relPosix}".`,
        target: `${rawPathPart}#${rawFragment}`,
      };
    }
  }

  return null;
}

function isPlaceholderToken(token: string): boolean {
  if (token.length === 0) {
    return true;
  }
  const first = token[0];
  if (first === "<" || first === "$" || first === "{" || first === "[" || first === "-") {
    return true;
  }
  return (
    token.includes("<") ||
    token.includes(">") ||
    token.includes("$") ||
    token.includes("{") ||
    token.includes("}") ||
    token.includes("*") ||
    token.includes("...")
  );
}

function isNpmScriptDelimiter(ch: string): boolean {
  return (
    isWhitespaceChar(ch) ||
    ch === ";" ||
    ch === "&" ||
    ch === "|" ||
    ch === ")" ||
    ch === "`" ||
    ch === "'" ||
    ch === '"' ||
    ch === "," ||
    ch === "\\"
  );
}

function scanNpmRunReferences(
  text: string,
  lineNumber: number,
  filePath: string,
  npmScripts: Set<string>,
  out: DocsDriftFinding[],
): void {
  const needle = "npm run ";
  let searchFrom = 0;

  while (searchFrom < text.length) {
    const idx = text.indexOf(needle, searchFrom);
    if (idx === -1) {
      break;
    }
    const prev = idx > 0 ? text[idx - 1] : undefined;
    if (prev !== undefined && !isNpmScriptDelimiter(prev) && prev !== "(") {
      searchFrom = idx + needle.length;
      continue;
    }

    let cursor = idx + needle.length;
    while (cursor < text.length && (text[cursor] === " " || text[cursor] === "\t")) {
      cursor += 1;
    }
    const tokenStart = cursor;
    while (cursor < text.length && !isNpmScriptDelimiter(text[cursor])) {
      cursor += 1;
    }

    const scriptName = text.slice(tokenStart, cursor).trim();
    if (scriptName.length > 0 && !isPlaceholderToken(scriptName) && !npmScripts.has(scriptName)) {
      out.push({
        filePath,
        line: lineNumber,
        ruleId: DOCS_DRIFT_RULES.staleNpmScript,
        severity: WORK_ITEM_SEVERITIES.high,
        message: `Documented script "npm run ${scriptName}" is not defined in package.json.`,
        target: scriptName,
      });
    }

    searchFrom = cursor;
  }
}

interface PositionedToken {
  value: string;
  line: number;
}

function tokenizeCommandLines(entries: readonly { text: string; line: number }[]): PositionedToken[][] {
  const segments: PositionedToken[][] = [];
  let current: PositionedToken[] = [];

  for (const entry of entries) {
    const line = entry.text;
    let i = 0;
    let quote: string | null = null;
    let buf = "";

    const flushToken = () => {
      if (buf.length > 0) {
        current.push({ value: buf, line: entry.line });
        buf = "";
      }
    };

    const flushSegment = () => {
      flushToken();
      if (current.length > 0) {
        segments.push(current);
        current = [];
      }
    };

    while (i < line.length) {
      const ch = line[i];
      if (quote !== null) {
        if (ch === "\\" && quote === '"' && i + 1 < line.length) {
          buf += line[i + 1];
          i += 2;
          continue;
        }
        if (ch === quote) {
          quote = null;
        } else {
          buf += ch;
        }
        i += 1;
        continue;
      }

      if (ch === "'" || ch === '"') {
        quote = ch;
        i += 1;
        continue;
      }
      if (ch === "#") {
        break;
      }
      if (ch === ";" || ch === "|") {
        flushSegment();
        i += ch === "|" && line[i + 1] === "|" ? 2 : 1;
        continue;
      }
      if (ch === "&" && line[i + 1] === "&") {
        flushSegment();
        i += 2;
        continue;
      }
      if (isWhitespaceChar(ch)) {
        flushToken();
        i += 1;
        continue;
      }
      buf += ch;
      i += 1;
    }

    flushToken();
  }

  if (current.length > 0) {
    segments.push(current);
  }
  return segments;
}

function stripKnownExecutableExt(token: string): string {
  const base = path.posix.basename(token.replace(/\\/g, "/")).toLowerCase();
  for (const ext of [".js", ".mjs", ".cjs", ".ts", ".exe", ".cmd", ".ps1"]) {
    if (base.endsWith(ext)) {
      return base.slice(0, -ext.length);
    }
  }
  return base;
}

function findCliCommandArgStart(tokens: readonly PositionedToken[], cliNameLower: string): number {
  let start = 0;
  while (start < tokens.length) {
    const val = tokens[start].value;
    if (val === "$" || val === ">" || val === "sudo") {
      start += 1;
      continue;
    }
    const eqIdx = val.indexOf("=");
    if (eqIdx > 0 && !val.startsWith("-")) {
      start += 1;
      continue;
    }
    break;
  }

  if (start >= tokens.length) {
    return -1;
  }

  const head = stripKnownExecutableExt(tokens[start].value);
  if (head === cliNameLower) {
    return start + 1;
  }

  if (head === "npx" && start + 1 < tokens.length) {
    if (stripKnownExecutableExt(tokens[start + 1].value) === cliNameLower) {
      return start + 2;
    }
  }

  if (head === "node") {
    for (let i = start + 1; i < Math.min(tokens.length, start + 5); i += 1) {
      const tok = tokens[i].value;
      if (tok.startsWith("-")) {
        continue;
      }
      if (stripKnownExecutableExt(tok) === cliNameLower) {
        return i + 1;
      }
      break;
    }
  }

  return -1;
}

function parseStrictCliFlagName(rawToken: string): string | null {
  if (!rawToken.startsWith("--") || rawToken.length <= 2) {
    return null;
  }
  const eqIdx = rawToken.indexOf("=");
  const flagPart = eqIdx === -1 ? rawToken : rawToken.slice(0, eqIdx);
  if (flagPart.length <= 2) {
    return null;
  }

  const lower = flagPart.toLowerCase();
  if (
    lower.includes("<") ||
    lower.includes(">") ||
    lower.includes("$") ||
    lower.includes("{") ||
    lower.includes("}") ||
    lower.includes("*") ||
    lower.includes("...")
  ) {
    return null;
  }

  const firstCode = lower.charCodeAt(2);
  if (!isAsciiLower(firstCode) && !isAsciiDigit(firstCode)) {
    return null;
  }
  for (let i = 3; i < lower.length; i += 1) {
    if (!isFlagBodyChar(lower.charCodeAt(i))) {
      return null;
    }
  }
  if (lower.endsWith("-")) {
    return null;
  }
  return lower;
}

function scanCliFlagsInCommandLines(
  entries: readonly { text: string; line: number }[],
  filePath: string,
  cliBinaryName: string,
  validCliFlags: Set<string>,
  out: DocsDriftFinding[],
): void {
  const cliNameLower = cliBinaryName.trim().toLowerCase();
  if (cliNameLower.length === 0) {
    return;
  }

  const segments = tokenizeCommandLines(entries);
  for (const segment of segments) {
    const argStart = findCliCommandArgStart(segment, cliNameLower);
    if (argStart === -1) {
      continue;
    }

    for (let i = argStart; i < segment.length; i += 1) {
      const token = segment[i];
      if (token.value === "--") {
        break;
      }
      const flagName = parseStrictCliFlagName(token.value);
      if (flagName !== null && !validCliFlags.has(flagName)) {
        out.push({
          filePath,
          line: token.line,
          ruleId: DOCS_DRIFT_RULES.staleCliFlag,
          severity: WORK_ITEM_SEVERITIES.high,
          message: `Documented CLI flag "${flagName}" for "${cliBinaryName}" was not found in --help output.`,
          target: flagName,
        });
      }
    }
  }
}

function validateJsonBlock(
  lines: readonly string[],
  startLine: number,
  filePath: string,
): DocsDriftFinding | null {
  const raw = lines.join("\n").trim();
  if (raw.length === 0 || raw.includes("...")) {
    return null;
  }

  try {
    JSON.parse(raw);
    return null;
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      filePath,
      line: startLine,
      ruleId: DOCS_DRIFT_RULES.invalidJsonBlock,
      severity: WORK_ITEM_SEVERITIES.medium,
      message: `Invalid JSON fenced code block at line ${startLine}: ${detail}`,
      target: `json-block:${startLine}`,
    };
  }
}

function flushShellCommandGroup(
  group: Array<{ text: string; line: number }>,
  filePath: string,
  ctx: DocsDriftScanContext,
  findings: DocsDriftFinding[],
): void {
  if (group.length === 0) {
    return;
  }
  if (ctx.validCliFlags !== undefined && ctx.cliBinaryName !== undefined) {
    scanCliFlagsInCommandLines(group, filePath, ctx.cliBinaryName, ctx.validCliFlags, findings);
  }
  group.length = 0;
}

export function scanMarkdownDocument(markdown: string, ctx: DocsDriftScanContext): DocsDriftFinding[] {
  const lines = splitLines(markdown);
  const findings: DocsDriftFinding[] = [];
  const filePath = toPosixRelative(ctx.filePath);

  let openFence: FenceMarker | null = null;
  let fenceStartLine = 0;
  let jsonBlockLines: string[] = [];
  const shellCommandGroup: Array<{ text: string; line: number }> = [];

  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineNumber = idx + 1;
    const line = lines[idx];

    if (openFence !== null) {
      if (isFenceClose(line, openFence)) {
        if (openFence.language === "json") {
          const jsonFinding = validateJsonBlock(jsonBlockLines, fenceStartLine, filePath);
          if (jsonFinding !== null) {
            findings.push(jsonFinding);
          }
          jsonBlockLines = [];
        }
        flushShellCommandGroup(shellCommandGroup, filePath, ctx, findings);
        openFence = null;
        continue;
      }

      if (openFence.language === "json") {
        jsonBlockLines.push(line);
        continue;
      }

      const trimmed = line.trim();
      if (ctx.npmScripts !== undefined && SHELL_FENCE_LANGS.has(openFence.language) && !trimmed.startsWith("#")) {
        scanNpmRunReferences(line, lineNumber, filePath, ctx.npmScripts, findings);
      }

      if (CLI_FENCE_LANGS.has(openFence.language)) {
        if (trimmed.length === 0 || trimmed.startsWith("#")) {
          flushShellCommandGroup(shellCommandGroup, filePath, ctx, findings);
          continue;
        }
        const continued = trimmed.endsWith("\\") || trimmed.endsWith("`");
        const cleanSegment = continued ? trimmed.slice(0, -1).trimEnd() : trimmed;
        shellCommandGroup.push({ text: cleanSegment, line: lineNumber });
        if (!continued) {
          flushShellCommandGroup(shellCommandGroup, filePath, ctx, findings);
        }
      }
      continue;
    }

    const fence = parseFenceOpen(line);
    if (fence !== null) {
      openFence = fence;
      fenceStartLine = lineNumber;
      jsonBlockLines = [];
      shellCommandGroup.length = 0;
      continue;
    }

    const parsed = parseProseLine(line);
    for (const rawTarget of parsed.links) {
      const linkFinding = validateLinkTarget(rawTarget, lineNumber, ctx);
      if (linkFinding !== null) {
        findings.push(linkFinding);
      }
    }

    for (const span of parsed.codeSpans) {
      if (ctx.npmScripts !== undefined) {
        scanNpmRunReferences(span, lineNumber, filePath, ctx.npmScripts, findings);
      }
      if (ctx.validCliFlags !== undefined && ctx.cliBinaryName !== undefined) {
        scanCliFlagsInCommandLines(
          [{ text: span, line: lineNumber }],
          filePath,
          ctx.cliBinaryName,
          ctx.validCliFlags,
          findings,
        );
      }
    }
  }

  if (openFence !== null) {
    if (openFence.language === "json") {
      const jsonFinding = validateJsonBlock(jsonBlockLines, fenceStartLine, filePath);
      if (jsonFinding !== null) {
        findings.push(jsonFinding);
      }
    }
    flushShellCommandGroup(shellCommandGroup, filePath, ctx, findings);
  }

  return findings;
}

export function buildDocsDriftFingerprint(finding: DocsDriftFinding): string {
  const cleanFile = toPosixRelative(finding.filePath);
  const cleanTarget = (finding.target ?? "").trim();
  return `docs:${finding.ruleId}:${cleanFile}:${finding.line}:${cleanTarget}`;
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function collectRepoPaths(
  repoPath: string,
): Promise<{ existingFiles: Set<string>; allMarkdownDocs: string[] }> {
  const existingFiles = new Set<string>();
  const allMarkdownDocs: string[] = [];

  async function walk(currentAbs: string, relPrefix: string, depth: number): Promise<void> {
    if (depth > MAX_WALK_DEPTH || existingFiles.size >= MAX_INDEXED_FILES) {
      return;
    }
    let entries;
    try {
      entries = await readdir(currentAbs, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (existingFiles.size >= MAX_INDEXED_FILES) {
        break;
      }
      const rel = relPrefix.length > 0 ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) {
          continue;
        }
        existingFiles.add(rel);
        await walk(path.join(currentAbs, entry.name), rel, depth + 1);
      } else {
        existingFiles.add(rel);
        if (entry.name.toLowerCase().endsWith(".md")) {
          allMarkdownDocs.push(rel);
        }
      }
    }
  }

  await walk(repoPath, "", 0);
  allMarkdownDocs.sort((a, b) => a.localeCompare(b));
  return { existingFiles, allMarkdownDocs };
}

async function safeStat(targetPath: string): Promise<{ isDirectory: boolean; isFile: boolean } | null> {
  try {
    const info = await stat(targetPath);
    return { isDirectory: info.isDirectory(), isFile: info.isFile() };
  } catch {
    return null;
  }
}

async function safeReadUtf8(targetPath: string): Promise<string | null> {
  try {
    return await readFile(targetPath, "utf8");
  } catch {
    return null;
  }
}

async function resolveTargetDocFiles(
  repoPath: string,
  explicitPaths: readonly string[] | undefined,
  allMarkdownDocs: readonly string[],
): Promise<string[]> {
  if (explicitPaths === undefined || explicitPaths.length === 0) {
    const selected: string[] = [];
    for (const rootDoc of DEFAULT_ROOT_DOCS) {
      if (await pathExists(path.join(repoPath, rootDoc))) {
        selected.push(rootDoc);
      }
    }
    for (const mdPath of allMarkdownDocs) {
      if (mdPath.startsWith("docs/")) {
        selected.push(mdPath);
      }
    }
    return [...new Set(selected)].sort((a, b) => a.localeCompare(b));
  }

  const resolvedRepo = path.resolve(repoPath);
  const selected = new Set<string>();
  for (const rawEntry of explicitPaths) {
    const absEntry = path.resolve(resolvedRepo, rawEntry);
    const relFromRepo = path.relative(resolvedRepo, absEntry);
    if (relFromRepo.startsWith("..") || path.isAbsolute(relFromRepo)) {
      continue;
    }
    const relPosix = toPosixRelative(relFromRepo);
    const info = await safeStat(absEntry);
    if (info === null) {
      continue;
    }
    if (info.isDirectory) {
      const prefix = relPosix.length === 0 || relPosix === "." ? "" : `${relPosix}/`;
      for (const mdPath of allMarkdownDocs) {
        if (prefix.length === 0 || mdPath.startsWith(prefix)) {
          selected.add(mdPath);
        }
      }
    } else if (info.isFile) {
      selected.add(relPosix);
    }
  }

  return [...selected].sort((a, b) => a.localeCompare(b));
}

async function loadPackageNpmScripts(repoPath: string): Promise<Set<string> | undefined> {
  const pkgPath = path.join(repoPath, "package.json");
  if (!(await pathExists(pkgPath))) {
    return undefined;
  }
  try {
    const raw = await readFile(pkgPath, "utf8");
    const parsed = JSON.parse(raw) as { scripts?: unknown };
    if (typeof parsed.scripts === "object" && parsed.scripts !== null && !Array.isArray(parsed.scripts)) {
      return new Set<string>(Object.keys(parsed.scripts as Record<string, unknown>));
    }
  } catch {
    return undefined;
  }
  return undefined;
}

class BoundedOutput {
  private readonly maxBytes: number;
  private chunks: Buffer[] = [];
  private byteLength = 0;

  constructor(maxBytes: number) {
    this.maxBytes = Math.max(128, maxBytes);
  }

  append(chunk: Buffer): void {
    const remaining = this.maxBytes - this.byteLength;
    if (remaining <= 0) {
      return;
    }
    if (chunk.byteLength <= remaining) {
      this.chunks.push(chunk);
      this.byteLength += chunk.byteLength;
      return;
    }
    this.chunks.push(chunk.subarray(0, remaining));
    this.byteLength += remaining;
  }

  toString(): string {
    return Buffer.concat(this.chunks).toString("utf8");
  }
}

function getErrorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

export class DocsDriftScout implements Scout {
  readonly name = "docs";
  readonly source = WORK_ITEM_SOURCES.docs;
  private readonly options: DocsDriftScoutOptions;

  constructor(options: DocsDriftScoutOptions = {}) {
    this.options = options;
  }

  private async captureHelpFlags(
    repoPath: string,
    rawBaseEnv: NodeJS.ProcessEnv,
    signal?: AbortSignal,
  ): Promise<Set<string> | undefined> {
    const command = this.options.helpCommand?.trim();
    if (command === undefined || command.length === 0) {
      return undefined;
    }

    const args = [...(this.options.helpArgs ?? [])];
    const timeoutMs = this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxOutputBytes = this.options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    const spawnFn = this.options.spawnImpl ?? spawn;
    const strippedEnv = buildWorkerEnv(rawBaseEnv);
    delete strippedEnv.NODE_TEST_CONTEXT;

    if (signal?.aborted) {
      throw new Error("Docs drift CLI help capture was aborted before launch.");
    }

    const stdoutBuf = new BoundedOutput(maxOutputBytes);
    const stderrBuf = new BoundedOutput(maxOutputBytes);
    let timedOut = false;
    let aborted = false;

    const exitCode = await new Promise<number | null>((resolve, reject) => {
      const child = spawnFn(command, args, {
        cwd: repoPath,
        env: strippedEnv,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });

      const timer = setTimeout(() => {
        timedOut = true;
        terminateChildProcessTree(child);
      }, timeoutMs);

      const onAbort = () => {
        aborted = true;
        terminateChildProcessTree(child);
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };

      child.stdout?.on("data", (chunk: Buffer) => {
        stdoutBuf.append(chunk);
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderrBuf.append(chunk);
      });

      child.once("error", (error: Error) => {
        cleanup();
        if (getErrorCode(error) === "ENOENT") {
          reject(
            new Error(`Docs help command "${command}" was not found in PATH.`, { cause: error }),
          );
          return;
        }
        const safeMsg = redactSensitiveText(error.message, [], rawBaseEnv);
        reject(new Error(`Failed to execute docs help command "${command}": ${safeMsg}`, { cause: error }));
      });

      child.once("close", (code: number | null) => {
        cleanup();
        resolve(code);
      });
    });

    if (aborted) {
      throw new Error(`Docs help command "${command}" was cancelled by caller signal.`);
    }
    if (timedOut) {
      throw new Error(`Docs help command "${command}" timed out after ${timeoutMs}ms.`);
    }

    const combined = `${stdoutBuf.toString()}\n${stderrBuf.toString()}`;
    const safeCombined = redactSensitiveText(combined, [], rawBaseEnv);
    if (exitCode !== 0 && safeCombined.trim().length === 0) {
      throw new Error(`Docs help command "${command}" exited with code ${String(exitCode)}.`);
    }

    return extractFlagsFromHelpOutput(safeCombined);
  }

  async discover(ctx: ScoutContext): Promise<NewWorkItemInput[]> {
    const repoPath = path.resolve(ctx.repoPath);
    const rawBaseEnv = this.options.env ?? process.env;
    const maxFindings = this.options.maxFindings ?? DEFAULT_MAX_FINDINGS;

    const [{ existingFiles, allMarkdownDocs }, npmScripts, validCliFlags] = await Promise.all([
      collectRepoPaths(repoPath),
      loadPackageNpmScripts(repoPath),
      this.captureHelpFlags(repoPath, rawBaseEnv, ctx.signal),
    ]);

    const targetDocs = await resolveTargetDocFiles(repoPath, this.options.paths, allMarkdownDocs);
    const markdownContents = new Map<string, string>();
    const headingsByFile = new Map<string, Set<string>>();

    // Index headings across all repo Markdown files so cross-file #anchor validation works
    const targetDocSet = new Set<string>(targetDocs);
    const filesToIndex = new Set<string>([...allMarkdownDocs, ...targetDocs]);
    for (const relPath of filesToIndex) {
      const content = await safeReadUtf8(path.join(repoPath, relPath));
      if (content === null) {
        continue;
      }
      headingsByFile.set(relPath, extractMarkdownHeadings(content));
      if (targetDocSet.has(relPath)) {
        markdownContents.set(relPath, content);
      }
    }

    const findings: DocsDriftFinding[] = [];
    for (const docPath of targetDocs) {
      const content = markdownContents.get(docPath);
      if (content === undefined) {
        continue;
      }
      const docFindings = scanMarkdownDocument(content, {
        filePath: docPath,
        repoPath,
        existingFiles,
        headingsByFile,
        npmScripts,
        validCliFlags,
        cliBinaryName: this.options.cliName,
      });
      for (const finding of docFindings) {
        findings.push(finding);
        if (findings.length >= maxFindings) {
          break;
        }
      }
      if (findings.length >= maxFindings) {
        break;
      }
    }

    return findings.map((finding) => {
      const safeMessage = redactSensitiveText(finding.message, [], rawBaseEnv);
      const metadata: Record<string, unknown> = {
        checkType: "docs",
      };
      if (finding.target !== undefined) {
        metadata.target = redactSensitiveText(finding.target, [], rawBaseEnv);
      }
      if (this.options.cliName !== undefined) {
        metadata.cliName = this.options.cliName;
      }
      if (this.options.helpCommand !== undefined) {
        metadata.helpCommand = this.options.helpCommand;
      }
      if (this.options.helpArgs !== undefined) {
        metadata.helpArgs = [...this.options.helpArgs];
      }

      const cleanTitleMsg = safeMessage.length > 100 ? `${safeMessage.slice(0, 97)}...` : safeMessage;

      return {
        fingerprint: buildDocsDriftFingerprint(finding),
        source: WORK_ITEM_SOURCES.docs,
        type: WORK_ITEM_TYPES.maintainability,
        severity: finding.severity,
        title: `[${finding.ruleId}] ${cleanTitleMsg}`,
        description: safeMessage,
        filePath: finding.filePath,
        line: finding.line,
        ruleId: finding.ruleId,
        metadata,
      };
    });
  }
}
