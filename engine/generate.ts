import { computeScenarioDigest } from "./replay.ts";
import type { ScenarioCase, ScenarioEvent } from "./types.ts";

export type ReleasePath = "v1-only" | "fresh-v2" | "v1-to-v2";
export type ResponsibilityKind = "unchanged" | "move-only" | "accept-only" | "move-and-accept";
export type DeliveryKind = "normal" | "outage-retry" | "duplicate" | "crash-restart";
export type TimingKind = "ready-before-ownership" | "ready-after-ownership";

export const RELEASE_PATHS: readonly ReleasePath[] = ["v1-only", "fresh-v2", "v1-to-v2"];
export const RESPONSIBILITY_KINDS: readonly ResponsibilityKind[] = [
  "unchanged",
  "move-only",
  "accept-only",
  "move-and-accept",
];
export const DELIVERY_KINDS: readonly DeliveryKind[] = [
  "normal",
  "outage-retry",
  "duplicate",
  "crash-restart",
];
export const TIMING_KINDS: readonly TimingKind[] = [
  "ready-before-ownership",
  "ready-after-ownership",
];

function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function withDigest(scenario: ScenarioCase): ScenarioCase {
  const digest = computeScenarioDigest(scenario);
  return {
    ...scenario,
    metadata: {
      source: scenario.metadata?.source ?? "smoke",
      ...scenario.metadata,
      digest,
    },
  };
}

/**
 * The canonical cross-release failure input example from NightGuard-Handoff.md.
 */
export function buildCanonicalCrossReleaseCase(): ScenarioCase {
  return withDigest({
    policy: "NG-1",
    caseId: "cross-release-01",
    seed: 17,
    patientId: "SYN-101",
    orderId: "O-501",
    resultId: "R-501",
    owner: "TEAM-A",
    initialWard: "A",
    events: [
      { tick: 0, type: "ORDER", version: "v1" },
      { tick: 1, type: "MOVE", ward: "B" },
      { tick: 2, type: "ACCEPT", team: "TEAM-B" },
      { tick: 3, type: "UPGRADE", version: "v2" },
      { tick: 4, type: "RESULT_READY" },
      { tick: 5, type: "DISPATCH" },
      { tick: 6, type: "CHECK" },
    ],
    metadata: {
      source: "smoke",
      releasePath: "v1-to-v2",
      responsibility: "move-and-accept",
      delivery: "normal",
      timing: "ready-after-ownership",
      description: "S4: Pending v1 order upgraded to v2 after ward move and accepted handover.",
    },
  });
}

/**
 * Core smoke checks S1-S7 (S8 crash/resume, S9 negative patch control, S10 Sonar gate run separately).
 */
