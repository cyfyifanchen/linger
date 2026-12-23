import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  queryPersonalKnowledge,
  readPersonalKnowledgeEvidence,
} from "../../src/memory/knowledge-query.js";
import { agentWorkspaceRoot, memoryFilePath } from "../../src/memory/paths.js";
import {
  collectRecordingSession,
  recordingCollection,
  recordingSourceVersion,
  renderRecordingPrivateContext,
  type RecordingCandidate,
} from "../../src/memory/recording-collector.js";
import {
  listRawSourcesForAgent,
  readRawSource,
} from "../../src/memory/search/source-store.js";
import {
  readSessionlyCheckpoint,
  sourceVersionCoversTranscript,
  writeSessionlyCheckpoint,
} from "../../src/memory/sessionly-checkpoint.js";
import { TrackingRevisionConflict } from "../../src/memory/tracking-items.js";
import { runMemoryTask } from "../../src/memory/tasks.js";
import {
  followMeetingInTrackingItems,
  runWikiSessionSources,
} from "../../src/memory/sync-runners.js";
import { isSessionTrackingCompleted } from "../../src/memory/tracking-checkpoint.js";
import type { AnotherMeSubject } from "../../src/memory/types.js";
import { SessionTriggerMonitor } from "../../src/memory/session-triggers.js";
import { SessionTriggerFixture } from "./scheduler-state-fixture.js";
import { RawDatabaseFixture } from "./raw-database-fixture.js";

const mocks = vi.hoisted(() => ({
  subjects: vi.fn(),
  recordings: vi.fn(),
  daily: vi.fn(),
  model: vi.fn(),
  tracking: vi.fn(),
}));
vi.mock("../../src/memory/tracking-items.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../src/memory/tracking-items.js")
  >()),
  updateDailyTrackingItems: mocks.tracking,
}));
vi.mock("../../src/memory/collector.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/memory/collector.js")>()),
  loadAnotherMeSubjects: mocks.subjects,
  collectDaily: mocks.daily,
}));
vi.mock("../../src/memory/recording-collector.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../src/memory/recording-collector.js")
  >()),
  loadRecordingCandidates: mocks.recordings,
}));
vi.mock("../../src/memory/llm.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/memory/llm.js")>()),
  runValidatedMemoryModelUpdate: mocks.model,
}));

const subject: AnotherMeSubject = {
  tenantId: "tenant_1",
  agentActorId: "actor_agent",
  agentManagementId: "agent_1",
  agentDisplayName: "Agent",
  representedHumanActorId: "human_1",
  representedHumanDisplayName: "Alice",
  representedHumanAccountId: "account_1",
  memorySubjectKey: "agent_1",
};
const transcript =
  "# Recording Transcript\n\n[00:00:00 - 00:00:12] The Cobalt limit is 37.5k USD.\n";
const candidate = (
  captureId = "capture_1",
  content = transcript,
): RecordingCandidate => ({
  captureId,
  tenantId: "tenant_1",
  roomId: "room_1",
  roomName: "Unrelated private chat",
  documentId: `document_${captureId}`,
  documentVersionId: `version_${captureId}`,
  sha256: createHash("sha256").update(content).digest("hex"),
  sizeBytes: Buffer.byteLength(content),
  startedAt: "2026-09-14T23:55:00+08:00",
  endedAt: "2026-09-15T00:20:00+08:00",
  readyAt: "2026-09-15T00:25:00+08:00",
  date: "2026-09-15",
  creatorId: "human_1",
  creatorName: "Alice",
  agentIsMember: false,
  humanIsMember: true,
});
let root: string;
const options = () => ({
  date: "2026-09-15",
  memoryRoot: root,
  concurrency: 1,
});
const argv = (captureId = "capture_1") => [
  "run",
  "--date",
  "2026-09-15",
  "--memory-root",
  root,
  "--memory-subject-key",
  "agent_1",
  "--recording-id",
  captureId,
];

function recordingTarget(current: RecordingCandidate) {
  return {
    tenantId: subject.tenantId,
    memorySubjectKey: subject.memorySubjectKey,
    date: current.date,
    roomId: current.roomId,
    recordingId: current.captureId,
    version: recordingSourceVersion(current),
    messageId: current.documentVersionId,
    messageCreatedAt: current.readyAt,
    lastActivityAt: current.readyAt,
    recording: { subject, candidate: current },
  };
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "memory-recording-"));
  mocks.subjects.mockResolvedValue([subject]);
  mocks.recordings.mockResolvedValue([candidate()]);
  mocks.daily.mockReset();
  mocks.tracking.mockReset().mockResolvedValue(undefined);
  vi.stubEnv("TEAMHUB_BASE_URL", "http://teamhub.test");
  vi.stubEnv("LINGER_SECRET_SEED", "test-seed-0123456789abcdef0123456789");
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(transcript)),
  );
  mocks.model.mockReset();
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

