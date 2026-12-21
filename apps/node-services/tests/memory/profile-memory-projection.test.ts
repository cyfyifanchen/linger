import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, expect, it, onTestFinished, vi } from "vitest";

import { createAgentContextHost } from "../../src/agent/executor/workspace.js";
import {
  createContextViewContent,
  type ContextViewManifest,
} from "../../src/agent/runner-gateway/context-view-content.js";
import { setMemoryModelCall } from "../../src/memory/llm.js";
import { MemoryScheduler } from "../../src/memory/scheduler.js";
import { startMemoryServer } from "../../src/memory/server.js";
import {
  projectUserMemory,
  renderUserMemoryFile,
  syncProfileMemory,
} from "../../src/memory/user-memory-sync.js";
import {
  emptyUserMemory,
  type UserMemoryRevision,
  type UserMemoryStore,
} from "../../src/memory/user-memory.js";
import { stubModelCall } from "../model-call-stub.js";

const subject = {
  tenantId: "tenant_a",
  representedHumanActorId: "human_a",
  representedHumanAccountId: null,
  representedHumanDisplayName: "Alice",
  agentActorId: "agent_a",
  agentManagementId: "agent_a",
  agentDisplayName: "Another Me",
  memorySubjectKey: "agent_a",
  userProfileRevisionId: "p2",
  userProfileMarkdown: "Alice studies design.",
};
const owner = {
  tenantId: subject.tenantId,
  ownerActorId: subject.representedHumanActorId,
};

afterEach(() => {
  vi.restoreAllMocks();
  setMemoryModelCall(() => undefined);
});

it.each(["me/memory.md", "memory.revision"] as const)(
  "finishes Profile publication after a failed rename of %s",
  async (failedFile) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "profile-memory-"));
    onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
    const workspace = path.join(root, subject.memorySubjectKey);
    const markdown = path.join(workspace, "memory", "me", "memory.md");
    const marker = path.join(workspace, "memory.revision");
    let revision: UserMemoryRevision = {
      version: 1,
      baseProfileRevisionId: "p1",
      sections: emptyUserMemory(),
    };
    const store: UserMemoryStore = {
      latest: async () => revision,
      save: vi.fn(async (_owner, base, next) => {
        revision = {
          version: base!.version + 1,
          baseProfileRevisionId: next.baseProfileRevisionId,
          sections: next.sections,
        };
        return revision;
      }),
    };
    await projectUserMemory(root, subject.memorySubjectKey, owner, store);
    const oldMarker = await fs.readFile(marker, "utf8");
    const call = vi.fn(async () => ({
      model: "test",
      output: {
        edits: [
          {
            op: "add",
            section: "profile",
            text: "Studies design",
            old: "",
            source_ref: "profile",
            quote: "",
          },
        ],
        change_note: "Updated Alice's studies",
      },
    }));
    setMemoryModelCall(() => stubModelCall({ call }));
    const previous = vi.fn(async () => "Alice studies art.");
    const server = await startMemoryServer({
      dataRoot: root,
      host: "127.0.0.1",
      port: 0,
      serviceToken: "memory-token",
      scheduler: new MemoryScheduler(
        { concurrency: 1, weeklyDay: 1, timeZone: "UTC" },
        async () => {},
      ),
      onProfilePublished: () =>
        syncProfileMemory(root, subject, "2026-11-09", store, previous),
    });
    onTestFinished(() => server.close());
    const sync = () =>
      fetch(`${server.url}/internal/v1/profile-memory-syncs`, {
        method: "POST",
        headers: {
          authorization: "Bearer memory-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          tenant_id: owner.tenantId,
          owner_actor_id: owner.ownerActorId,
        }),
      });

    const rename = fs.rename;
    const failure = vi
      .spyOn(fs, "rename")
      .mockImplementation(async (from, to) => {
        if (to === (failedFile === "memory.revision" ? marker : markdown))
          throw new Error("projection temporarily unavailable");
        return rename(from, to);
      });
    expect((await sync()).status).toBe(503);
    expect(revision).toMatchObject({ version: 2, baseProfileRevisionId: "p2" });
    expect(await fs.readFile(markdown, "utf8")).toContain(
      failedFile === "memory.revision" ? "Version: 2." : "Version: 1.",
    );
    expect(await fs.readFile(marker, "utf8")).toBe(oldMarker);
    expect.soft((await sync()).status).toBe(503);
    failure.mockRestore();

    expect((await sync()).status).toBe(204);
    const published = await fs.readFile(markdown, "utf8");
    expect(published).toContain("Version: 2.");
    expect(published).toContain("Studies design");
    expect(await fs.readFile(marker, "utf8")).not.toBe(oldMarker);
    const repairedMarker = await fs.readFile(marker, "utf8");
    expect((await sync()).status).toBe(204);
    expect(await fs.readFile(marker, "utf8")).toBe(repairedMarker);
    expect(store.save).toHaveBeenCalledTimes(1);
    expect(call).toHaveBeenCalledTimes(1);
    expect(previous).toHaveBeenCalledTimes(1);
  },
);

