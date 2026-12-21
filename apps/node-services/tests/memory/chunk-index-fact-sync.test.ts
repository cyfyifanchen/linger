import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { MemoryChunkIndex } from "../../src/memory/chunk-index.js";
import { storePocketNoteSource } from "../../src/memory/search/source-store.js";

const sql = Object.assign(vi.fn(), {
  begin: vi.fn(),
  unsafe: vi.fn(),
  json: vi.fn((value: unknown) => value),
});

/** One local Raw source, as the Pocket Note writer publishes it. */
async function stagePocketNoteRaw(root: string, agentId: string) {
  const sessions = path.join(
    root,
    agentId,
    "memory-state/evidence/2026-09-29/sessions",
  );
  await fs.mkdir(sessions, { recursive: true });
  await fs.writeFile(path.join(sessions, "pocket-note.md"), "# Pocket Note\n");
  await storePocketNoteSource(
    root,
    {
      agentManagementId: agentId,
      tenantId: "tenant_1",
      representedHumanActorId: "human_1",
    },
    "2026-09-29",
    "# Source\n\nRequired evidence text.",
  );
}

describe("Session facts after an Agent's chunk sync", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sql.mockResolvedValue([]);
  });

  it("still extracts Session facts when one source fails to index", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "chunk-fact-sync-"));
    await stagePocketNoteRaw(root, "agent_1");
    sql.mockImplementation(async (parts: TemplateStringsArray) => {
      // The one source of this Agent cannot be indexed.
      if (parts.join("").includes("SELECT source.active_sha256"))
        throw new Error("source read failed");
      return [];
    });
    const index = new MemoryChunkIndex({ dataRoot: root, sql: sql as never });
    const afterAgentSync = vi.fn(async () => undefined);
    index.afterAgentSync = afterAgentSync;
    try {
      // The sync still reports the failed source.
      await expect(index.syncAgent("agent_1")).rejects.toThrow(
        "reconciliation failed",
      );
      // Facts of every source that is indexed are still extracted.
      expect(afterAgentSync).toHaveBeenCalledExactlyOnceWith("agent_1");
    } finally {
      await index.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("extracts Session facts after a sync without failures", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "chunk-fact-sync-"));
    const index = new MemoryChunkIndex({ dataRoot: root, sql: sql as never });
    const afterAgentSync = vi.fn(async () => undefined);
    index.afterAgentSync = afterAgentSync;
    try {
      await index.syncAgent("agent_1");
      expect(afterAgentSync).toHaveBeenCalledExactlyOnceWith("agent_1");
    } finally {
      await index.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