describe("independent Recording Wiki sources", () => {
  it("updates the same Capture file when its formal transcript version changes", async () => {
    await runWikiSessionSources(argv());
    const text = `${transcript}\n[00:01:00] Updated evidence.`;
    mocks.recordings.mockResolvedValue([
      { ...candidate("capture_1", text), documentVersionId: "version_revised" },
    ]);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(text)),
    );
    await runWikiSessionSources(argv());
    const staged = await fs.readFile(
      path.join(
        root,
        "agent_1/memory-state/evidence/2026-09-15/sessions/recordings/capture_1.md",
      ),
      "utf8",
    );
    expect(staged).toContain("Updated evidence.");
    expect(staged).toContain('represented_human_actor_id: "human_1"');
    expect(staged).toContain("attribution_basis: unknown_transcript_speakers");
    // The collector's synthetic transcript message belongs to the uploader;
    // it must never become speaker-author metadata in the raw transcript.
    expect(staged).not.toContain("Message metadata:");
    expect(staged).not.toContain("author_actor_id");
    expect(mocks.model).not.toHaveBeenCalled();
    const sources = await listRawSourcesForAgent(
      agentWorkspaceRoot(root, "agent_1"),
      "agent_1",
    );
    expect(sources).toHaveLength(1);
    expect(sources[0]!.sourceUri).toBe(
      "teamhub://documents/document_capture_1/versions/version_revised",
    );
    expect(
      await readRawSource(agentWorkspaceRoot(root, "agent_1"), sources[0]!),
    ).toBe(text);
  });
  it("keeps the previous collection readable until its replacement is complete", async () => {
    await runWikiSessionSources(argv());
    mocks.recordings.mockResolvedValue([
      { ...candidate(), privateContext: "Question B" },
    ]);
    const rename = fs.rename.bind(fs);
    let observed = false;
    vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (path.basename(String(to)) === "collection.json") {
        const before = await fs.readFile(to, "utf8");
        const after = await fs.readFile(from, "utf8");
        expect(JSON.parse(before).rooms).toHaveLength(1);
        expect(before).not.toContain("Question B");
        expect(JSON.parse(after).rooms).toHaveLength(1);
        expect(after).toContain("Question B");
        observed = true;
      }
      return rename(from, to);
    });
    await runWikiSessionSources(argv());
    expect(observed).toBe(true);
  });

  it("commits a complete personal summary before extracting Tracking Items and skips unchanged evidence", async () => {
    const recording = { ...candidate(), title: "Budget", outputLanguage: "en" };
    mocks.recordings.mockResolvedValue([recording]);
    const input = {
      date: recording.date,
      memorySubjectKey: "agent_1",
      roomId: recording.roomId,
      recordingId: recording.captureId,
    };
    const generate = vi.fn(async () => {
      expect(mocks.tracking).not.toHaveBeenCalled();
      expect(await readSessionlyCheckpoint(root, input)).toBeUndefined();
      return "Complete summary";
    });
    mocks.tracking.mockImplementationOnce(() =>
      readSessionlyCheckpoint(root, input),
    );
    await runWikiSessionSources(argv(), generate);
    expect(generate).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Budget",
        outputLanguage: "en",
        transcript,
        transcriptDocumentVersionId: recording.documentVersionId,
      }),
    );
    await expect(mocks.tracking.mock.results[0]?.value).resolves.toMatchObject({
      summary: { markdown: "Complete summary", rawSha256: recording.sha256 },
    });
    await runWikiSessionSources(argv(), generate);
    expect(generate).toHaveBeenCalledOnce();
    expect(mocks.tracking).toHaveBeenCalledOnce();
    mocks.recordings.mockResolvedValue([
      { ...recording, title: "Updated title" },
    ]);
    await runWikiSessionSources(argv(), generate);
    expect(generate).toHaveBeenCalledOnce();
    expect(mocks.tracking).toHaveBeenCalledOnce();
    expect(
      (await readSessionlyCheckpoint(root, input))?.summary?.markdown,
    ).toBe("Complete summary");
  });

  it("leaves an interrupted summary retryable without starting extraction", async () => {
    await expect(
      runWikiSessionSources(argv(), async () => {
        throw new Error("offline");
      }),
    ).rejects.toThrow("offline");
    expect(mocks.tracking).not.toHaveBeenCalled();
    const retry = vi.fn(async () => "Complete summary");
    await runWikiSessionSources(argv(), retry);
    expect(retry).toHaveBeenCalledOnce();
  });

  it("hands each staged meeting to Tracking Items at once, from its transcript alone", async () => {
    await runWikiSessionSources(argv());
    expect(mocks.tracking).toHaveBeenCalledExactlyOnceWith(
      "agent_1",
      "2026-09-15",
      [
        {
          path: "agent_1/evidence/2026-09-15/sessions/recordings/capture_1.md",
          content: expect.stringContaining("## Authoritative Raw Evidence"),
        },
      ],
      "meeting",
    );
    // An unchanged version is not staged, so it is not handed over again.
    await runWikiSessionSources(argv());
    expect(mocks.tracking).toHaveBeenCalledOnce();

    // The receipt is committed only after the item writes succeed.
    const stagedPath =
      "agent_1/evidence/2026-09-15/sessions/recordings/capture_1.md";
    const stagedContent = await fs.readFile(
      memoryFilePath(
        root,
        "agent_1",
        "evidence/2026-09-15/sessions/recordings/capture_1.md",
      ),
      "utf8",
    );
    await vi.waitFor(async () => {
      await expect(
        isSessionTrackingCompleted(root, "agent_1", "2026-09-15", {
          path: stagedPath,
          content: stagedContent,
        }),
      ).resolves.toBe(true);
    });
  });

  it("leaves no tracking receipt when daytime meeting tracking fails", async () => {
    mocks.tracking.mockRejectedValueOnce(new Error("model busy"));
    await expect(runWikiSessionSources(argv())).rejects.toThrow("model busy");
    const stagedContent = await fs.readFile(
      memoryFilePath(
        root,
        "agent_1",
        "evidence/2026-09-15/sessions/recordings/capture_1.md",
      ),
      "utf8",
    );
    await expect(
      isSessionTrackingCompleted(root, "agent_1", "2026-09-15", {
        path: "agent_1/evidence/2026-09-15/sessions/recordings/capture_1.md",
        content: stagedContent,
      }),
    ).resolves.toBe(false);
    await expect(runWikiSessionSources(argv())).resolves.toEqual({
      updatedSessionCount: 0,
    });
    expect(mocks.tracking).toHaveBeenCalledTimes(2);
  });

  it("refreshes a conflicting snapshot and serializes duplicate deliveries by evidence", async () => {
    const staged = {
      memorySubjectKey: "agent_1",
      path: "agent_1/evidence/2026-09-15/sessions/recordings/capture_1.md",
      content: "One meeting",
      evidenceVersion: "version_1:hash",
    };
    mocks.tracking.mockRejectedValueOnce(new TrackingRevisionConflict());
    await Promise.all([
      followMeetingInTrackingItems(root, "2026-09-15", staged),
      followMeetingInTrackingItems(root, "2026-09-15", {
        ...staged,
        content: "Late title",
      }),
    ]);
    expect(mocks.tracking).toHaveBeenCalledTimes(2);
    await followMeetingInTrackingItems(root, "2026-09-15", {
      ...staged,
      evidenceVersion: "version_1:hash:private",
    });
    expect(mocks.tracking).toHaveBeenCalledTimes(3);
  });

  it("retries failed tracking on a durable replay without regenerating the summary or replaying a success", async () => {
    const generateMeetingSummary = vi.fn(async () => "Complete summary");
    const onMeetingReady = vi.fn();
    const wikiSync = vi.fn(async () => {
      expect(onMeetingReady).toHaveBeenCalledExactlyOnceWith(
        "agent_1",
        "capture_1",
      );
      return [];
    });
    const replay = (stageOnly = false) =>
      runMemoryTask(
        root,
        {
          task: "wiki",
          memorySubjectKey: "agent_1",
          recordingId: "capture_1",
          roomId: candidate().roomId,
          date: candidate().date,
          concurrency: 1,
          resumeDownstream: true,
          stageOnly,
        },
        {
          wiki: runWikiSessionSources,
          wikiSync,
          daily: async () => ({ processedSubjectCount: 0 }),
          weekly: async () => ({ processedSubjectCount: 0 }),
        },
        undefined,
        { generateMeetingSummary, onMeetingReady },
      );
    mocks.tracking.mockRejectedValueOnce(new Error("Computer offline"));
    await replay(true);
    expect(onMeetingReady).toHaveBeenCalledOnce();
    expect(wikiSync).not.toHaveBeenCalled();
    expect(mocks.tracking).not.toHaveBeenCalled();
    await expect(replay()).rejects.toThrow("Computer offline");
    expect(wikiSync).toHaveBeenCalledOnce();
    await replay();
    await replay();
    expect(generateMeetingSummary).toHaveBeenCalledOnce();
    expect(mocks.tracking).toHaveBeenCalledTimes(2);
    mocks.recordings.mockResolvedValue([]);
    await replay();
    expect(mocks.tracking).toHaveBeenCalledTimes(2);
  });

  it("syncs a rename during Tracking Items backoff without losing or advancing the retry", async () => {
    let current = {
      ...candidate(),
      title: "Draft",
      privateContext: "Private question",
    };
    const store = new SessionTriggerFixture();
    const generate = vi.fn(async () => "Complete summary");
    const run = vi.fn(async () => {
      mocks.recordings.mockResolvedValue([current]);
      await runWikiSessionSources(argv(), generate);
    });
    const now = new Date(current.readyAt);
    const monitor = new SessionTriggerMonitor(
      root,
      store,
      run,
      async () => [recordingTarget(current)],
      () => now,
    );
    mocks.tracking.mockRejectedValueOnce(new Error("Computer offline"));
    await monitor.poll(now);
    await monitor.idle();
    const [pending] = [...store.pending.values()];
    expect(pending?.attempts).toBe(1);
    expect(pending?.target).not.toHaveProperty("recording");
    current = { ...current, title: "Final" };
    await monitor.poll(new Date(now.getTime() + 1000));
    await monitor.idle();
    expect(run).toHaveBeenCalledOnce();
    expect([...store.pending.values()]).toEqual([pending]);
    expect(
      (await readSessionlyCheckpoint(root, recordingTarget(current)))
        ?.recordingTitle,
    ).toBe("Final");
    await monitor.poll(new Date(now.getTime() + 60000));
    await monitor.idle();
    expect(store.pending.size).toBe(0);
    expect(generate).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledOnce();
    expect(mocks.tracking).toHaveBeenCalledTimes(2);
    expect(mocks.tracking.mock.calls[1]?.[2][0].content).toContain("# Final\n");
  });

  it("creates distinct files for two Captures in one Room, and skips unchanged versions", async () => {
    for (const id of ["capture_1", "capture_2"]) {
      mocks.recordings.mockResolvedValue([candidate(id)]);
      expect(await runWikiSessionSources(argv(id))).toEqual({
        updatedSessionCount: 1,
      });
    }
    expect(mocks.daily).not.toHaveBeenCalled();
    expect(mocks.model).not.toHaveBeenCalled();
    const sources = await listRawSourcesForAgent(
      agentWorkspaceRoot(root, "agent_1"),
      "agent_1",
    );
    expect(sources).toHaveLength(2);
    expect(sources.map((source) => source.anchorPath)).toEqual(
      expect.arrayContaining([
        "memory-state/evidence/2026-09-15/sessions/recordings/capture_1.md",
        "memory-state/evidence/2026-09-15/sessions/recordings/capture_2.md",
      ]),
    );
    expect(
      await readRawSource(agentWorkspaceRoot(root, "agent_1"), sources[0]!),
    ).toBe(transcript);
    expect(await runWikiSessionSources(argv("capture_2"))).toEqual({
      updatedSessionCount: 0,
    });
    expect(mocks.model).not.toHaveBeenCalled();
  });

  it("reads exact transcript evidence without requiring a graph", async () => {
    await runWikiSessionSources(argv());
    const identity = {
      tenant_id: "tenant_1",
      agent_id: "agent_1",
      agent_actor_id: "actor_agent",
      user_artifact_owner_actor_id: "human_1",
    };
    const database = new RawDatabaseFixture();
    for (const source of await listRawSourcesForAgent(
      agentWorkspaceRoot(root, "agent_1"),
      "agent_1",
    )) {
      const content = await readRawSource(
        agentWorkspaceRoot(root, "agent_1"),
        source,
      );
      if (content !== undefined) database.put(source, content);
    }
    const result = await queryPersonalKnowledge(
      root,
      {
        ...identity,
        query: "Cobalt limit source text",
      },
      { chunkSearch: database },
    );
    const match = result.items[0];
    expect(match).toBeDefined();
    const evidence = await readPersonalKnowledgeEvidence(
      root,
      {
        ...identity,
        evidence_id: match!.evidenceId,
        section_requests: [{ section_id: match!.sections[0]!.sectionId }],
      },
      { rawSourceProvider: database },
    );
    expect(
      evidence.sections.map((value) => value.content).join("\n"),
    ).toContain("37.5");
  });

  it("retains exact version-linked Raw after the recording leaves the Session graph window", async () => {
    await runWikiSessionSources(argv());
    const project = memoryFilePath(
      root,
      "agent_1",
      "knowledge/projects/cobalt.md",
    );
    await fs.mkdir(path.dirname(project), { recursive: true });
    await fs.writeFile(
      project,
      "---\ntype: Project Memory\ntitle: Cobalt\nproject_name: Cobalt\nproject_slug: cobalt\nmemory_subject_key: agent_1\nsources:\n  - resource: teamhub://documents/document_capture_1/versions/version_capture_1\n---\n# Cobalt\n\n## Project Summary\n\nActive project.\n",
    );
    await expect(
      fs.access(path.join(root, "agent_1/memory/subject-graph.json")),
    ).rejects.toThrow();
  });

  it("rejects unreadable or corrupt transcript versions without advancing checkpoint", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("bad")),
    );
    await expect(
      collectRecordingSession(options(), subject, candidate()),
    ).rejects.toThrow("integrity");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 403 })),
    );
    await expect(
      collectRecordingSession(options(), subject, candidate()),
    ).rejects.toThrow("403");
    expect(mocks.model).not.toHaveBeenCalled();
  });

  it("never treats authorization Room members as recording evidence", () => {
    expect(() =>
      recordingCollection(
        options(),
        subject,
        { ...candidate(), tenantId: "other" },
        transcript,
      ),
    ).toThrow("scope");
    expect(() =>
      recordingCollection(
        options(),
        subject,
        { ...candidate(), agentIsMember: false, humanIsMember: false },
        transcript,
      ),
    ).toThrow("scope");
    const value = recordingCollection(
      options(),
      subject,
      candidate(),
      transcript,
    );
    expect(value.recording?.captureId).toBe("capture_1");
    expect(value.rooms[0]!.messages).toHaveLength(1);
  });
});

