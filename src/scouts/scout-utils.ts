import { createHash } from "node:crypto";
import { access, stat } from "node:fs/promises";
import path from "node:path";

export function isAsciiDigit(charCode: number): boolean {
  return charCode >= 48 && charCode <= 57;
}

export function isAsciiLower(charCode: number): boolean {
  return charCode >= 97 && charCode <= 122;
}

export function isAsciiLetter(charCode: number): boolean {
  return (charCode >= 65 && charCode <= 90) || (charCode >= 97 && charCode <= 122);
}

export function stripSurroundingQuotes(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === "'" && last === "'") || (first === '"' && last === '"')) {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

export function toPosixRelative(filePath: string): string {
  let normalized = filePath.replace(/\\/g, "/");
  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  while (normalized.endsWith("/") && normalized.length > 1) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

export function normalizeRelativeFilePath(rawFilePath: string, repoPath: string): string {
  const cleaned = stripSurroundingQuotes(rawFilePath).replace(/\\\\/g, "\\");
  const resolvedRepo = path.resolve(repoPath);

  let normalized = cleaned;
  const hasWindowsDrive =
    cleaned.length >= 3 &&
    isAsciiLetter(cleaned.charCodeAt(0)) &&
    cleaned[1] === ":" &&
    (cleaned[2] === "\\" || cleaned[2] === "/");

  if (path.isAbsolute(cleaned) || hasWindowsDrive) {
    const rel = path.relative(resolvedRepo, path.resolve(cleaned));
    if (rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      normalized = rel;
    }
  } else {
    let repoPosix = resolvedRepo.replace(/\\/g, "/");
    while (repoPosix.endsWith("/")) {
      repoPosix = repoPosix.slice(0, -1);
    }
    const cleanPosix = cleaned.replace(/\\/g, "/");
    if (cleanPosix.toLowerCase().startsWith(`${repoPosix.toLowerCase()}/`)) {
      normalized = cleanPosix.slice(repoPosix.length + 1);
    }
  }

  let posixPath = normalized.replace(/\\/g, "/");
  while (posixPath.startsWith("./")) {
    posixPath = posixPath.slice(2);
  }
  return posixPath;
}

export async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

export async function isDirectoryPath(targetPath: string): Promise<boolean> {
  try {
    return (await stat(targetPath)).isDirectory();
  } catch {
    return false;
  }
}

export function shortSha256(value: string, length = 12): string {
  return createHash("sha256").update(value, "utf8").digest("hex").slice(0, length);
}
