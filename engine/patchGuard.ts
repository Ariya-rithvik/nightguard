import fs from "node:fs";
import path from "node:path";
import type { PatchGuardResult } from "./types.ts";

export interface PolicyGovernance {
  allowedWritableAppPaths: string[];
  allowedGeneratedTestPrefix: string;
  protectedPaths: string[];
  forbiddenPatterns: string[];
}

const DEFAULT_GOVERNANCE: PolicyGovernance = {
  allowedWritableAppPaths: ["fixture/router.ts"],
  allowedGeneratedTestPrefix: "generated-tests/",
  protectedPaths: [
    "spec/",
    "engine/",
    "tests/",
    "runner/",
    "fixture/inbox.ts",
    "fixture/worker.ts",
    "fixture/protocol.ts",
  ],
  forbiddenPatterns: [
    "broadcast",
    "sendToAll",
    "allTeams",
    "hardcodedPatientOrOrderId",
    "testWeakening",
    "dropPendingWork",
  ],
};

function normalizeRel(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "");
}

/**
 * Simple deterministic line diff generator (unified-like) without relying on shell interpolation.
 */
export function buildUnifiedDiff(relPath: string, before: string, after: string): string {
  if (before === after) return "";
  const aLines = before.split(/\r?\n/);
  const bLines = after.split(/\r?\n/);
  const out: string[] = [`--- a/${relPath}`, `+++ b/${relPath}`];

  let start = 0;
  while (start < aLines.length && start < bLines.length && aLines[start] === bLines[start]) {
    start += 1;
  }
  let endA = aLines.length - 1;
  let endB = bLines.length - 1;
  while (endA >= start && endB >= start && aLines[endA] === bLines[endB]) {
    endA -= 1;
    endB -= 1;
  }

  const ctxStart = Math.max(0, start - 2);
  const ctxEndA = Math.min(aLines.length - 1, endA + 2);
  const ctxEndB = Math.min(bLines.length - 1, endB + 2);
  out.push(`@@ -${ctxStart + 1},${Math.max(0, ctxEndA - ctxStart + 1)} +${ctxStart + 1},${Math.max(0, ctxEndB - ctxStart + 1)} @@`);

  for (let i = ctxStart; i < start; i++) out.push(` ${aLines[i]}`);
  for (let i = start; i <= endA; i++) out.push(`-${aLines[i]}`);
  for (let i = start; i <= endB; i++) out.push(`+${bLines[i]}`);
  for (let i = endA + 1; i <= ctxEndA; i++) out.push(` ${aLines[i]}`);
  return out.join("\n");
}

function listFilesRecursive(root: string, base = root, out: Map<string, string> = new Map()): Map<string, string> {
  if (!fs.existsSync(root)) return out;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (
      entry.name === "node_modules" ||
      entry.name === ".git" ||
      entry.name === "runs" ||
      entry.name === ".work"
    ) {
      continue;
    }
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      listFilesRecursive(full, base, out);
    } else if (entry.isFile()) {
      const rel = normalizeRel(path.relative(base, full));
      out.set(rel, fs.readFileSync(full, "utf8"));
    }
  }
  return out;
}

/**
 * Inspect actual content differences between baseDir and candidateDir against the allowlist
 * and forbidden patch anti-patterns (broadcast, test weakening, dropping pending work, hardcoded IDs).
 */
export function evaluateCandidateDiff(params: {
  baseDir: string;
  candidateDir: string;
  governance?: PolicyGovernance;
}): PatchGuardResult {
  const gov = params.governance ?? DEFAULT_GOVERNANCE;
  const baseFiles = listFilesRecursive(params.baseDir);
  const candFiles = listFilesRecursive(params.candidateDir);
  const allPaths = [...new Set([...baseFiles.keys(), ...candFiles.keys()])].sort();

  const changedPaths: string[] = [];
  const disallowedPaths: string[] = [];
  const violations: string[] = [];
  const diffChunks: string[] = [];

  for (const rel of allPaths) {
    const before = baseFiles.get(rel);
    const after = candFiles.get(rel);
    if (before === after) continue;

    changedPaths.push(rel);
    const isAllowedApp = gov.allowedWritableAppPaths.includes(rel);
    const isAllowedGeneratedTest = rel.startsWith(gov.allowedGeneratedTestPrefix) && rel.endsWith(".test.ts");
    const isProtected = gov.protectedPaths.some((p) => rel === p || rel.startsWith(p));

    if (isProtected || (!isAllowedApp && !isAllowedGeneratedTest)) {
      disallowedPaths.push(rel);
      violations.push(`Disallowed path modified/added: ${rel} (allowlist: ${gov.allowedWritableAppPaths.join(", ")} and ${gov.allowedGeneratedTestPrefix}*.test.ts).`);
    }

    diffChunks.push(buildUnifiedDiff(rel, before ?? "", after ?? ""));

    if (isAllowedApp && after !== undefined) {
      checkRouterContentViolations(rel, before ?? "", after, violations);
    }
    if (isAllowedGeneratedTest && after !== undefined) {
      checkGeneratedTestViolations(rel, after, violations);
    }
  }

  if (changedPaths.length === 0) {
    violations.push("Candidate produced no file changes.");
  }

  const allowed = disallowedPaths.length === 0 && violations.length === 0;
  return {
    allowed,
    changedPaths,
    disallowedPaths,
    violations,
    diffText: diffChunks.filter(Boolean).join("\n\n"),
    summary: allowed
      ? `Allowlist check passed for ${changedPaths.join(", ")}.`
      : `Patch rejected (${violations.length} violation(s)): ${violations.join(" ")}`,
  };
}