it("remounts Memory when only the revision marker was lost", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "profile-memory-"));
  onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
  const host = await createAgentContextHost({ rootPath: root });
  const agentId = subject.memorySubjectKey;
  const marker = path.join(root, agentId, "memory.revision");
  const memoryMount = async () => {
    const view = await host.prepareRuntimeView({
      kind: "meta",
      agentId,
      roomId: "room-profile",
    });
    return view.mappings.find((mapping) => mapping.kind === "memory");
  };
  const store: UserMemoryStore = {
    latest: async () => ({
      version: 2,
      baseProfileRevisionId: subject.userProfileRevisionId,
      sections: emptyUserMemory(),
    }),
    save: vi.fn(),
  };
  const model = vi.fn(() => undefined);
  setMemoryModelCall(model);
  const sync = () => syncProfileMemory(root, subject, "2026-11-09", store);
  await sync();
  const published = await memoryMount();
  expect(published).toMatchObject({ access: "read_only" });
  await fs.unlink(marker);
  expect(await memoryMount()).toBeUndefined();

  await sync();
  expect(await memoryMount()).toEqual(published);
  expect((await fs.lstat(marker)).isFile()).toBe(true);
  expect(model).not.toHaveBeenCalled();
  expect(store.save).not.toHaveBeenCalled();
});

it("exposes only the published Markdown in the Agent's Memory view", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "profile-memory-"));
  onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
  const host = await createAgentContextHost({ rootPath: root });
  const agentId = subject.memorySubjectKey;
  await projectUserMemory(root, agentId, owner, { latest: async () => null });
  const views = createContextViewContent({
    publicOrigin: "https://agent.example",
    signingKey: "k".repeat(32),
    isCurrentConnection: () => true,
  });
  const snapshot = await views.snapshot({
    computerId: "computer-1",
    plan: await host.prepareRuntimeView({
      kind: "meta",
      agentId,
      roomId: "room-profile",
    }),
    runtimeInstanceId: "runtime-1",
    skills: [],
    signal: new AbortController().signal,
  });
  onTestFinished(() => snapshot.release());
  const url = views.contentUrl("computer-1", 1);
  const response = await views.handle(
    url.slice(url.lastIndexOf("/") + 1),
    "views",
    snapshot.viewDigest,
    new Request(`${url}/views/${snapshot.viewDigest}`),
  );
  expect(response.status).toBe(200);
  const manifest = (await response.json()) as ContextViewManifest;
  const memory = manifest.mappings.find((mapping) => mapping.kind === "memory");
  expect(memory?.files.map((file) => file.relative_path)).toEqual([
    "me/memory.md",
  ]);
});

it("preserves the last receipt if publishing its replacement fails", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "profile-memory-"));
  onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
  const agentId = subject.memorySubjectKey;
  const state = path.join(
    root,
    agentId,
    "memory-state",
    "user-memory-projection",
  );
  const receipt = path.join(state, "published");
  const project = (version: number) =>
    projectUserMemory(root, agentId, owner, {
      latest: async () => ({
        version,
        baseProfileRevisionId: `p${version}`,
        sections: emptyUserMemory(),
      }),
    });
  await project(1);
  const original = await fs.readFile(receipt, "utf8");
  const rename = fs.rename;
  const failure = vi
    .spyOn(fs, "rename")
    .mockImplementation(async (from, to) => {
      if (to === receipt) throw new Error("receipt unavailable");
      return rename(from, to);
    });
  await expect(project(2)).rejects.toThrow("receipt unavailable");
  failure.mockRestore();
  expect(await fs.readFile(receipt, "utf8")).toBe(original);
  expect(await fs.readdir(state)).toEqual(["published"]);
  await project(2);
  expect(await fs.readFile(receipt, "utf8")).not.toBe(original);
});

it("reads the latest revision inside the shared projection lock", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "profile-memory-"));
  onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
  let revision: UserMemoryRevision = {
    version: 1,
    baseProfileRevisionId: "p1",
    sections: emptyUserMemory(),
  };
  let signalReading!: () => void;
  const reading = new Promise<void>((resolve) => {
    signalReading = resolve;
  });
  let finishReading!: () => void;
  const finish = new Promise<void>((resolve) => {
    finishReading = resolve;
  });
  const latest = vi
    .fn(async () => revision)
    .mockImplementationOnce(async () => {
      const snapshot = revision;
      signalReading();
      await finish;
      return snapshot;
    });
  const project = () =>
    projectUserMemory(root, subject.memorySubjectKey, owner, { latest });

  const first = project();
  await reading;
  revision = { ...revision, version: 2, baseProfileRevisionId: "p2" };
  const second = project();
  finishReading();
  await Promise.all([first, second]);
  const markdown = path.join(
    root,
    subject.memorySubjectKey,
    "memory",
    "me",
    "memory.md",
  );
  expect(await fs.readFile(markdown, "utf8")).toContain("Version: 2.");
  expect(latest).toHaveBeenCalledTimes(2);
});

it("repairs an existing projection that has no publication receipt", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "profile-memory-"));
  onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, subject.memorySubjectKey);
  const markdown = path.join(workspace, "memory", "me", "memory.md");
  const marker = path.join(workspace, "memory.revision");
  const revision: UserMemoryRevision = {
    version: 2,
    baseProfileRevisionId: "p2",
    sections: emptyUserMemory(),
  };
  const store: UserMemoryStore = {
    latest: async () => revision,
    save: vi.fn(),
  };
  await fs.mkdir(path.dirname(markdown), { recursive: true });
  await fs.writeFile(markdown, renderUserMemoryFile(revision));
  await fs.writeFile(marker, "previous\n");

  await syncProfileMemory(root, subject, "2026-11-09", store);
  const repaired = await fs.readFile(marker, "utf8");
  expect(repaired).not.toBe("previous\n");
  await syncProfileMemory(root, subject, "2026-11-09", store);
  expect(await fs.readFile(marker, "utf8")).toBe(repaired);
  expect(store.save).not.toHaveBeenCalled();
});
