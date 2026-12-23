import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type {
  LlmWikiBackend,
  LlmWikiGenerateRequest,
  WikiInput,
} from "../../src/llm-wiki/backend.js";
import { ActorAssetError } from "../../src/llm-wiki/actor-wiki/actor-asset-client.js";
import { wikiLogger } from "../../src/llm-wiki/log.js";
import { WikiCandidateValidationError } from "../../src/llm-wiki/wiki-candidate-validation.js";
import { generateWikiCandidate } from "../../src/llm-wiki/wiki-initialization.js";
import { ModelRunBudget } from "../../src/runtime-model-call.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((p) => rm(p, { recursive: true, force: true })),
  );
});
async function fixture(count: number) {
  const root = await mkdtemp(join(tmpdir(), "wiki-init-batch-"));
  roots.push(root);
  const inputsDirectory = join(root, "inputs"),
    existingOutputDirectory = join(root, "base"),
    outputDirectory = join(root, "candidate", "openwiki");
  await mkdir(inputsDirectory);
  await mkdir(existingOutputDirectory);
  const added: WikiInput[] = [];
  for (let i = 0; i < count; i++) {
    const contentPath = `source-${i}.md`;
    const content =
      i === 0
        ? "# Uploaded product facts\nA product launch.\n"
        : `---\nsource_kind: ${i === 1 ? "meeting" : "room"}\nwiki_projection:\n  target_path: sessions/2026-09-29/session-${i}.md\n---\n# Raw conversation\nOriginal message ${i}: Voice quality is the priority.\n`;
    await writeFile(join(inputsDirectory, contentPath), content);
    added.push({
      assetKey: `source-${i}`,
      contentPath,
      contentSha256: "0".repeat(64),
      sourceUrl: `document://doc-${i}/versions/v-${i}`,
      title: contentPath,
    });
  }
  return {
    root,
    request: {
      mode: "initialize",
      generator: { tenantId: "tenant_1", agentActorId: "another_me_1" },
      generationId: "fixed-generation",
      inputsDirectory,
      existingOutputDirectory,
      outputDirectory,
      changes: { added, modified: [] as WikiInput[], removed: [] },
    } satisfies LlmWikiGenerateRequest,
  };
}
/** With `rejectBatches`, a multi-source run writes pages that fail validation. */
function renderer(
  calls: LlmWikiGenerateRequest[],
  rejectBatches = false,
): LlmWikiBackend {
  return {
    id: "test",
    generationKey: "test",
    async generate(request) {
      calls.push(request);
      await mkdir(request.outputDirectory, { recursive: true });
      await cp(request.existingOutputDirectory, request.outputDirectory, {
        recursive: true,
      });
      const rejected = rejectBatches && request.changes.added.length > 1;
      for (const source of request.changes.added) {
        const text = await readFile(
          join(request.inputsDirectory, source.contentPath),
          "utf8",
        );
        const target =
          /target_path:\s*(\S+)/u.exec(text)?.[1] ?? "projects/product.md";
        const file = join(request.outputDirectory, target);
        await mkdir(dirname(file), { recursive: true });
        await writeFile(
          file,
          `# Extracted facts\n\n## Objective Summary\n\n${rejected ? "Rejected page." : text.split("---").at(-1)}\n`,
        );
      }
      if (rejected)
        throw new WikiCandidateValidationError([
          {
            code: "invalid_node_structure",
            page: "sessions/2026-09-29/session-1.md",
            detail: "rejected",
          },
        ]);
      return {
        pageCount: request.changes.added.length,
        unsettled: [],
        deferred: [],
      };
    },
  };
}
it("initializes an ordinary account in a single run", async () => {
  const { request } = await fixture(24);
  const calls: LlmWikiGenerateRequest[] = [];
  await generateWikiCandidate(renderer(calls), request);
  expect(calls.map((c) => [c.mode, c.changes.added.length])).toEqual([
    ["initialize", 24],
  ]);
});
it("gives a large update to one run; the backend sizes its own model tasks", async () => {
  const { request } = await fixture(80);
  const calls: LlmWikiGenerateRequest[] = [];
  await generateWikiCandidate(renderer(calls), { ...request, mode: "update" });
  expect(calls.map((c) => [c.mode, c.changes.added.length])).toEqual([
    ["update", 80],
  ]);
  expect(calls[0]!.outputDirectory).toBe(request.outputDirectory);
});
function rejecting(
  calls: LlmWikiGenerateRequest[],
  assetKey: string,
): LlmWikiBackend {
  const inner = renderer(calls);
  return {
    id: "one-invalid-source",
    generationKey: "test",
    async generate(r) {
      const result = await inner.generate(r);
      if (r.changes.added.some((s) => s.assetKey === assetKey))
        throw new WikiCandidateValidationError([
          { code: "missing_target_page", page: "x.md", detail: "bad" },
        ]);
      return result;
    },
  };
}
it("skips an update source that still fails on its own and publishes the rest", async () => {
  const { request } = await fixture(7);
  const calls: LlmWikiGenerateRequest[] = [];
  await generateWikiCandidate(rejecting(calls, "source-5"), {
    ...request,
    mode: "update",
  });
  expect(calls[0]!.changes.added).toHaveLength(7);
  const sessions = await readdir(
    join(request.outputDirectory, "sessions/2026-09-29"),
  );
  expect(sessions.sort()).toEqual([
    "session-1.md",
    "session-2.md",
    "session-3.md",
    "session-4.md",
    "session-6.md",
  ]);
});
it("bisects a rejected update from its halves instead of repeating it", async () => {
  const { request } = await fixture(4);
  const calls: LlmWikiGenerateRequest[] = [];
  await generateWikiCandidate(rejecting(calls, "source-3"), {
    ...request,
    mode: "update",
  });
  expect(calls.map((c) => c.changes.added.length)).toEqual([4, 2, 2, 1, 1]);
  const sessions = await readdir(
    join(request.outputDirectory, "sessions/2026-09-29"),
  );
  expect(sessions.sort()).toEqual(["session-1.md", "session-2.md"]);
});
it("republishes the base Wiki when the only updated source is rejected", async () => {
  const { request } = await fixture(2);
  request.changes.added.shift();
  await mkdir(join(request.existingOutputDirectory, "topics"));
  await writeFile(
    join(request.existingOutputDirectory, "topics/earlier.md"),
    "# Earlier\n",
  );
  const calls: LlmWikiGenerateRequest[] = [];
  await generateWikiCandidate(rejecting(calls, "source-1"), {
    ...request,
    mode: "update",
  });
  expect(calls).toHaveLength(1);
  expect(
    await readFile(join(request.outputDirectory, "topics/earlier.md"), "utf8"),
  ).toBe("# Earlier\n");
  await expect(
    stat(join(request.outputDirectory, "sessions")),
  ).rejects.toMatchObject({ code: "ENOENT" });
});
it("bisects a rejected run down to individual sources without accepting the rejected pages", async () => {
  const { request } = await fixture(9);
  const calls: LlmWikiGenerateRequest[] = [];
  await generateWikiCandidate(renderer(calls, true), request);
  expect(
    calls.filter((c) => c.changes.added.length === 1).length,
  ).toBeGreaterThanOrEqual(9);
  // The halves after the first accepted one build on it as an update.
  expect(calls.at(-1)!.mode).toBe("update");
  const body = await readFile(
    join(request.outputDirectory, "sessions/2026-09-29/session-1.md"),
    "utf8",
  );
  expect(body).toContain("Original message 1");
  expect(body).not.toContain("Rejected page.");
});
it("does not expose a partial candidate when a retry run fails", async () => {
  const { request } = await fixture(9);
  const calls: LlmWikiGenerateRequest[] = [];
  const inner = renderer(calls, true);
  const runtime: LlmWikiBackend = {
    id: "fail",
    generationKey: "test",
    async generate(r) {
      if (calls.length) throw Error("provider failure");
      return inner.generate(r);
    },
  };
  await expect(generateWikiCandidate(runtime, request)).rejects.toThrow(
    "provider failure",
  );
  await expect(stat(request.outputDirectory)).rejects.toMatchObject({
    code: "ENOENT",
  });
});
it("bisects a rejected run and skips only a source that still fails", async () => {
  const { request } = await fixture(20);
  const calls: LlmWikiGenerateRequest[] = [];
  await generateWikiCandidate(rejecting(calls, "source-9"), request);
  expect(calls[0]!.changes.added).toHaveLength(20);
  const sessions = await readdir(
    join(request.outputDirectory, "sessions/2026-09-29"),
  );
  expect(sessions).toHaveLength(18);
  expect(sessions).not.toContain("session-9.md");
});
it("defers the sources past its retry run budget", async () => {
  const { request } = await fixture(160);
  const calls: LlmWikiGenerateRequest[] = [];
  const result = await generateWikiCandidate(renderer(calls, true), request);
  expect(calls).toHaveLength(1 + 32);
  // The accepted single-source runs publish; the sources never run stay
  // pending for a later refresh.
  const accepted = calls
    .slice(1)
    .filter((call) => call.changes.added.length === 1).length;
  // Not run is no failure of theirs: they spend none of their tries.
  expect(result.unsettled).toEqual([]);
  expect(result.deferred.length).toBeGreaterThan(0);
  expect(result.deferred.length).toBeLessThan(160 - accepted + 1);
  await expect(stat(request.outputDirectory)).resolves.toBeDefined();
});
it("stops bisecting once its budget is spent and fails an initialization with nothing accepted", async () => {
  const { request } = await fixture(4);
  const calls: LlmWikiGenerateRequest[] = [];
  const failure = await generateWikiCandidate(renderer(calls, true), {
    ...request,
    budget: new ModelRunBudget(0),
  }).catch((error: unknown) => error);
  // The first run still goes (the backend honours the budget itself);
  // no bisection run starts after it.
  expect(calls).toHaveLength(1);
  expect(failure).toBeInstanceOf(ActorAssetError);
  expect(failure).toMatchObject({ disposition: "retryable" });
});
it("gives every run the refresh budget", async () => {
  const { request } = await fixture(2);
  const calls: LlmWikiGenerateRequest[] = [];
  await generateWikiCandidate(renderer(calls), request);
  expect(calls[0]!.budget).toBeInstanceOf(ModelRunBudget);
  expect(calls[0]!.budget!.spent).toBe(false);
  expect(calls.every(({ budget }) => budget === calls[0]!.budget)).toBe(true);
});
it("stops retrying once the caller aborts", async () => {
  const { request } = await fixture(17);
  const controller = new AbortController();
  const calls: LlmWikiGenerateRequest[] = [];
  const base = renderer(calls, true);
  const runtime: LlmWikiBackend = {
    id: "test",
    generationKey: "test",
    async generate(batch) {
      controller.abort();
      return base.generate(batch);
    },
  };
  await expect(
    generateWikiCandidate(runtime, { ...request, signal: controller.signal }),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(calls).toHaveLength(1);
  expect(calls[0]!.signal).toBe(controller.signal);
});

it.each(["missing_index", "invalid_publication"] as const)(
  "rethrows page-less %s errors without bisecting on update, update with removals, and initialize",
  async (code) => {
    const runtime = (calls: LlmWikiGenerateRequest[]): LlmWikiBackend => ({
      id: "non-bisectable",
      generationKey: "test",
      async generate(batch) {
        calls.push(batch);
        throw new WikiCandidateValidationError([
          { code, detail: `global ${code} failure` },
        ]);
      },
    });

    const updateFixture = await fixture(8);
    const updateCalls: LlmWikiGenerateRequest[] = [];
    await expect(
      generateWikiCandidate(runtime(updateCalls), {
        ...updateFixture.request,
        mode: "update",
      }),
    ).rejects.toBeInstanceOf(WikiCandidateValidationError);
    expect(updateCalls).toHaveLength(1);
    await expect(
      stat(updateFixture.request.outputDirectory),
    ).rejects.toMatchObject({ code: "ENOENT" });

    const initFixture = await fixture(8);
    const initCalls: LlmWikiGenerateRequest[] = [];
    await expect(
      generateWikiCandidate(runtime(initCalls), initFixture.request),
    ).rejects.toBeInstanceOf(WikiCandidateValidationError);
    expect(initCalls).toHaveLength(1);
    await expect(
      stat(initFixture.request.outputDirectory),
    ).rejects.toMatchObject({ code: "ENOENT" });

    const removalFixture = await fixture(8);
    const removalCalls: LlmWikiGenerateRequest[] = [];
    await expect(
      generateWikiCandidate(runtime(removalCalls), {
        ...removalFixture.request,
        mode: "update",
        changes: {
          ...removalFixture.request.changes,
          removed: [
            {
              assetKey: "removed-0",
              contentSha256: "1".repeat(64),
              sourceUrl: "document://removed-0/versions/v-0",
              title: "removed-0.md",
            },
          ],
        },
      }),
    ).rejects.toBeInstanceOf(WikiCandidateValidationError);
    expect(removalCalls).toHaveLength(1);
  },
);

it("rethrows mixed page-scoped and fatal page-less validation errors without bisecting", async () => {
  const { request } = await fixture(8);
  for (const [index, source] of request.changes.added.entries()) {
    if (index === 0) continue;
    source.session = {
      targetPath: `sessions/2026-09-29/session-${index}.md`,
      date: "2026-09-29",
      citations: [`teamhub://documents/doc-${index}/versions/v-${index}`],
    };
  }
  const calls: LlmWikiGenerateRequest[] = [];
  const runtime: LlmWikiBackend = {
    id: "mixed-fatal-pageless",
    generationKey: "test",
    async generate(batch) {
      calls.push(batch);
      throw new WikiCandidateValidationError([
        {
          code: "missing_target_page",
          page: "sessions/2026-09-29/session-5.md",
          detail: "missing session page",
        },
        {
          code: "missing_index",
          detail: "missing root index",
        },
      ]);
    },
  };
  await expect(
    generateWikiCandidate(runtime, { ...request, mode: "update" }),
  ).rejects.toBeInstanceOf(WikiCandidateValidationError);
  expect(calls).toHaveLength(1);
  await expect(stat(request.outputDirectory)).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it("aborts remaining sibling halves and defers them when a non-bisectable error occurs mid-bisection", async () => {
  const { request } = await fixture(8);
  const calls: LlmWikiGenerateRequest[] = [];
  const inner = renderer(calls);
  const runtime: LlmWikiBackend = {
    id: "mid-bisect-non-bisectable",
    generationKey: "test",
    async generate(batch) {
      const result = await inner.generate(batch);
      const keys = batch.changes.added.map((source) => source.assetKey);
      if (keys.includes("source-4") && batch.changes.added.length === 2)
        throw new WikiCandidateValidationError([
          { code: "invalid_publication", detail: "publication tree invalid" },
        ]);
      if (keys.includes("source-4"))
        throw new WikiCandidateValidationError([
          {
            code: "invalid_node_structure",
            page: "clients/acme.md",
            detail: "bad node",
          },
        ]);
      return result;
    },
  };
  const result = await generateWikiCandidate(runtime, {
    ...request,
    mode: "update",
  });
  // Initial 8 fails -> [0..3] succeeds -> [4..7] fails page-scoped ->
  // [4, 5] fails page-less -> sibling [6, 7] is deferred without running.
  expect(calls.map((c) => c.changes.added.length)).toEqual([8, 4, 4, 2]);
  expect(result.unsettled).toEqual([]);
  expect([...result.deferred].sort()).toEqual([
    "source-4",
    "source-5",
    "source-6",
    "source-7",
  ]);
  const sessions = await readdir(
    join(request.outputDirectory, "sessions/2026-09-29"),
  );
  expect(sessions.sort()).toEqual([
    "session-1.md",
    "session-2.md",
    "session-3.md",
  ]);
});

it("aborts early and throws on zero-completion systemic consecutive skips for both update and initialize", async () => {
  const alwaysFails = (calls: LlmWikiGenerateRequest[]): LlmWikiBackend => ({
    id: "systemic-failure",
    generationKey: "test",
    async generate(batch) {
      calls.push(batch);
      throw new WikiCandidateValidationError([
        {
          code: "invalid_node_structure",
          page: "clients/broken.md",
          detail: "broken template",
        },
      ]);
    },
  });

  const updateFixture = await fixture(16);
  const updateCalls: LlmWikiGenerateRequest[] = [];
  await expect(
    generateWikiCandidate(alwaysFails(updateCalls), {
      ...updateFixture.request,
      mode: "update",
    }),
  ).rejects.toBeInstanceOf(WikiCandidateValidationError);
  expect(updateCalls.length).toBeLessThan(10);
  expect(
    updateCalls.filter((call) => call.changes.added.length === 1),
  ).toHaveLength(3);
  await expect(
    stat(updateFixture.request.outputDirectory),
  ).rejects.toMatchObject({ code: "ENOENT" });

  const initFixture = await fixture(16);
  const initCalls: LlmWikiGenerateRequest[] = [];
  await expect(
    generateWikiCandidate(alwaysFails(initCalls), initFixture.request),
  ).rejects.toBeInstanceOf(WikiCandidateValidationError);
  expect(initCalls.length).toBeLessThan(10);
  expect(
    initCalls.filter((call) => call.changes.added.length === 1),
  ).toHaveLength(3);
  await expect(stat(initFixture.request.outputDirectory)).rejects.toMatchObject(
    { code: "ENOENT" },
  );
});

it("publishes accepted work and defers both the skipped streak and unrun sources on partial-success systemic failure", async () => {
  const root = await mkdtemp(join(tmpdir(), "wiki-init-partial-systemic-"));
  roots.push(root);
  const inputsDirectory = join(root, "inputs");
  const existingOutputDirectory = join(root, "base");
  const outputDirectory = join(root, "candidate", "openwiki");
  await mkdir(inputsDirectory);
  await mkdir(existingOutputDirectory);
  const added = [];
  for (let i = 0; i < 12; i++) {
    const padded = String(i).padStart(2, "0");
    const contentPath = `source-${padded}.md`;
    const content =
      i === 0
        ? "# Uploaded product facts\nA product launch.\n"
        : `---\nsource_kind: room\nwiki_projection:\n  target_path: sessions/2026-09-29/session-${padded}.md\n---\n# Raw conversation\nOriginal message ${i}.\n`;
    await writeFile(join(inputsDirectory, contentPath), content);
    added.push({
      assetKey: `source-${i}`,
      contentPath,
      contentSha256: "0".repeat(64),
      sourceUrl: `document://doc-${i}/versions/v-${i}`,
      title: contentPath,
    });
  }
  const request: LlmWikiGenerateRequest = {
    mode: "update",
    generator: { tenantId: "tenant_1", agentActorId: "another_me_1" },
    generationId: "fixed-generation",
    inputsDirectory,
    existingOutputDirectory,
    outputDirectory,
    changes: { added, modified: [], removed: [] },
  };
  const failingKeys = new Set([
    "source-6",
    "source-7",
    "source-8",
    "source-9",
    "source-10",
    "source-11",
  ]);
  const calls: LlmWikiGenerateRequest[] = [];
  const inner = renderer(calls);
  const runtime: LlmWikiBackend = {
    id: "partial-systemic",
    generationKey: "test",
    async generate(batch) {
      const result = await inner.generate(batch);
      if (
        batch.changes.added.some((source) => failingKeys.has(source.assetKey))
      )
        throw new WikiCandidateValidationError([
          {
            code: "invalid_node_structure",
            page: "clients/broken.md",
            detail: "systemic outage",
          },
        ]);
      return result;
    },
  };
  const result = await generateWikiCandidate(runtime, request);
  expect(calls.length).toBeLessThan(10);
  expect(result.unsettled).toEqual([]);
  // All 6 failing/unrun sources — including the 3 skipped sources that tripped
  // MAX_CONSECUTIVE_SKIPS — must be deferred so none are settled unwritten.
  expect([...result.deferred].sort()).toEqual([
    "source-10",
    "source-11",
    "source-6",
    "source-7",
    "source-8",
    "source-9",
  ]);
  const sessions = await readdir(join(outputDirectory, "sessions/2026-09-29"));
  expect(sessions.sort()).toEqual([
    "session-01.md",
    "session-02.md",
    "session-03.md",
    "session-04.md",
    "session-05.md",
  ]);
});

it("does not trip the systemic breaker for two adjacent bad sources and publishes the rest", async () => {
  const { request } = await fixture(10);
  const calls: LlmWikiGenerateRequest[] = [];
  const inner = renderer(calls);
  const badKeys = new Set(["source-4", "source-5"]);
  const runtime: LlmWikiBackend = {
    id: "two-adjacent-bad",
    generationKey: "test",
    async generate(batch) {
      const result = await inner.generate(batch);
      if (batch.changes.added.some((source) => badKeys.has(source.assetKey)))
        throw new WikiCandidateValidationError([
          {
            code: "invalid_node_structure",
            page: "clients/bad.md",
            detail: "bad",
          },
        ]);
      return result;
    },
  };
  const result = await generateWikiCandidate(runtime, {
    ...request,
    mode: "update",
  });
  expect(result.unsettled).toEqual([]);
  expect(result.deferred).toEqual([]);
  const sessions = await readdir(
    join(request.outputDirectory, "sessions/2026-09-29"),
  );
  expect(sessions.sort()).toEqual([
    "session-1.md",
    "session-2.md",
    "session-3.md",
    "session-6.md",
    "session-7.md",
    "session-8.md",
    "session-9.md",
  ]);
});

it("applies the tighter retry run ceiling on update and defers remaining sources", async () => {
  const { request } = await fixture(40);
  const calls: LlmWikiGenerateRequest[] = [];
  const result = await generateWikiCandidate(renderer(calls, true), {
    ...request,
    mode: "update",
  });
  expect(calls).toHaveLength(1 + 12);
  expect(result.unsettled).toEqual([]);
  expect(result.deferred.length).toBeGreaterThan(0);
  await expect(stat(request.outputDirectory)).resolves.toBeDefined();
});

it("isolates a blamed routed Session source directly and falls back to halving for entity-page issues", async () => {
  const attachRouting = (
    request: LlmWikiGenerateRequest,
    badIndex: number,
  ): string => {
    const badTarget = "sessions/2026-09-29/bad-meeting.md";
    for (const [index, source] of request.changes.added.entries()) {
      if (index === 0) continue;
      const targetPath =
        index === badIndex
          ? badTarget
          : `sessions/2026-09-29/session-${index}.md`;
      source.session = {
        targetPath,
        date: "2026-09-29",
        citations: [`teamhub://documents/doc-${index}/versions/v-${index}`],
      };
    }
    return badTarget;
  };

  const targetedFixture = await fixture(8);
  const badTarget = attachRouting(targetedFixture.request, 5);
  await writeFile(
    join(targetedFixture.request.inputsDirectory, "source-5.md"),
    `---\nsource_kind: meeting\nwiki_projection:\n  target_path: ${badTarget}\n---\n# Raw conversation\nOriginal message 5.\n`,
  );
  const targetedCalls: LlmWikiGenerateRequest[] = [];
  const targetedInner = renderer(targetedCalls);
  const targetedRuntime: LlmWikiBackend = {
    id: "targeted-session",
    generationKey: "test",
    async generate(batch) {
      const result = await targetedInner.generate(batch);
      if (
        batch.changes.added.some(
          (source) => source.session?.targetPath === badTarget,
        )
      )
        throw new WikiCandidateValidationError([
          {
            code: "missing_target_page",
            page: badTarget,
            detail: "missing meeting page",
          },
          {
            code: "no_content_changes",
            detail: "no content changed",
          },
        ]);
      return result;
    },
  };
  const targetedResult = await generateWikiCandidate(targetedRuntime, {
    ...targetedFixture.request,
    mode: "update",
  });
  expect(targetedCalls.map((c) => c.changes.added.length)).toEqual([8, 7, 1]);
  expect(targetedResult.unsettled).toEqual([]);
  expect(targetedResult.deferred).toEqual([]);
  const targetedSessions = await readdir(
    join(targetedFixture.request.outputDirectory, "sessions/2026-09-29"),
  );
  expect(targetedSessions.sort()).toEqual([
    "session-1.md",
    "session-2.md",
    "session-3.md",
    "session-4.md",
    "session-6.md",
    "session-7.md",
  ]);

  const entityFixture = await fixture(8);
  attachRouting(entityFixture.request, 5);
  const entityCalls: LlmWikiGenerateRequest[] = [];
  const entityInner = renderer(entityCalls);
  const entityRuntime: LlmWikiBackend = {
    id: "entity-issue",
    generationKey: "test",
    async generate(batch) {
      const result = await entityInner.generate(batch);
      if (batch.changes.added.some((source) => source.assetKey === "source-5"))
        throw new WikiCandidateValidationError([
          {
            code: "invalid_node_structure",
            page: "clients/acme.md",
            detail: "entity page rejected",
          },
        ]);
      return result;
    },
  };
  const entityResult = await generateWikiCandidate(entityRuntime, {
    ...entityFixture.request,
    mode: "update",
  });
  expect(entityCalls.map((c) => c.changes.added.length)).toEqual([
    8, 4, 4, 2, 1, 1, 2,
  ]);
  expect(entityResult.unsettled).toEqual([]);
  expect(entityResult.deferred).toEqual([]);
  const entitySessions = await readdir(
    join(entityFixture.request.outputDirectory, "sessions/2026-09-29"),
  );
  expect(entitySessions.sort()).toEqual([
    "session-1.md",
    "session-2.md",
    "session-3.md",
    "session-4.md",
    "session-6.md",
    "session-7.md",
  ]);
});

it("handles partitionBlamedSessionSources edge cases: all blamed, multiple blamed, and modified sessions", async () => {
  // 1. All sources in batch blamed (healthy.length === 0) falls back to halving.
  const allBlamedFixture = await fixture(3);
  allBlamedFixture.request.changes.added.shift();
  for (const [
    index,
    source,
  ] of allBlamedFixture.request.changes.added.entries()) {
    const id = index + 1;
    source.session = {
      targetPath: `sessions/2026-09-29/session-${id}.md`,
      date: "2026-09-29",
      citations: [`teamhub://documents/doc-${id}/versions/v-${id}`],
    };
  }
  const allBlamedCalls: LlmWikiGenerateRequest[] = [];
  const allBlamedInner = renderer(allBlamedCalls);
  const allBlamedRuntime: LlmWikiBackend = {
    id: "all-blamed",
    generationKey: "test",
    async generate(batch) {
      const result = await allBlamedInner.generate(batch);
      if (batch.changes.added.length === 2)
        throw new WikiCandidateValidationError([
          {
            code: "missing_target_page",
            page: "sessions/2026-09-29/session-1.md",
            detail: "missing 1",
          },
          {
            code: "missing_target_page",
            page: "sessions/2026-09-29/session-2.md",
            detail: "missing 2",
          },
        ]);
      if (batch.changes.added[0]?.assetKey === "source-2")
        throw new WikiCandidateValidationError([
          {
            code: "missing_target_page",
            page: "sessions/2026-09-29/session-2.md",
            detail: "missing 2",
          },
        ]);
      return result;
    },
  };
  const allBlamedResult = await generateWikiCandidate(allBlamedRuntime, {
    ...allBlamedFixture.request,
    mode: "update",
  });
  expect(allBlamedCalls.map((c) => c.changes.added.length)).toEqual([2, 1, 1]);
  expect(allBlamedResult.unsettled).toEqual([]);
  expect(allBlamedResult.deferred).toEqual([]);
  expect(
    await readdir(
      join(allBlamedFixture.request.outputDirectory, "sessions/2026-09-29"),
    ),
  ).toEqual(["session-1.md"]);

  // 2. Multiple routed Sessions blamed at once isolate healthy in one run and bisect blamed.
  const multiFixture = await fixture(8);
  const badTargets = new Set([
    "sessions/2026-09-29/session-3.md",
    "sessions/2026-09-29/session-6.md",
  ]);
  for (const [index, source] of multiFixture.request.changes.added.entries()) {
    if (index === 0) continue;
    source.session = {
      targetPath: `sessions/2026-09-29/session-${index}.md`,
      date: "2026-09-29",
      citations: [`teamhub://documents/doc-${index}/versions/v-${index}`],
    };
  }
  const multiCalls: LlmWikiGenerateRequest[] = [];
  const multiInner = renderer(multiCalls);
  const multiRuntime: LlmWikiBackend = {
    id: "multi-blamed",
    generationKey: "test",
    async generate(batch) {
      const result = await multiInner.generate(batch);
      const blamed = batch.changes.added
        .map((source) => source.session?.targetPath)
        .filter((target): target is string =>
          Boolean(target && badTargets.has(target)),
        );
      if (blamed.length)
        throw new WikiCandidateValidationError(
          blamed.map((page) => ({
            code: "missing_target_page",
            page,
            detail: "missing meeting page",
          })),
        );
      return result;
    },
  };
  const multiResult = await generateWikiCandidate(multiRuntime, {
    ...multiFixture.request,
    mode: "update",
  });
  expect(multiCalls.map((c) => c.changes.added.length)).toEqual([
    8, 6, 2, 1, 1,
  ]);
  expect(multiResult.unsettled).toEqual([]);
  expect(multiResult.deferred).toEqual([]);
  expect(
    (
      await readdir(
        join(multiFixture.request.outputDirectory, "sessions/2026-09-29"),
      )
    ).sort(),
  ).toEqual([
    "session-1.md",
    "session-2.md",
    "session-4.md",
    "session-5.md",
    "session-7.md",
  ]);

  // 3. A changes.modified routed Session blamed is isolated just like changes.added.
  const modifiedFixture = await fixture(8);
  for (const [
    index,
    source,
  ] of modifiedFixture.request.changes.added.entries()) {
    if (index === 0) continue;
    source.session = {
      targetPath: `sessions/2026-09-29/session-${index}.md`,
      date: "2026-09-29",
      citations: [`teamhub://documents/doc-${index}/versions/v-${index}`],
    };
  }
  const [modifiedSource] = modifiedFixture.request.changes.added.splice(5, 1);
  modifiedFixture.request.changes.modified.push(modifiedSource!);
  const modifiedBadTarget = modifiedSource!.session!.targetPath;
  const modifiedCalls: LlmWikiGenerateRequest[] = [];
  const modifiedRuntime: LlmWikiBackend = {
    id: "modified-blamed",
    generationKey: "test",
    async generate(batch) {
      modifiedCalls.push(batch);
      await mkdir(batch.outputDirectory, { recursive: true });
      await cp(batch.existingOutputDirectory, batch.outputDirectory, {
        recursive: true,
      });
      const allSources = [...batch.changes.added, ...batch.changes.modified];
      for (const source of allSources) {
        const text = await readFile(
          join(batch.inputsDirectory, source.contentPath),
          "utf8",
        );
        const target =
          /target_path:\s*(\S+)/u.exec(text)?.[1] ?? "projects/product.md";
        const file = join(batch.outputDirectory, target);
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, `# Extracted\n\n${text}\n`);
      }
      if (
        allSources.some(
          (source) => source.session?.targetPath === modifiedBadTarget,
        )
      )
        throw new WikiCandidateValidationError([
          {
            code: "missing_target_page",
            page: modifiedBadTarget,
            detail: "missing modified session page",
          },
        ]);
      return { pageCount: allSources.length, unsettled: [], deferred: [] };
    },
  };
  const modifiedResult = await generateWikiCandidate(modifiedRuntime, {
    ...modifiedFixture.request,
    mode: "update",
  });
  expect(
    modifiedCalls.map(
      (c) => c.changes.added.length + c.changes.modified.length,
    ),
  ).toEqual([8, 7, 1]);
  expect(modifiedCalls[1]!.changes.modified).toEqual([]);
  expect(modifiedCalls[2]!.changes.modified.map((s) => s.assetKey)).toEqual([
    modifiedSource!.assetKey,
  ]);
  expect(modifiedResult.unsettled).toEqual([]);
  expect(modifiedResult.deferred).toEqual([]);
  expect(
    (
      await readdir(
        join(modifiedFixture.request.outputDirectory, "sessions/2026-09-29"),
      )
    ).sort(),
  ).toEqual([
    "session-1.md",
    "session-2.md",
    "session-3.md",
    "session-4.md",
    "session-6.md",
    "session-7.md",
  ]);
});

async function routedSessionFixture(count: number) {
  const root = await mkdtemp(join(tmpdir(), "wiki-init-routed-"));
  roots.push(root);
  const inputsDirectory = join(root, "inputs");
  const existingOutputDirectory = join(root, "base");
  const outputDirectory = join(root, "candidate", "openwiki");
  await mkdir(inputsDirectory);
  await mkdir(existingOutputDirectory);
  const width = Math.max(2, String(count).length);
  const added: WikiInput[] = [];
  await Promise.all(
    Array.from({ length: count }, async (_, index) => {
      const i = index + 1;
      const padded = String(i).padStart(width, "0");
      const contentPath = `source-${padded}.md`;
      const targetPath = `sessions/2026-09-29/session-${padded}.md`;
      await writeFile(
        join(inputsDirectory, contentPath),
        `---\nsource_kind: meeting\nwiki_projection:\n  target_path: ${targetPath}\n---\n# Raw conversation\nMessage ${i}.\n`,
      );
      added[index] = {
        assetKey: `source-${padded}`,
        contentPath,
        contentSha256: "0".repeat(64),
        sourceUrl: `document://doc-${padded}/versions/v-${padded}`,
        title: contentPath,
        session: {
          targetPath,
          date: "2026-09-29",
          citations: [`teamhub://documents/doc-${padded}/versions/v-${padded}`],
        },
      };
    }),
  );
  return {
    mode: "update" as const,
    generator: { tenantId: "tenant_1", agentActorId: "another_me_1" },
    generationId: "fixed-generation",
    inputsDirectory,
    existingOutputDirectory,
    outputDirectory,
    changes: { added, modified: [] as WikiInput[], removed: [] },
  } satisfies LlmWikiGenerateRequest;
}

it("falls back from targeted Session split to binary halving on rolling blame and trips systemic abort", async () => {
  const request = await routedSessionFixture(16);
  const calls: LlmWikiGenerateRequest[] = [];
  const logs: Array<{
    level: string;
    event: string;
    fields?: Record<string, unknown>;
  }> = [];
  const logSpy = vi
    .spyOn(wikiLogger(), "log")
    .mockImplementation((level, event, fields) => {
      logs.push({ level, event, fields });
    });
  const runtime: LlmWikiBackend = {
    id: "rolling-blame",
    generationKey: "test",
    async generate(batch) {
      calls.push(batch);
      const blamedTarget = batch.changes.added[0]!.session!.targetPath;
      throw new WikiCandidateValidationError([
        {
          code: "missing_target_page",
          page: blamedTarget,
          detail: "missing session page",
        },
      ]);
    },
  };
  try {
    await expect(
      generateWikiCandidate(runtime, request),
    ).rejects.toBeInstanceOf(WikiCandidateValidationError);
  } finally {
    logSpy.mockRestore();
  }
  expect(calls.map((c) => c.changes.added.length)).toEqual([
    16, 15, 8, 4, 2, 1, 1, 2, 1,
  ]);
  expect(calls.length).toBeLessThan(13);
  expect(
    logs.some(
      (entry) =>
        entry.event === "wiki_bisection_aborted" &&
        entry.fields?.reason === "systemic_failure",
    ),
  ).toBe(true);
  const deferredKeys = logs
    .filter(
      (entry) =>
        entry.event === "wiki_sources_deferred" &&
        entry.fields?.reason === "systemic_failure",
    )
    .flatMap((entry) => entry.fields?.asset_keys as string[]);
  expect([...new Set(deferredKeys)].sort()).toEqual(
    request.changes.added.map((source) => source.assetKey).sort(),
  );
  await expect(stat(request.outputDirectory)).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it("falls back to binary halving under batch-size pressure with rolling Session blame and resets after success", async () => {
  // 10 routed sessions where batches > 4 fail blaming their first session and
  // batches <= 4 succeed: 10 -> targeted 9 -> halve 5 -> 3, 2 -> 4 -> 1.
  const pressureRequest = await routedSessionFixture(10);
  const pressureCalls: LlmWikiGenerateRequest[] = [];
  const pressureInner = renderer(pressureCalls);
  const pressureRuntime: LlmWikiBackend = {
    id: "batch-size-pressure",
    generationKey: "test",
    async generate(batch) {
      const result = await pressureInner.generate(batch);
      if (batch.changes.added.length > 4) {
        const blamedTarget = batch.changes.added[0]!.session!.targetPath;
        throw new WikiCandidateValidationError([
          {
            code: "missing_target_page",
            page: blamedTarget,
            detail: "batch too large",
          },
        ]);
      }
      return result;
    },
  };
  const pressureResult = await generateWikiCandidate(
    pressureRuntime,
    pressureRequest,
  );
  expect(pressureCalls.map((c) => c.changes.added.length)).toEqual([
    10, 9, 5, 3, 2, 4, 1,
  ]);
  expect(pressureResult.unsettled).toEqual([]);
  expect(pressureResult.deferred).toEqual([]);
  expect(
    (
      await readdir(
        join(pressureRequest.outputDirectory, "sessions/2026-09-29"),
      )
    ).sort(),
  ).toHaveLength(10);

  // Verify consecutiveTargetedSplits resets on an accepted run so a later
  // isolated bad Session (session-09 inside the [7..10] half) splits directly
  // into [3, 1] instead of halving.
  const resetRequest = await routedSessionFixture(10);
  const resetCalls: LlmWikiGenerateRequest[] = [];
  const resetInner = renderer(resetCalls);
  const badTarget = "sessions/2026-09-29/session-09.md";
  const resetRuntime: LlmWikiBackend = {
    id: "batch-size-pressure-reset",
    generationKey: "test",
    async generate(batch) {
      const result = await resetInner.generate(batch);
      if (batch.changes.added.length > 4) {
        throw new WikiCandidateValidationError([
          {
            code: "missing_target_page",
            page: batch.changes.added[0]!.session!.targetPath,
            detail: "batch too large",
          },
        ]);
      }
      if (
        batch.changes.added.some(
          (source) => source.session?.targetPath === badTarget,
        )
      ) {
        throw new WikiCandidateValidationError([
          {
            code: "missing_target_page",
            page: badTarget,
            detail: "isolated bad session",
          },
        ]);
      }
      return result;
    },
  };
  const resetResult = await generateWikiCandidate(resetRuntime, resetRequest);
  expect(resetCalls.map((c) => c.changes.added.length)).toEqual([
    10, 9, 5, 3, 2, 4, 3, 1, 1,
  ]);
  expect(resetResult.unsettled).toEqual([]);
  expect(resetResult.deferred).toEqual([]);
  const resetSessions = (
    await readdir(join(resetRequest.outputDirectory, "sessions/2026-09-29"))
  ).sort();
  expect(resetSessions).toHaveLength(9);
  expect(resetSessions).not.toContain("session-09.md");
});

it("fails closed with WIKI_OPERATION_RETRYABLE on zero-progress update budget exhaustion", async () => {
  const { request } = await fixture(4);
  await mkdir(join(request.existingOutputDirectory, "topics"));
  await writeFile(
    join(request.existingOutputDirectory, "topics/earlier.md"),
    "# Earlier\n",
  );
  const calls: LlmWikiGenerateRequest[] = [];
  const failure = await generateWikiCandidate(renderer(calls, true), {
    ...request,
    mode: "update",
    budget: new ModelRunBudget(0),
  }).catch((error: unknown) => error);
  expect(calls).toHaveLength(1);
  expect(failure).toBeInstanceOf(ActorAssetError);
  expect(failure).toMatchObject({
    code: "WIKI_OPERATION_RETRYABLE",
    disposition: "retryable",
  });
  await expect(stat(request.outputDirectory)).rejects.toMatchObject({
    code: "ENOENT",
  });

  // A single isolated rejected source still republishes the base even if the
  // budget is already spent (lastSkip is set).
  const single = await fixture(2);
  single.request.changes.added.shift();
  await mkdir(join(single.request.existingOutputDirectory, "topics"));
  await writeFile(
    join(single.request.existingOutputDirectory, "topics/earlier.md"),
    "# Earlier\n",
  );
  const singleCalls: LlmWikiGenerateRequest[] = [];
  await generateWikiCandidate(rejecting(singleCalls, "source-1"), {
    ...single.request,
    mode: "update",
    budget: new ModelRunBudget(0),
  });
  expect(singleCalls).toHaveLength(1);
  expect(
    await readFile(
      join(single.request.outputDirectory, "topics/earlier.md"),
      "utf8",
    ),
  ).toBe("# Earlier\n");
});

it("throws WikiCandidateValidationError on update when retry runs exhaust with zero completed sources", async () => {
  // 514 routed sessions: targeted split (513) followed by binary halving down
  // to two leaves reaches attempt === MAX_UPDATE_RETRY_RUNS (12) before the
  // 3rd skip, so abortedReason stays undefined (not systemic_failure).
  const request = await routedSessionFixture(514);
  const calls: LlmWikiGenerateRequest[] = [];
  const logs: Array<{
    level: string;
    event: string;
    fields?: Record<string, unknown>;
  }> = [];
  const logSpy = vi
    .spyOn(wikiLogger(), "log")
    .mockImplementation((level, event, fields) => {
      logs.push({ level, event, fields });
    });
  const runtime: LlmWikiBackend = {
    id: "retry-ceiling-exhaust",
    generationKey: "test",
    async generate(batch) {
      calls.push(batch);
      const blamedTarget = batch.changes.added[0]!.session!.targetPath;
      throw new WikiCandidateValidationError([
        {
          code: "missing_target_page",
          page: blamedTarget,
          detail: "missing session page",
        },
      ]);
    },
  };
  let failure: unknown;
  try {
    failure = await generateWikiCandidate(runtime, request).catch(
      (error: unknown) => error,
    );
  } finally {
    logSpy.mockRestore();
  }
  expect(calls.map((c) => c.changes.added.length)).toEqual([
    514, 513, 257, 129, 65, 33, 17, 9, 5, 3, 2, 1, 1,
  ]);
  expect(calls).toHaveLength(1 + 12);
  expect(calls.filter((call) => call.changes.added.length === 1)).toHaveLength(
    2,
  );
  expect(logs.some((entry) => entry.event === "wiki_bisection_aborted")).toBe(
    false,
  );
  expect(
    logs.some(
      (entry) =>
        entry.event === "wiki_sources_deferred" &&
        entry.fields?.reason === "retry_runs" &&
        entry.fields?.retry_runs === 12,
    ),
  ).toBe(true);
  expect(failure).toBeInstanceOf(WikiCandidateValidationError);
  expect((failure as WikiCandidateValidationError).issues[0]?.code).toBe(
    "missing_target_page",
  );
  await expect(stat(request.outputDirectory)).rejects.toMatchObject({
    code: "ENOENT",
  });
});