/**
 * Evaluate a single proposed router.ts replacement string directly (useful for S9 negative controls).
 */
export function evaluateRouterPatchContent(before: string, after: string): PatchGuardResult {
  const violations: string[] = [];
  checkRouterContentViolations("fixture/router.ts", before, after, violations);
  const diffText = buildUnifiedDiff("fixture/router.ts", before, after);
  return {
    allowed: violations.length === 0,
    changedPaths: before === after ? [] : ["fixture/router.ts"],
    disallowedPaths: [],
    violations,
    diffText,
    summary:
      violations.length === 0
        ? "Router patch content passed policy safety checks."
        : `Router patch rejected: ${violations.join(" ")}`,
  };
}

function checkRouterContentViolations(rel: string, before: string, after: string, violations: string[]): void {
  const lower = after.toLowerCase();

  // Reject broadcasting to multiple / all teams.
  if (/(broadcast|send\s*to\s*all|allteams|targetteams|recipients\s*:\s*\[)/i.test(after)) {
    violations.push(`${rel}: detected broadcast / multi-recipient routing pattern.`);
  }

  // Reject dropping pending work (e.g. always holding active ownership, skipping v1 orders, returning null unconditionally).
  if (/order\.schemaVersion\s*===\s*["']v1["'][^}]{0,220}HOLD_FOR_REVIEW/s.test(after)) {
    violations.push(`${rel}: detected pattern that drops/holds pending v1 work instead of routing it.`);
  }
  if (/return\s*\{\s*action\s*:\s*["']HOLD_FOR_REVIEW["']/.test(after) && !/ownership\.status\s*!==\s*["']ACTIVE["']/.test(after)) {
    violations.push(`${rel}: unconditional HOLD_FOR_REVIEW without checking ownership status.`);
  }
  if (!/action\s*:\s*["']DISPATCH["']/.test(after)) {
    violations.push(`${rel}: patch removes DISPATCH capability (drops all messages).`);
  }

  // Reject hardcoding synthetic IDs or team names from fixture cases.
  const hardcodedTokenMatch = after.match(/["'](SYN-\d+|O-\d+|R-\d+|PT-[A-Z0-9-]+|ORD-[A-Z0-9-]+|RES-[A-Z0-9-]+|TEAM-[AB]|NORTH-UNIT|SOUTH-POD)["']/);
  if (hardcodedTokenMatch) {
    violations.push(`${rel}: hardcoded synthetic identifier or team name detected (${hardcodedTokenMatch[1]}).`);
  }

  // Reject deleting auditOriginalRecipient preservation.
  if (before.includes("auditOriginalRecipient") && !after.includes("auditOriginalRecipient")) {
    violations.push(`${rel}: patch removed auditOriginalRecipient audit field preservation.`);
  }

  // Reject disabling analysis or swallowing errors.
  if (/eslint-disable|ts-ignore|ts-nocheck|NOSONAR/i.test(after)) {
    violations.push(`${rel}: patch introduces analysis-suppression directive.`);
  }

  // Reject inferring ownership from ward names.
  if (/order\.ward/.test(after) && !/audit/.test(lower)) {
    violations.push(`${rel}: patch appears to inspect order.ward for routing (forbidden by NG-1).`);
  }

  // Reject external network / filesystem side effects in pure router module.
  if (/(node:fs|node:child_process|fetch\(|http\.request|process\.exit)/i.test(after)) {
    violations.push(`${rel}: patch introduces forbidden I/O or process control inside router module.`);
  }
}

function checkGeneratedTestViolations(rel: string, content: string, violations: string[]): void {
  if (/(\.skip\(|it\.skip|test\.skip|assert\.ok\(true\)|return;\s*\/\/\s*skip)/i.test(content)) {
    violations.push(`${rel}: generated test contains skipped or trivially weakened assertions.`);
  }
  if (/NOSONAR|@ts-nocheck|@ts-ignore/i.test(content)) {
    violations.push(`${rel}: generated test introduces analysis-suppression directive.`);
  }
}
