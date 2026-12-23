import fs from "node:fs";
import path from "node:path";
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  SqliteMemoryStore,
  SqliteWorkflowRunStore,
  ToolRegistry,
  defineWorkflow,
  inputStep,
  outputStep,
  toolStep,
  workflowRunStoreToolJournal,
} from "@future-agi/omega-core";
import type { MemoryKind } from "@future-agi/omega-memory";

export interface OmegaSmokeResult {
  workflowRunId: string;
  status: string;
  checkpointsSaved: number;
  reloadedFromSqlite: boolean;
  memoryRecordId: string;
  memoryRecalledCount: number;
  omegaDbPath: string;
  memoryDbPath: string;
}

/**
 * Real persistence smoke test against installed @future-agi/omega-core and @future-agi/omega-memory.
 * Uses SqliteWorkflowRunStore + SqliteMemoryStore (cross-platform on Windows, no symlink locks).
 */
export async function runOmegaPersistenceSmoke(tempDir: string): Promise<OmegaSmokeResult> {
  fs.mkdirSync(tempDir, { recursive: true });
  const omegaDbPath = path.join(tempDir, "omega-smoke.sqlite");
  const memoryDbPath = path.join(tempDir, "omega-memory.sqlite");

  const tools = new ToolRegistry();
  tools.register({
    name: "nightguard_ping",
    description: "Deterministic verification ping tool for Omega checkpoint smoke test.",
    inputSchema: {
      type: "object",
      properties: { tag: { type: "string" } },
      required: ["tag"],
      additionalProperties: false,
    },
    execute: async (input) => ({
      output: { ok: true, tag: String((input as Record<string, unknown>).tag ?? "smoke") },
    }),
  });

  const wf = defineWorkflow({
    id: "nightguard-omega-smoke",
    name: "NightGuard Omega Persistence Smoke",
    version: "1.0.0",
    steps: [
      inputStep("start"),
      toolStep("ping", "nightguard_ping", { arguments: { tag: "ng-1-smoke" } }),
      outputStep("done"),
    ],
  });

  const runtime = new OmegaRuntime({ tools });
  const store = await SqliteWorkflowRunStore.open(omegaDbPath);
  try {
    const runner = new AgentWorkflowRunner({
      runtime,
      runStoreJournal: workflowRunStoreToolJournal(store, "nightguard-omega-smoke"),
    });
    const runOut = await runner.run(wf.workflow, {
      input: { policy: "NG-1", kind: "smoke" },
      sessionId: "smoke-session-1",
    });

    await store.save({
      workflow: wf.workflow,
      input: { input: { policy: "NG-1", kind: "smoke" }, sessionId: "smoke-session-1" },
      run: runOut,
      metadata: { purpose: "omega-persistence-smoke" },
    });

    const reloaded = await store.get(runOut.id);

    const memoryStore = await SqliteMemoryStore.open(memoryDbPath);
    try {
      const kind: MemoryKind = "semantic";
      const savedMem = await memoryStore.put({
        scope: "workspace",
        workspaceId: "nightguard",
        kind,
        content: "NightGuard Omega smoke checkpoint persisted cleanly under policy NG-1.",
        importance: 0.8,
        tags: ["nightguard", "smoke"],
      });
      const recalled = await memoryStore.search({
        scopes: ["workspace"],
        workspaceId: "nightguard",
        text: "NightGuard Omega smoke",
        limit: 5,
      });

      return {
        workflowRunId: runOut.id,
        status: runOut.status,
        checkpointsSaved: reloaded?.run.checkpoints.length ?? 0,
        reloadedFromSqlite: Boolean(reloaded && reloaded.id === runOut.id && reloaded.run.status === "succeeded"),
        memoryRecordId: savedMem.id,
        memoryRecalledCount: recalled.length,
        omegaDbPath,
        memoryDbPath,
      };
    } finally {
      memoryStore.close();
    }
  } finally {
    store.close();
  }
}
