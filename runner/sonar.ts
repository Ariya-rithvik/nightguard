import type { SonarGateResult } from "../engine/types.ts";

/**
 * Revision-aware SonarQube Cloud quality gate check.
 * Never claims a passing main branch as proof of a candidate revision.
 * Reports UNAVAILABLE / PENDING / FAILED / PASSED honestly.
 */
export async function checkSonarQualityGate(targetRevision: string | null): Promise<SonarGateResult> {
  const checkedAtUtc = new Date().toISOString();
  const hostUrl = (process.env.SONAR_HOST_URL || "https://sonarcloud.io").replace(/\/+$/, "");
  const org = process.env.SONAR_ORGANIZATION?.trim() || "";
  const projectKey = process.env.SONAR_PROJECT_KEY?.trim() || "";
  const token = process.env.SONAR_TOKEN?.trim() || "";

  if (!projectKey || !token) {
    return {
      status: "UNAVAILABLE",
      revision: targetRevision,
      analyzedRevision: null,
      revisionMatches: false,
      projectKey: projectKey || null,
      analysisUrl: null,
      gateStatus: null,
      issuesCount: null,
      blocker:
        "SonarQube Cloud credentials not configured (set SONAR_ORGANIZATION, SONAR_PROJECT_KEY, and SONAR_TOKEN). Local diff is exported awaiting cloud scan.",
      checkedAtUtc,
    };
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
  };

  try {
    // 1. Fetch latest analysis to verify exact revision SHA.
    const analysesUrl = `${hostUrl}/api/project_analyses/search?project=${encodeURIComponent(projectKey)}&ps=5`;
    const analysesRes = await fetch(analysesUrl, { headers });
    if (!analysesRes.ok) {
      return {
        status: "UNAVAILABLE",
        revision: targetRevision,
        analyzedRevision: null,
        revisionMatches: false,
        projectKey,
        analysisUrl: `${hostUrl}/dashboard?id=${encodeURIComponent(projectKey)}`,
        gateStatus: null,
        issuesCount: null,
        blocker: `SonarQube API project_analyses returned HTTP ${analysesRes.status}.`,
        checkedAtUtc,
      };
    }

    const analysesBody = (await analysesRes.json()) as {
      analyses?: Array<{ key?: string; date?: string; revision?: string }>;
    };
    const latest = analysesBody.analyses?.[0];
    const matchingAnalysis = targetRevision
      ? analysesBody.analyses?.find((a) => a.revision && a.revision.startsWith(targetRevision.slice(0, 7)))
      : latest;

    if (!latest) {
      return {
        status: "PENDING",
        revision: targetRevision,
        analyzedRevision: null,
        revisionMatches: false,
        projectKey,
        analysisUrl: `${hostUrl}/dashboard?id=${encodeURIComponent(projectKey)}`,
        gateStatus: null,
        issuesCount: null,
        blocker: "Project exists in SonarQube Cloud, but no analyses have completed yet.",
        checkedAtUtc,
      };
    }

    const analyzedRevision = matchingAnalysis?.revision ?? latest.revision ?? null;
    const revisionMatches = Boolean(
      targetRevision &&
        analyzedRevision &&
        (analyzedRevision === targetRevision ||
          analyzedRevision.startsWith(targetRevision) ||
          targetRevision.startsWith(analyzedRevision))
    );

    if (targetRevision && !revisionMatches) {
      return {
        status: "PENDING",
        revision: targetRevision,
        analyzedRevision,
        revisionMatches: false,
        projectKey,
        analysisUrl: `${hostUrl}/dashboard?id=${encodeURIComponent(projectKey)}`,
        gateStatus: "STALE_REVISION",
        issuesCount: null,
        blocker: `Latest SonarQube analysis (${String(analyzedRevision)}) does not match target revision (${targetRevision}). A green main branch is not proof of a candidate scan.`,
        checkedAtUtc,
      };
    }

    // 2. Fetch quality gate status and open issue count.
    const gateUrl = `${hostUrl}/api/qualitygates/project_status?projectKey=${encodeURIComponent(projectKey)}`;
    const gateRes = await fetch(gateUrl, { headers });
    const gateBody = gateRes.ok
      ? ((await gateRes.json()) as { projectStatus?: { status?: string } })
      : {};
    const gateStatus = gateBody.projectStatus?.status ?? "UNKNOWN";

    const issuesUrl = `${hostUrl}/api/issues/search?componentKeys=${encodeURIComponent(projectKey)}&resolved=false&ps=1`;
    const issuesRes = await fetch(issuesUrl, { headers });
    const issuesBody = issuesRes.ok ? ((await issuesRes.json()) as { total?: number }) : {};
    const issuesCount = typeof issuesBody.total === "number" ? issuesBody.total : null;

    const status: SonarGateResult["status"] =
      gateStatus === "OK" ? "PASSED" : gateStatus === "ERROR" ? "FAILED" : "PENDING";

    return {
      status,
      revision: targetRevision,
      analyzedRevision,
      revisionMatches,
      projectKey,
      analysisUrl: `${hostUrl}/dashboard?id=${encodeURIComponent(projectKey)}${org ? `&organization=${encodeURIComponent(org)}` : ""}`,
      gateStatus,
      issuesCount,
      blocker: status === "FAILED" ? `SonarQube quality gate returned ${gateStatus}.` : null,
      checkedAtUtc,
    };
  } catch (err) {
    return {
      status: "UNAVAILABLE",
      revision: targetRevision,
      analyzedRevision: null,
      revisionMatches: false,
      projectKey,
      analysisUrl: `${hostUrl}/dashboard?id=${encodeURIComponent(projectKey)}`,
      gateStatus: null,
      issuesCount: null,
      blocker: `Failed to query SonarQube Cloud: ${err instanceof Error ? err.message : String(err)}`,
      checkedAtUtc,
    };
  }
}