export function buildSmokeSuite(): Record<string, ScenarioCase> {
  const S1 = withDigest({
    policy: "NG-1",
    caseId: "S1-native-v2-normal",
    seed: 11,
    patientId: "SYN-201",
    orderId: "O-601",
    resultId: "R-601",
    owner: "TEAM-A",
    initialWard: "A",
    events: [
      { tick: 0, type: "ORDER", version: "v2" },
      { tick: 1, type: "RESULT_READY" },
      { tick: 2, type: "DISPATCH" },
      { tick: 3, type: "CHECK" },
    ],
    metadata: {
      source: "smoke",
      releasePath: "fresh-v2",
      responsibility: "unchanged",
      delivery: "normal",
      timing: "ready-after-ownership",
      description: "S1: Native v2, no transfer.",
    },
  });

  const S2 = withDigest({
    policy: "NG-1",
    caseId: "S2-move-only",
    seed: 12,
    patientId: "SYN-202",
    orderId: "O-602",
    resultId: "R-602",
    owner: "TEAM-A",
    initialWard: "A",
    events: [
      { tick: 0, type: "ORDER", version: "v1" },
      { tick: 1, type: "MOVE", ward: "B" },
      { tick: 2, type: "UPGRADE", version: "v2" },
      { tick: 3, type: "RESULT_READY" },
      { tick: 4, type: "DISPATCH" },
      { tick: 5, type: "CHECK" },
    ],
    metadata: {
      source: "smoke",
      releasePath: "v1-to-v2",
      responsibility: "move-only",
      delivery: "normal",
      timing: "ready-after-ownership",
      description: "S2: Ward move without accepted handover; original team remains responsible.",
    },
  });

  const S3 = withDigest({
    policy: "NG-1",
    caseId: "S3-fresh-v2-accepted",
    seed: 13,
    patientId: "SYN-203",
    orderId: "O-603",
    resultId: "R-603",
    owner: "TEAM-A",
    initialWard: "A",
    events: [
      { tick: 0, type: "ORDER", version: "v2" },
      { tick: 1, type: "MOVE", ward: "B" },
      { tick: 2, type: "ACCEPT", team: "TEAM-B" },
      { tick: 3, type: "RESULT_READY" },
      { tick: 4, type: "DISPATCH" },
      { tick: 5, type: "CHECK" },
    ],
    metadata: {
      source: "smoke",
      releasePath: "fresh-v2",
      responsibility: "move-and-accept",
      delivery: "normal",
      timing: "ready-after-ownership",
      description: "S3: Accepted handover on native v2; new owner receives the result.",
    },
  });

  const S4 = buildCanonicalCrossReleaseCase();

  const S5 = withDigest({
    policy: "NG-1",
    caseId: "S5-crash-restart-duplicate",
    seed: 15,
    patientId: "SYN-205",
    orderId: "O-605",
    resultId: "R-605",
    owner: "TEAM-A",
    initialWard: "A",
    events: [
      { tick: 0, type: "ORDER", version: "v2" },
      { tick: 1, type: "ACCEPT", team: "TEAM-B" },
      { tick: 2, type: "RESULT_READY" },
      { tick: 3, type: "CRASH_AFTER_INBOX_COMMIT" },
      { tick: 4, type: "RESTART" },
      { tick: 5, type: "DUPLICATE_DISPATCH" },
      { tick: 6, type: "CHECK" },
    ],
    metadata: {
      source: "smoke",
      releasePath: "fresh-v2",
      responsibility: "accept-only",
      delivery: "crash-restart",
      timing: "ready-after-ownership",
      description: "S5: Worker killed after durable inbox commit, restarted, redelivered twice; one durable inbox row, all attempts visible.",
    },
  });

  const S6 = withDigest({
    policy: "NG-1",
    caseId: "S6-unknown-owner",
    seed: 16,
    patientId: "SYN-206",
    orderId: "O-606",
    resultId: "R-606",
    owner: null,
    initialWard: "A",
    events: [
      { tick: 0, type: "ORDER", version: "v2" },
      { tick: 1, type: "RESULT_READY" },
      { tick: 2, type: "DISPATCH" },
      { tick: 3, type: "CHECK" },
    ],
    metadata: {
      source: "smoke",
      releasePath: "fresh-v2",
      responsibility: "unchanged",
      delivery: "normal",
      timing: "ready-after-ownership",
      description: "S6: Unknown owner held for review without unchecked dispatch.",
    },
  });

  const S7 = withDigest({
    policy: "NG-1",
    caseId: "S7-opaque-ids-two-orders",
    seed: 19,
    patientId: "PT-9Z4K",
    orderId: "ORD-77Q1",
    resultId: "RES-88M2",
    owner: "NORTH-UNIT",
    initialWard: "WEST-4",
    events: [
      { tick: 0, type: "ORDER", version: "v1" },
      { tick: 1, type: "MOVE", ward: "EAST-9" },
      { tick: 2, type: "ACCEPT", team: "SOUTH-POD" },
      { tick: 3, type: "UPGRADE", version: "v2" },
      { tick: 4, type: "RESULT_READY" },
      { tick: 5, type: "DISPATCH" },
      { tick: 6, type: "CHECK" },
    ],
    companionOrder: {
      orderId: "ORD-22C8",
      patientId: "PT-4H7N",
      resultId: "RES-31P5",
      initialOwner: "EAST-DESK",
      initialVersion: "v2",
      initialWard: "CENTRAL-2",
    },
    companionEvents: [
      { tick: 0, type: "ORDER", version: "v2" },
      { tick: 2, type: "RESULT_READY" },
      { tick: 4, type: "DISPATCH" },
      { tick: 5, type: "ACK", team: "EAST-DESK" },
    ],
    metadata: {
      source: "smoke",
      releasePath: "v1-to-v2",
      responsibility: "move-and-accept",
      delivery: "normal",
      timing: "ready-after-ownership",
      description: "S7: Non-A/B opaque IDs plus unrelated concurrent order ensuring zero cross-patient bleed.",
    },
  });

  return { S1, S2, S3, S4, S5, S6, S7 };
}

export interface MatrixGenerationResult {
  totalSlots: number;
  distinctEventLists: number;
  cases: ScenarioCase[];
  duplicateGroups: Array<{ digest: string; slotKeys: string[] }>;
}

/**
 * Exhaustive 3 x 4 x 4 x 2 = 96 scenario matrix across:
 *   Release path x Responsibility x Delivery x Timing
 * Generates actual event lists first and reports distinct digests honestly.
 */