describe("recorder's private questions and requests", () => {
  const rows = {
    recordingStartOffsetMs: 60_000,
    questions: [
      {
        kind: "answer",
        task_sent: false,
        question: "What was the budget?",
        answer: "37.5k USD",
        answered: true,
        cutoff_offset_ms: 180_000,
      },
      {
        kind: "answer",
        task_sent: false,
        question: "Who owns QA?",
        answer: "",
        answered: false,
        cutoff_offset_ms: 240_000,
      },
      {
        kind: "task",
        task_sent: true,
        question: "Draft the launch\nemail to Lena",
        answer: "",
        answered: true,
        cutoff_offset_ms: 300_000,
      },
      {
        kind: "task",
        task_sent: false,
        question: "Remind me about QA",
        answer: "",
        answered: true,
        cutoff_offset_ms: 310_000,
      },
    ],
  };

  it("renders labeled sections on recording time", () => {
    expect(renderRecordingPrivateContext(rows)).toBe(
      [
        "## Questions asked during the meeting",
        "",
        "- Q: What was the budget?",
        "  A: 37.5k USD (based on the recording up to 02:00)",
        "- Q: Who owns QA?",
        "  A (not answered): None. (based on the recording up to 03:00)",
        "",
        "## Requests the recorder gave Another Me during the meeting",
        "",
        "- [04:00] Draft the launch email to Lena (sent to Another Me)",
        "- [04:10] Remind me about QA (not sent)",
        "",
      ].join("\n"),
    );
  });

  it("omits empty sections and returns nothing without private data", () => {
    const onlyRequests = renderRecordingPrivateContext({
      ...rows,
      questions: rows.questions.filter((item) => item.kind === "task"),
    });
    expect(onlyRequests).toContain("## Requests the recorder gave Another Me");
    expect(onlyRequests).not.toContain("## Questions");
    expect(
      renderRecordingPrivateContext({
        recordingStartOffsetMs: 0,
        questions: [],
      }),
    ).toBeUndefined();
  });

  it("changes the source version only when the rendered private context changes", () => {
    const base = candidate();
    const plain = recordingSourceVersion(base);
    expect(plain).toBe(`${base.documentVersionId}:${base.sha256}`);
    const withPrivate = recordingSourceVersion({
      ...base,
      privateContext: renderRecordingPrivateContext(rows),
    });
    expect(withPrivate).toBe(
      recordingSourceVersion({
        ...base,
        privateContext: renderRecordingPrivateContext(structuredClone(rows)),
      }),
    );
    expect(withPrivate).not.toBe(plain);
    for (const changed of [
      {
        ...rows,
        questions: rows.questions.map((item, index) =>
          index === 3 ? { ...item, task_sent: true } : item,
        ),
      },
      { ...rows, questions: rows.questions.slice(1) },
    ])
      expect(
        recordingSourceVersion({
          ...base,
          privateContext: renderRecordingPrivateContext(changed),
        }),
      ).not.toBe(withPrivate);
    expect(
      sourceVersionCoversTranscript(
        withPrivate,
        base.documentVersionId,
        base.sha256,
      ),
    ).toBe(true);
    expect(
      sourceVersionCoversTranscript(plain, base.documentVersionId, base.sha256),
    ).toBe(true);
    expect(
      sourceVersionCoversTranscript(withPrivate, "version_other", base.sha256),
    ).toBe(false);
  });

  it("stages the private sections after the transcript in Session Evidence and Raw, and re-stages on change", async () => {
    const privateContext = renderRecordingPrivateContext(rows)!;
    mocks.recordings.mockResolvedValue([{ ...candidate(), privateContext }]);
    const wikiArgv = argv();
    await runWikiSessionSources(wikiArgv);
    const evidence = await fs.readFile(
      memoryFilePath(
        root,
        "agent_1",
        "evidence/2026-09-15/sessions/recordings/capture_1.md",
      ),
      "utf8",
    );
    expect(evidence).toContain(
      "resource: teamhub://documents/document_capture_1/versions/version_capture_1",
    );
    expect(evidence.indexOf("The Cobalt limit")).toBeLessThan(
      evidence.indexOf("## Questions asked during the meeting"),
    );
    const [source] = await listRawSourcesForAgent(
      agentWorkspaceRoot(root, "agent_1"),
      "agent_1",
    );
    expect(
      await readRawSource(agentWorkspaceRoot(root, "agent_1"), source!),
    ).toBe(`${transcript.trimEnd()}\n\n${privateContext}`);
    const checkpoint = await readSessionlyCheckpoint(root, {
      date: "2026-09-15",
      memorySubjectKey: "agent_1",
      roomId: "room_1",
      recordingId: "capture_1",
    });
    expect(checkpoint?.sourceVersion).toBe(
      recordingSourceVersion({ ...candidate(), privateContext }),
    );
    const fetchCalls = vi.mocked(fetch).mock.calls.length;
    await runWikiSessionSources(wikiArgv);
    expect(vi.mocked(fetch).mock.calls.length).toBe(fetchCalls);
    const updated = renderRecordingPrivateContext({ ...rows, questions: [] })!;
    mocks.recordings.mockResolvedValue([
      { ...candidate(), privateContext: updated },
    ]);
    await runWikiSessionSources(wikiArgv);
    expect(vi.mocked(fetch).mock.calls.length).toBe(fetchCalls + 1);
    const [restaged] = await listRawSourcesForAgent(
      agentWorkspaceRoot(root, "agent_1"),
      "agent_1",
    );
    expect(
      await readRawSource(agentWorkspaceRoot(root, "agent_1"), restaged!),
    ).not.toContain("## Questions asked during the meeting");
  });

  it("keeps the nightly tracking receipt on the committed evidence when a rename fails", async () => {
    const original = { ...candidate(), title: "Original" };
    mocks.recordings.mockResolvedValue([original]);
    await runWikiSessionSources(argv());
    const relative = "evidence/2026-09-15/sessions/recordings/capture_1.md";
    const evidence = memoryFilePath(root, "agent_1", relative);
    const before = await fs.readFile(evidence, "utf8");
    const tracked = async () =>
      isSessionTrackingCompleted(root, "agent_1", original.date, {
        path: `agent_1/${relative}`,
        content: await fs.readFile(evidence, "utf8"),
      });
    expect(await tracked()).toBe(true);
    const manifest = path.join(
      agentWorkspaceRoot(root, "agent_1"),
      "memory-state/raw/2026/09/15/recordings/capture_1/manifest.json",
    );
    const saved = await fs.readFile(manifest, "utf8");
    await fs.writeFile(
      manifest,
      JSON.stringify({ ...JSON.parse(saved), anchorHash: "0".repeat(64) }),
    );
    mocks.recordings.mockResolvedValue([{ ...original, title: "Final" }]);
    await expect(runWikiSessionSources(argv())).rejects.toThrow(
      "Recording source changed during title sync",
    );
    expect(await fs.readFile(evidence, "utf8")).toBe(before);
    expect(await tracked()).toBe(true);

    await fs.writeFile(manifest, saved);
    const receipt = memoryFilePath(
      root,
      "agent_1",
      "evidence/2026-09-15/sessions/.tracking/recordings/capture_1.json",
    );
    const checkpoint = (await readSessionlyCheckpoint(
      root,
      recordingTarget(original),
    ))!;
    const oldReceipt = JSON.parse(await fs.readFile(receipt, "utf8"));
    await runWikiSessionSources(argv());
    expect(await tracked()).toBe(true);
    // Restart between the evidence write and the receipt/checkpoint writes.
    delete oldReceipt.evidenceVersion;
    await fs.writeFile(receipt, JSON.stringify(oldReceipt));
    await writeSessionlyCheckpoint(root, checkpoint);
    expect(await tracked()).toBe(false);
    await runWikiSessionSources(argv());
    expect(await tracked()).toBe(true);
    expect(mocks.tracking).toHaveBeenCalledOnce();
  });

  it("recovers the first rename of an untitled legacy recording after the evidence write", async () => {
    const original = { ...candidate(), title: undefined };
    mocks.recordings.mockResolvedValue([original]);
    await runWikiSessionSources(argv());
    const relative = "evidence/2026-09-15/sessions/recordings/capture_1.md";
    const receipt = memoryFilePath(
      root,
      "agent_1",
      "evidence/2026-09-15/sessions/.tracking/recordings/capture_1.json",
    );
    const legacyReceipt = JSON.parse(await fs.readFile(receipt, "utf8"));
    delete legacyReceipt.evidenceVersion;
    await fs.writeFile(receipt, JSON.stringify(legacyReceipt));
    const saved = (await readSessionlyCheckpoint(
      root,
      recordingTarget(original),
    ))!;
    await writeSessionlyCheckpoint(root, {
      ...saved,
      recordingTitle: undefined,
    });
    const current = { ...original, title: "First real title" };
    const monitor = () =>
      new SessionTriggerMonitor(
        root,
        new SessionTriggerFixture(),
        vi.fn(),
        async () => [recordingTarget(current)],
      );
    const now = new Date(original.readyAt);
    const rename = fs.rename.bind(fs);
    const spy = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (to === receipt) throw new Error("Interrupted receipt write");
      return rename(from, to);
    });
    try {
      await monitor().poll(now);
    } finally {
      spy.mockRestore();
    }
    const content = await fs.readFile(
      memoryFilePath(root, "agent_1", relative),
      "utf8",
    );
    expect(content).toContain("# First real title");
    expect(
      (await readSessionlyCheckpoint(root, recordingTarget(current)))
        ?.recordingTitle,
    ).toBe("Recording capture_1");
    const restarted = monitor();
    const index = vi.fn();
    restarted.onRecordingTitleChanged = index;
    await restarted.poll(now);
    await restarted.poll(now);
    await restarted.idle();
    expect(
      await isSessionTrackingCompleted(root, "agent_1", original.date, {
        path: `agent_1/${relative}`,
        content,
      }),
    ).toBe(true);
    expect(index).toHaveBeenCalledOnce();
    expect(restarted.run).not.toHaveBeenCalled();
    expect(mocks.tracking).toHaveBeenCalledOnce();
  });

  it("retains backoff across a restart between checkpoint and pending version migration", async () => {
    const original = {
      ...candidate(),
      title: "Original",
      privateContext: "Question A",
    };
    const current = { ...original, title: "Final" };
    const target = recordingTarget(original);
    const store = new SessionTriggerFixture();
    const now = new Date(original.readyAt);
    const legacy = createHash("sha256")
      .update("Question A\0title:Original")
      .digest("hex")
      .slice(0, 16);
    const version = `${original.documentVersionId}:${original.sha256}:${legacy}`;
    const oldMonitor = new SessionTriggerMonitor(
      root,
      store,
      async () => {
        throw new Error("Offline");
      },
      async () => [{ ...target, version }],
      () => now,
    );
    await oldMonitor.poll(now);
    await oldMonitor.idle();
    const [pending] = [...store.pending.values()];
    expect(pending?.attempts).toBe(1);
    mocks.recordings.mockResolvedValue([original]);
    await runWikiSessionSources(argv(), undefined, () => {});
    const saved = (await readSessionlyCheckpoint(root, target))!;
    await writeSessionlyCheckpoint(root, {
      ...saved,
      recordingTitle: undefined,
      sourceVersion: version,
    });

    const run = vi.fn(async () => {});
    const restart = () =>
      new SessionTriggerMonitor(
        root,
        store,
        run,
        async () => [recordingTarget(current)],
        () => now,
      );
    vi.spyOn(store, "savePending").mockRejectedValueOnce(
      new Error("Interrupted"),
    );
    await expect(restart().poll(now)).rejects.toThrow("Interrupted");
    expect((await readSessionlyCheckpoint(root, target))?.sourceVersion).toBe(
      target.version,
    );
    const monitor = restart();
    await monitor.poll(now);
    await monitor.idle();
    expect(run).not.toHaveBeenCalled();
    expect([...store.pending.values()]).toEqual([
      { ...pending, target: { ...pending!.target, version: target.version } },
    ]);
    await monitor.poll(new Date(pending!.nextAttemptAt));
    await monitor.idle();
    expect(run).toHaveBeenCalledOnce();
    expect(store.pending.size).toBe(0);
  });

  it("syncs a late title to Evidence and Raw Search without staging the recording again", async () => {
    mocks.recordings.mockResolvedValue([candidate()]);
    const wikiArgv = argv();
    await runWikiSessionSources(wikiArgv);
    const [initialSource] = await listRawSourcesForAgent(
      agentWorkspaceRoot(root, "agent_1"),
      "agent_1",
    );
    expect(initialSource?.title).toBe("2026-09-15 Recording capture_1");

    const titled = { ...candidate(), title: "Cobalt launch review" };
    expect(recordingSourceVersion(titled)).toBe(
      recordingSourceVersion(candidate()),
    );
    expect(
      sourceVersionCoversTranscript(
        recordingSourceVersion(titled),
        titled.documentVersionId,
        titled.sha256,
      ),
    ).toBe(true);

    mocks.recordings.mockResolvedValue([titled]);
    expect(await runWikiSessionSources(wikiArgv)).toEqual({
      updatedSessionCount: 0,
    });
    expect(fetch).toHaveBeenCalledOnce();
    expect(mocks.tracking).toHaveBeenCalledOnce();
    const evidence = await fs.readFile(
      memoryFilePath(
        root,
        "agent_1",
        "evidence/2026-09-15/sessions/recordings/capture_1.md",
      ),
      "utf8",
    );
    expect(evidence).toContain('title: "Cobalt launch review"');
    expect(evidence).toContain("# Cobalt launch review\n");
    const [updatedSource] = await listRawSourcesForAgent(
      agentWorkspaceRoot(root, "agent_1"),
      "agent_1",
    );
    expect(updatedSource?.title).toBe("2026-09-15 Cobalt launch review");
    expect(updatedSource?.contentHash).toBe(initialSource!.contentHash);
    expect(
      await readRawSource(agentWorkspaceRoot(root, "agent_1"), updatedSource!),
    ).toBe(transcript);
    expect(
      await isSessionTrackingCompleted(root, "agent_1", titled.date, {
        path: "agent_1/evidence/2026-09-15/sessions/recordings/capture_1.md",
        content: evidence,
      }),
    ).toBe(true);
  });

  it("migrates a title-bearing checkpoint and syncs renames without scheduling Wiki or Tracking Items", async () => {
    const original = {
      ...candidate(),
      title: "Original",
      privateContext: "Question A",
    };
    const input = {
      date: original.date,
      memorySubjectKey: subject.memorySubjectKey,
      roomId: original.roomId,
      recordingId: original.captureId,
    };
    mocks.recordings.mockResolvedValue([original]);
    const generate = vi.fn(async () => "Saved meeting summary");
    await runWikiSessionSources(argv(), generate);
    const saved = (await readSessionlyCheckpoint(root, input))!;
    const legacy = createHash("sha256")
      .update("Question A\0title:Original")
      .digest("hex")
      .slice(0, 16);
    await writeSessionlyCheckpoint(root, {
      ...saved,
      recordingTitle: undefined,
      sourceVersion: `${original.documentVersionId}:${original.sha256}:${legacy}`,
    });
    let current: RecordingCandidate = {
      ...original,
      title: "Budget $&\nReview",
    };
    const run = vi.fn(async () => {});
    const store = new SessionTriggerFixture();
    const monitor = new SessionTriggerMonitor(root, store, run, async () => [
      recordingTarget(current),
    ]);
    const index = vi.fn();
    monitor.onRecordingTitleChanged = index;
    const now = new Date(original.readyAt);
    await monitor.poll(now);
    await monitor.poll(now);
    await monitor.idle();
    expect(index).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        title: "2026-09-15 Budget $&\nReview",
        sourceKind: "recording_transcript",
      }),
    );
    expect(await readSessionlyCheckpoint(root, input)).toMatchObject({
      sourceVersion: recordingSourceVersion(original),
      recordingTitle: current.title,
      summary: saved.summary,
    });
    current = { ...original, title: undefined };
    await monitor.poll(now);
    await monitor.idle();
    expect((await readSessionlyCheckpoint(root, input))?.recordingTitle).toBe(
      "Recording capture_1",
    );
    expect(index).toHaveBeenCalledTimes(2);
    expect(run).not.toHaveBeenCalled();
    expect(store.pending.size).toBe(0);
    expect(fetch).toHaveBeenCalledOnce();
    expect(generate).toHaveBeenCalledOnce();
    expect(mocks.tracking).toHaveBeenCalledOnce();

    // Recreate the legacy snapshot to check an edit to both inputs at upgrade.
    mocks.recordings.mockResolvedValue([original]);
    await runWikiSessionSources(argv(), generate);
    await writeSessionlyCheckpoint(root, {
      ...saved,
      recordingTitle: undefined,
      sourceVersion: `${original.documentVersionId}:${original.sha256}:${legacy}`,
    });
    current = { ...original, title: "New", privateContext: "Question B" };
    await monitor.poll(now);
    await monitor.idle();
    expect(run).toHaveBeenCalledOnce();
  });
});