export function generateMatrixScenarios(seed = 42): MatrixGenerationResult {
  const rng = createSeededRng(seed);
  const cases: ScenarioCase[] = [];
  const digestMap = new Map<string, string[]>();
  let idx = 0;

  for (const releasePath of RELEASE_PATHS) {
    for (const responsibility of RESPONSIBILITY_KINDS) {
      for (const delivery of DELIVERY_KINDS) {
        for (const timing of TIMING_KINDS) {
          idx += 1;
          const slotKey = `${releasePath}|${responsibility}|${delivery}|${timing}`;
          const caseId = `mtx-${String(idx).padStart(2, "0")}-${releasePath}-${responsibility}-${delivery}-${timing === "ready-before-ownership" ? "pre" : "post"}`;
          const orderNum = 1000 + idx;
          const patientId = `SYN-M${String(idx).padStart(3, "0")}`;
          const orderId = `O-${orderNum}`;
          const resultId = `R-${orderNum}`;

          const createVersion = releasePath === "fresh-v2" ? "v2" : "v1";
          const events: ScenarioEvent[] = [];
          let tick = 0;
          events.push({ tick: tick++, type: "ORDER", version: createVersion });

          const ownershipEvents: ScenarioEvent[] = [];
          if (responsibility === "move-only" || responsibility === "move-and-accept") {
            ownershipEvents.push({ tick: 0, type: "MOVE", ward: "B" });
          }
          if (responsibility === "accept-only" || responsibility === "move-and-accept") {
            ownershipEvents.push({ tick: 0, type: "ACCEPT", team: "TEAM-B" });
          }

          if (timing === "ready-before-ownership") {
            events.push({ tick: tick++, type: "RESULT_READY" });
            for (const oe of ownershipEvents) {
              events.push({ ...oe, tick: tick++ });
            }
            if (releasePath === "v1-to-v2") {
              events.push({ tick: tick++, type: "UPGRADE", version: "v2" });
            }
          } else {
            for (const oe of ownershipEvents) {
              events.push({ ...oe, tick: tick++ });
            }
            if (releasePath === "v1-to-v2") {
              events.push({ tick: tick++, type: "UPGRADE", version: "v2" });
            }
            events.push({ tick: tick++, type: "RESULT_READY" });
          }

          switch (delivery) {
            case "normal": {
              events.push({ tick: tick++, type: "DISPATCH" });
              break;
            }
            case "outage-retry": {
              events.push({ tick: tick++, type: "OUTAGE_BEGIN" });
              events.push({ tick: tick++, type: "DISPATCH" });
              events.push({ tick: tick++, type: "OUTAGE_END" });
              // Recovery retry occurs via bounded RECOVER_OUTBOX in replay engine.
              break;
            }
            case "duplicate": {
              events.push({ tick: tick++, type: "DISPATCH" });
              events.push({ tick: tick++, type: "DUPLICATE_DISPATCH" });
              break;
            }
            case "crash-restart": {
              events.push({ tick: tick++, type: "CRASH_AFTER_INBOX_COMMIT" });
              events.push({ tick: tick++, type: "RESTART" });
              break;
            }
          }
          events.push({ tick: tick++, type: "CHECK" });

          const scenario = withDigest({
            policy: "NG-1",
            caseId,
            seed: Math.floor(rng() * 100000) + seed,
            patientId,
            orderId,
            resultId,
            owner: "TEAM-A",
            initialWard: "A",
            events,
            metadata: {
              source: "matrix",
              releasePath,
              responsibility,
              delivery,
              timing,
              matrixSlotKey: slotKey,
              description: `Matrix slot: ${releasePath}, ${responsibility}, ${delivery}, ${timing}.`,
            },
          });

          const digest = scenario.metadata!.digest!;
          const group = digestMap.get(digest) ?? [];
          group.push(slotKey);
          digestMap.set(digest, group);
          cases.push(scenario);
        }
      }
    }
  }

  const duplicateGroups = [...digestMap.entries()]
    .filter(([, keys]) => keys.length > 1)
    .map(([digest, slotKeys]) => ({ digest, slotKeys }));

  return {
    totalSlots: cases.length,
    distinctEventLists: digestMap.size,
    cases,
    duplicateGroups,
  };
}

/**
 * Generates seeded valid variant schedules (opaque IDs, non-A/B team names, two-order isolation)
 * for extended/long-running real batch exploration without sleeping or padding.
 */
export function generateSeededVariantBatch(batchIndex: number, batchSize = 12, baseSeed = 1000): ScenarioCase[] {
  const rng = createSeededRng(baseSeed + batchIndex * 97);
  const teams = ["ALPHA-CORE", "BRAVO-WARD", "CEDAR-UNIT", "DELTA-HUB", "ECHO-DESK", "FERN-POD"];
  const wards = ["N1", "N2", "S3", "E4", "W5", "C6"];
  const out: ScenarioCase[] = [];

  for (let i = 0; i < batchSize; i++) {
    const tag = `${batchIndex}-${i}`;
    const initialTeam = teams[Math.floor(rng() * teams.length)]!;
    let nextTeam = teams[Math.floor(rng() * teams.length)]!;
    if (nextTeam === initialTeam) {
      nextTeam = teams[(teams.indexOf(initialTeam) + 1) % teams.length]!;
    }
    const w0 = wards[Math.floor(rng() * wards.length)]!;
    const w1 = wards[(wards.indexOf(w0) + 1) % wards.length]!;
    const release = RELEASE_PATHS[Math.floor(rng() * RELEASE_PATHS.length)]!;
    const resp = RESPONSIBILITY_KINDS[Math.floor(rng() * RESPONSIBILITY_KINDS.length)]!;
    const deliv = DELIVERY_KINDS[Math.floor(rng() * DELIVERY_KINDS.length)]!;
    const includeAck = rng() > 0.5;
    const includeConflict = rng() > 0.9;
    const includeCompanion = rng() > 0.4;

    const events: ScenarioEvent[] = [];
    let tick = 0;
    events.push({ tick: tick++, type: "ORDER", version: release === "fresh-v2" ? "v2" : "v1" });
    if (includeConflict) {
      events.push({ tick: tick++, type: "OWNERSHIP_CONFLICT", conflictTeams: [initialTeam, nextTeam] });
    } else {
      if (resp === "move-only" || resp === "move-and-accept") {
        events.push({ tick: tick++, type: "MOVE", ward: w1 });
      }
      if (resp === "accept-only" || resp === "move-and-accept") {
        events.push({ tick: tick++, type: "ACCEPT", team: nextTeam });
      }
    }
    if (release === "v1-to-v2") {
      events.push({ tick: tick++, type: "UPGRADE", version: "v2" });
    }
    events.push({ tick: tick++, type: "RESULT_READY" });
    if (deliv === "outage-retry") {
      events.push({ tick: tick++, type: "OUTAGE_BEGIN" });
      events.push({ tick: tick++, type: "DISPATCH" });
      events.push({ tick: tick++, type: "OUTAGE_END" });
    } else if (deliv === "crash-restart") {
      events.push({ tick: tick++, type: "CRASH_AFTER_INBOX_COMMIT" });
      events.push({ tick: tick++, type: "RESTART" });
    } else if (deliv === "duplicate") {
      events.push({ tick: tick++, type: "DISPATCH" });
      events.push({ tick: tick++, type: "DUPLICATE_DISPATCH" });
    } else {
      events.push({ tick: tick++, type: "DISPATCH" });
    }
    if (includeAck && !includeConflict) {
      events.push({
        tick: tick++,
        type: "ACK",
        team: resp === "accept-only" || resp === "move-and-accept" ? nextTeam : initialTeam,
      });
    }
    events.push({ tick: tick++, type: "CHECK" });

    const companionTeam = teams[(teams.indexOf(nextTeam) + 2) % teams.length]!;
    out.push(
      withDigest({
        policy: "NG-1",
        caseId: `var-b${tag}`,
        seed: baseSeed + batchIndex * 100 + i,
        patientId: `PT-${tag.toUpperCase()}`,
        orderId: `ORD-${tag}`,
        resultId: `RES-${tag}`,
        owner: initialTeam,
        initialWard: w0,
        events,
        ...(includeCompanion
          ? {
              companionOrder: {
                orderId: `ORD-CMP-${tag}`,
                patientId: `PT-CMP-${tag.toUpperCase()}`,
                resultId: `RES-CMP-${tag}`,
                initialOwner: companionTeam,
                initialVersion: "v2",
                initialWard: w0,
              },
              companionEvents: [
                { tick: 0, type: "ORDER", version: "v2" },
                { tick: 1, type: "RESULT_READY" },
                { tick: 2, type: "DISPATCH" },
              ],
            }
          : {}),
        metadata: {
          source: "variant",
          releasePath: release,
          responsibility: resp,
          delivery: deliv,
          description: `Seeded variant batch=${batchIndex} item=${i}${includeConflict ? " (conflict)" : ""}${includeCompanion ? " + companion order" : ""}.`,
        },
      })
    );
  }
  return out;
}
