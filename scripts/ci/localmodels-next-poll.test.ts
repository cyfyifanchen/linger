import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { afterEach, describe, expect, it } from "vitest";
import YAML from "yaml";

import {
  REPO_ROOT,
  type RepoFixtureOptions,
  type SyntheticReleaseBundle,
  type SyntheticReleaseOptions,
  buildSyntheticRelease,
  createPinFixtureHarness,
} from "../test-support/localmodels-pin-fixtures.ts";
import {
  DEFAULT_NEXT_CHANNEL_URL,
  NEXT_CHANNEL_RELATIVE_PATH,
  parsePollArgs,
  pollNextChannel,
  resolveChannelUrl,
  runNextPoll,
} from "./localmodels-next-poll.mjs";
import {
  CANONICAL_RELEASE_BASE_URL,
  loadReleaseArtifacts,
  runResolve,
} from "./localmodels-pin-resolve.mjs";

const execFileAsync = promisify(execFile);
const POLL_SCRIPT = path.join(
  REPO_ROOT,
  "scripts",
  "ci",
  "localmodels-next-poll.mjs",
);
const SYNC_SCRIPT = path.join(
  REPO_ROOT,
  "scripts",
  "sync-install-stack-pin.mjs",
);
const WORKFLOW_PATH = path.join(
  REPO_ROOT,
  ".github",
  "workflows",
  "bump-localmodels-pin.yml",
);

const DEFAULT_FIXTURE_DAEMON_VERSION = "0.79.0";
const DEFAULT_FIXTURE_LINGER_VERSIONS = ["0.2.6"];
const SYNTHETIC_RESOLVE_PINNED_RC = "0.99.5rc1";
const SYNTHETIC_RESOLVE_NEXT_RC = "0.99.5rc2";
const SYNTHETIC_RESOLVE_FORMAL = "0.99.5";

const fixtureHarness = createPinFixtureHarness();

afterEach(async () => {
  await fixtureHarness.cleanup();
});

function createRepoFixture(opts: RepoFixtureOptions = {}): Promise<string> {
  return fixtureHarness.createRepoFixture({
    includeHostFiles: true,
    daemonVersion: opts.daemonVersion ?? DEFAULT_FIXTURE_DAEMON_VERSION,
    lingerVersions: opts.lingerVersions ?? DEFAULT_FIXTURE_LINGER_VERSIONS,
    ...opts,
  });
}

function buildNextChannelBundle(
  opts: SyntheticReleaseOptions,
): SyntheticReleaseBundle {
  return buildSyntheticRelease({
    channel: "next",
    ...opts,
  });
}

async function startChannelServer(
  channelBundle: SyntheticReleaseBundle,
  versionedBundles: Record<string, SyntheticReleaseBundle> = {},
): Promise<{ baseUrl: string; channelUrl: string }> {
  const { baseUrl } = await fixtureHarness.startFeedServer(versionedBundles, {
    channelBundles: { "channels/v4/next": channelBundle },
  });
  return {
    baseUrl,
    channelUrl: `${baseUrl}/${NEXT_CHANNEL_RELATIVE_PATH}`,
  };
}

describe("localmodels-next-poll version comparison and channel verification", () => {
  it("reports shouldBump=true for a strictly newer RC prerelease on v4/next", async () => {
    const root = await createRepoFixture({
      pinnedVersion: "0.2.5rc1",
      daemonVersion: "0.79.0",
      lingerVersions: ["0.2.6"],
    });
    const artifact = buildNextChannelBundle({
      version: "0.2.5rc2",
      sequence: 1051200002,
    });
    const { baseUrl } = await startChannelServer(artifact);

    const summaryPath = path.join(root, ".summary.json");
    const run = await runNextPoll(
      [
        "--json",
        "--feed-base-url",
        baseUrl,
        "--root",
        root,
        "--json-summary",
        summaryPath,
      ],
      { publicKeys: artifact.publicKeys },
    );

    expect(run.exitCode).toBe(0);
    expect(run.stderr).toBe("");
    const parsed = JSON.parse(run.stdout) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      shouldBump: true,
      reason: "newer_available",
      channel: "next",
      currentVersion: "0.2.5rc1",
      currentNpmVersion: "0.2.5-rc.1",
      candidateVersion: "0.2.5rc2",
      candidateNpmVersion: "0.2.5-rc.2",
      isPrerelease: true,
      sequence: 1051200002,
      manifestSha256: artifact.manifestSha256,
      daemonVersion: "0.79.0",
      lingerVersion: "0.2.6",
    });
    const written = JSON.parse(await readFile(summaryPath, "utf8")) as Record<
      string,
      unknown
    >;
    expect(written).toEqual(parsed);
  });

  it("reports shouldBump=true for a strictly newer staged formal release on v4/next", async () => {
    const root = await createRepoFixture({ pinnedVersion: "0.2.5rc1" });
    const artifact = buildNextChannelBundle({
      version: "0.2.5",
      sequence: 1051200010,
    });
    const { channelUrl } = await startChannelServer(artifact);

    const res = await pollNextChannel({
      root,
      channelUrl,
      publicKeys: artifact.publicKeys,
    });

    expect(res.shouldBump).toBe(true);
    expect(res.reason).toBe("newer_available");
    expect(res.isPrerelease).toBe(false);
    expect(res.currentVersion).toBe("0.2.5rc1");
    expect(res.candidateVersion).toBe("0.2.5");
    expect(res.candidateNpmVersion).toBe("0.2.5");
    expect(res.sequence).toBe(1051200010);
  });

  it("reports shouldBump=false (up_to_date) and exits 0 when v4/next equals the committed pin", async () => {
    const root = await createRepoFixture({ pinnedVersion: "0.2.5rc1" });
    const artifact = buildNextChannelBundle({ version: "0.2.5rc1" });
    const { baseUrl } = await startChannelServer(artifact);

    const jsonRun = await runNextPoll(
      ["--json", "--feed-base-url", baseUrl, "--root", root],
      { publicKeys: artifact.publicKeys },
    );
    expect(jsonRun.exitCode).toBe(0);
    expect(JSON.parse(jsonRun.stdout)).toMatchObject({
      shouldBump: false,
      reason: "up_to_date",
      currentVersion: "0.2.5rc1",
      candidateVersion: "0.2.5rc1",
      isPrerelease: true,
    });

    const textRun = await runNextPoll(
      ["--feed-base-url", baseUrl, "--root", root],
      { publicKeys: artifact.publicKeys },
    );
    expect(textRun.exitCode).toBe(0);
    expect(textRun.stdout).toContain(
      "Already up to date at 0.2.5rc1; v4/next is 0.2.5rc1 (up_to_date).",
    );
  });

  it("never downgrades when v4/next is older than the committed pin across PEP 440 orderings", async () => {
    const cases = [
      { pinned: "0.2.5rc1", candidate: "0.2.4rc8" },
      { pinned: "0.2.5", candidate: "0.2.5rc1" },
      { pinned: "0.2.5rc10", candidate: "0.2.5rc2" },
      { pinned: "0.2.5b1", candidate: "0.2.5a9" },
      { pinned: "0.2.5a1", candidate: "0.2.5.dev99" },
    ];

    for (const tc of cases) {
      const root = await createRepoFixture({ pinnedVersion: tc.pinned });
      const artifact = buildNextChannelBundle({ version: tc.candidate });
      const { baseUrl } = await startChannelServer(artifact);

      const run = await runNextPoll(
        ["--json", "--feed-base-url", baseUrl, "--root", root],
        { publicKeys: artifact.publicKeys },
      );
      expect(run.exitCode, `${tc.pinned} vs ${tc.candidate}`).toBe(0);
      expect(JSON.parse(run.stdout)).toMatchObject({
        shouldBump: false,
        reason: "not_newer",
        currentVersion: tc.pinned,
        candidateVersion: tc.candidate,
      });
    }
  });

  it("supports file: URLs and picks the highest SemVer entry from docs/changelog/releases.json", async () => {
    const root = await createRepoFixture({
      pinnedVersion: "0.2.5rc1",
      lingerVersions: ["0.2.4", "0.2.6", "0.2.5"],
    });
    const artifact = buildNextChannelBundle({
      version: "0.2.5rc2",
      minLingerVersion: "0.2.6",
    });
    const manifestDir = path.join(root, "feed", "channels", "v4", "next");
    await mkdir(manifestDir, { recursive: true });
    const manifestPath = path.join(manifestDir, "manifest.json");
    await writeFile(manifestPath, artifact.manifestBytes);
    await writeFile(`${manifestPath}.sig`, artifact.manifestSignature ?? "");

    const res = await pollNextChannel({
      root,
      channelUrl: pathToFileURL(manifestPath).href,
      publicKeys: artifact.publicKeys,
    });
    expect(res.shouldBump).toBe(true);
    expect(res.lingerVersion).toBe("0.2.6");
  });
});

describe("localmodels-next-poll fail-closed security and compatibility checks", () => {
  it("fails closed on bad signature, tampered manifest, missing .sig, wrong channel, and bad schema", async () => {
    const cases: Array<{
      name: string;
      opts: SyntheticReleaseOptions;
      errorPattern: RegExp;
    }> = [
      {
        name: "bad Ed25519 signature",
        opts: { version: "0.2.5rc2", badSignature: true },
        errorPattern: /Ed25519 signature verification failed/,
      },
      {
        name: "tampered manifest bytes after signing",
        opts: { version: "0.2.5rc2", tamperManifestBytesAfterSign: true },
        errorPattern: /Ed25519 signature verification failed/,
      },
      {
        name: "missing .sig file",
        opts: { version: "0.2.5rc2", omitSignature: true },
        errorPattern: /HTTP 404/,
      },
      {
        name: "oversized .sig payload",
        opts: { version: "0.2.5rc2", oversizedSignature: true },
        errorPattern: /signature exceeds/,
      },
      {
        name: "non-next channel claim inside manifest",
        opts: { version: "0.2.5", channel: "stable" },
        errorPattern:
          /Expected v4\/next channel manifest with channel "next", got "stable"/,
      },
      {
        name: "unsupported schema version",
        opts: { version: "0.2.5rc2", schema: 1 },
        errorPattern: /unsupported schema 1/,
      },
    ];

    const root = await createRepoFixture({ pinnedVersion: "0.2.5rc1" });
    for (const tc of cases) {
      const artifact = buildNextChannelBundle(tc.opts);
      const { baseUrl } = await startChannelServer(artifact);
      await expect(
        runNextPoll(["--json", "--feed-base-url", baseUrl, "--root", root], {
          publicKeys: artifact.publicKeys,
        }),
        tc.name,
      ).rejects.toThrow(tc.errorPattern);
    }
  });

  it("fails closed on incompatible cliContract, archiveLayout, daemon version, Linger version, and missing targets", async () => {
    const cases: Array<{
      name: string;
      fixture?: RepoFixtureOptions;
      opts: SyntheticReleaseOptions;
      errorPattern: RegExp;
    }> = [
      {
        name: "cliContract major != 4",
        opts: { version: "0.2.5rc2", cliContract: "3.0" },
        errorPattern: /Pin policy requires cliContract major 4/,
      },
      {
        name: "unsupported cliContract major 5",
        opts: { version: "0.2.5rc2", cliContract: "5.0" },
        errorPattern: /cliContract "5\.0" unsupported/,
      },
      {
        name: "unsupported archiveLayout",
        opts: { version: "0.2.5rc2", archiveLayout: "npm-package-v1" },
        errorPattern: /Pin policy requires archiveLayout "npm-package-v2"/,
      },
      {
        name: "minDaemonVersion exceeds apps/computer/package.json",
        fixture: { pinnedVersion: "0.2.5rc1", daemonVersion: "0.79.0" },
        opts: { version: "0.2.5rc2", minDaemonVersion: "0.80.0" },
        errorPattern: /Daemon 0\.79\.0 < 0\.80\.0/,
      },
      {
        name: "minLingerVersion exceeds docs/changelog/releases.json",
        fixture: { pinnedVersion: "0.2.5rc1", lingerVersions: ["0.2.6"] },
        opts: { version: "0.2.5rc2", minLingerVersion: "0.3.0" },
        errorPattern: /Linger 0\.2\.6 < 0\.3\.0/,
      },
      {
        name: "maxLingerVersion below docs/changelog/releases.json",
        fixture: { pinnedVersion: "0.2.5rc1", lingerVersions: ["0.2.6"] },
        opts: {
          version: "0.2.5rc2",
          minLingerVersion: "0.2.4",
          maxLingerVersion: "0.2.5",
        },
        errorPattern: /Linger 0\.2\.6 > 0\.2\.5/,
      },
      {
        name: "missing required desktop target win32-x64",
        opts: { version: "0.2.5rc2", omitTarget: "win32-x64" },
        errorPattern: /missing required kit target "win32-x64"/,
      },
      {
        name: "missing stack.sh target darwin-x64",
        opts: { version: "0.2.5rc2", omitTarget: "darwin-x64" },
        errorPattern: /missing required kit target "darwin-x64"/,
      },
    ];

    for (const tc of cases) {
      const root = await createRepoFixture(
        tc.fixture ?? { pinnedVersion: "0.2.5rc1" },
      );
      const artifact = buildNextChannelBundle(tc.opts);
      const { baseUrl } = await startChannelServer(artifact);
      await expect(
        runNextPoll(["--json", "--feed-base-url", baseUrl, "--root", root], {
          publicKeys: artifact.publicKeys,
        }),
        tc.name,
      ).rejects.toThrow(tc.errorPattern);
    }
  });

  it("fails closed when distribution pins disagree or host version files hold placeholders", async () => {
    const driftedRoot = await createRepoFixture({
      targetVersions: {
        "darwin-arm64": "0.2.5rc1",
        "linux-x64": "0.2.4rc8",
        "win32-x64": "0.2.5rc1",
      },
    });
    const artifact = buildNextChannelBundle({ version: "0.2.5rc2" });
    const { baseUrl } = await startChannelServer(artifact);

    await expect(
      runNextPoll(
        ["--json", "--feed-base-url", baseUrl, "--root", driftedRoot],
        { publicKeys: artifact.publicKeys },
      ),
    ).rejects.toThrow(/Inconsistent localmodelsTool\.version/);

    const placeholderDaemonRoot = await createRepoFixture({
      pinnedVersion: "0.2.5rc1",
      daemonVersion: "0.0.0",
    });
    await expect(
      runNextPoll(
        ["--json", "--feed-base-url", baseUrl, "--root", placeholderDaemonRoot],
        { publicKeys: artifact.publicKeys },
      ),
    ).rejects.toThrow(/Invalid apps\/computer\/package\.json version/);

    const placeholderLingerRoot = await createRepoFixture({
      pinnedVersion: "0.2.5rc1",
      lingerVersions: ["0.0.0"],
    });
    await expect(
      runNextPoll(
        ["--json", "--feed-base-url", baseUrl, "--root", placeholderLingerRoot],
        { publicKeys: artifact.publicKeys },
      ),
    ).rejects.toThrow(/Invalid docs\/changelog\/releases\.json entry version/);
  });

  it("refuses stable channel URLs, embedded credentials on shared feed URLs, and malformed CLI arguments", async () => {
    expect(DEFAULT_NEXT_CHANNEL_URL).toBe(
      "https://releases.heylinger.com/cli/localmodels/channels/v4/next/manifest.json",
    );
    expect(() =>
      resolveChannelUrl({
        channelUrl:
          "https://releases.heylinger.com/cli/localmodels/channels/v4/stable/manifest.json",
      }),
    ).toThrow(/Refusing stable channel URL/);
    expect(() =>
      resolveChannelUrl({
        channelUrl:
          "https://releases.heylinger.com/cli/localmodels/channels/stable/manifest.json",
      }),
    ).toThrow(/Refusing stable channel URL/);
    expect(() =>
      resolveChannelUrl({
        channelUrl: "http://example.com/channels/v4/next/manifest.json",
      }),
    ).toThrow(/Refusing non-loopback HTTP/);
    expect(() =>
      resolveChannelUrl({
        channelUrl:
          "https://releases.heylinger.com/cli/localmodels/channels/v4/next/manifest.json?foo=1",
      }),
    ).toThrow(/must not contain query or fragment/);
    expect(() =>
      resolveChannelUrl({
        channelUrl:
          "https://user:pass@releases.heylinger.com/cli/localmodels/channels/v4/next/manifest.json",
      }),
    ).toThrow(/embedded credentials/);
    await expect(
      loadReleaseArtifacts({
        version: "0.2.5",
        feedBaseUrl: "https://user:pass@releases.heylinger.com/cli/localmodels",
      }),
    ).rejects.toThrow(/embedded credentials/);
    expect(() =>
      parsePollArgs([
        "--channel-url",
        DEFAULT_NEXT_CHANNEL_URL,
        "--feed-base-url",
        CANONICAL_RELEASE_BASE_URL,
      ]),
    ).toThrow(/cannot be combined/);
  });

  it("blocks unauthorized launcher script body changes in scheduled mode (allow_script_body_changes=false)", async () => {
    const root = await createRepoFixture({
      pinnedVersion: SYNTHETIC_RESOLVE_PINNED_RC,
    });
    const beforeStackSh = await readFile(
      path.join(root, "scripts/installs/stack.sh"),
    );
    const artifact = buildNextChannelBundle({
      version: SYNTHETIC_RESOLVE_NEXT_RC,
      appendStackShBodyWithMatchingDigest:
        'echo "unexpected upstream executable change"',
    });
    const { baseUrl } = await startChannelServer(artifact, {
      [SYNTHETIC_RESOLVE_NEXT_RC]: artifact,
    });

    const poll = await pollNextChannel({
      root,
      feedBaseUrl: baseUrl,
      publicKeys: artifact.publicKeys,
    });
    expect(poll.shouldBump).toBe(true);
    expect(poll.candidateVersion).toBe(SYNTHETIC_RESOLVE_NEXT_RC);

    await expect(
      runResolve(
        [
          "--version",
          poll.candidateVersion,
          "--allow-prerelease",
          "--feed-base-url",
          baseUrl,
          "--root",
          root,
        ],
        { publicKeys: artifact.publicKeys, syncScriptPath: SYNC_SCRIPT },
      ),
    ).rejects.toThrow(/Refusing unauthenticated launcher script body changes/);

    const afterStackSh = await readFile(
      path.join(root, "scripts/installs/stack.sh"),
    );
    expect(Buffer.compare(beforeStackSh, afterStackSh)).toBe(0);
  });

  it("completes scheduled poll -> resolve flow cleanly for a staged formal release when launcher bodies match", async () => {
    const root = await createRepoFixture({
      pinnedVersion: SYNTHETIC_RESOLVE_PINNED_RC,
    });
    const artifact = buildNextChannelBundle({
      version: SYNTHETIC_RESOLVE_FORMAL,
    });
    const { baseUrl } = await startChannelServer(artifact, {
      [SYNTHETIC_RESOLVE_FORMAL]: artifact,
    });

    const poll = await pollNextChannel({
      root,
      feedBaseUrl: baseUrl,
      publicKeys: artifact.publicKeys,
    });
    expect(poll.shouldBump).toBe(true);
    expect(poll.isPrerelease).toBe(false);

    const resolved = await runResolve(
      [
        "--version",
        poll.candidateVersion,
        "--allow-prerelease",
        "--feed-base-url",
        baseUrl,
        "--root",
        root,
      ],
      { publicKeys: artifact.publicKeys, syncScriptPath: SYNC_SCRIPT },
    );
    expect(resolved.exitCode).toBe(0);
    expect(resolved.summary?.version).toBe(SYNTHETIC_RESOLVE_FORMAL);
    expect(resolved.summary?.scriptBodyChangedFiles).toEqual([]);
  });

  it("exits non-zero via CLI subprocess on verification failure and prints usage on --help", async () => {
    const { stdout: helpOut } = await execFileAsync(process.execPath, [
      POLL_SCRIPT,
      "--help",
    ]);
    expect(helpOut).toContain("localmodels-next-poll.mjs");

    const root = await createRepoFixture({ pinnedVersion: "0.2.5rc1" });
    const badArtifact = buildNextChannelBundle({
      version: "0.2.5rc2",
      badSignature: true,
    });
    const manifestDir = path.join(root, "channels", "v4", "next");
    await mkdir(manifestDir, { recursive: true });
    const manifestPath = path.join(manifestDir, "manifest.json");
    await writeFile(manifestPath, badArtifact.manifestBytes);
    await writeFile(`${manifestPath}.sig`, badArtifact.manifestSignature ?? "");

    await expect(
      execFileAsync(process.execPath, [
        POLL_SCRIPT,
        "--json",
        "--root",
        root,
        "--channel-url",
        pathToFileURL(manifestPath).href,
      ]),
    ).rejects.toMatchObject({
      code: 1,
    });
  });
});

describe("bump-localmodels-pin.yml scheduled v4/next polling assertions", () => {
  interface WorkflowStep {
    name?: string;
    id?: string;
    if?: string;
    uses?: string;
    run?: string;
    env?: Record<string, string>;
    with?: Record<string, string>;
  }
  interface ParsedWorkflow {
    on: {
      schedule?: Array<{ cron: string }>;
      workflow_dispatch?: {
        inputs?: Record<
          string,
          { type?: string; required?: boolean; default?: unknown }
        >;
      };
    };
    permissions?: Record<string, string>;
    concurrency?: {
      group?: string;
      "cancel-in-progress"?: boolean;
    };
    jobs: Record<
      string,
      { permissions?: Record<string, string>; steps?: WorkflowStep[] }
    >;
  }

  it("enforces v4/next-only cron schedule, owner-qualified PR lookups, strict guards, CodeQL env hygiene, and idempotent auto-PR reuse", async () => {
    const raw = await readFile(WORKFLOW_PATH, "utf8");
    const wf = YAML.parse(raw) as ParsedWorkflow;

    expect(raw).not.toMatch(/channels\/(?:v\d+\/)?stable/i);
    expect(raw).not.toMatch(/gh\s+pr\s+list\b[^\n]*--head/);

    const schedules = wf.on.schedule ?? [];
    expect(schedules.length).toBeGreaterThanOrEqual(1);
    const cronParts = schedules[0].cron.trim().split(/\s+/);
    expect(cronParts).toHaveLength(5);
    expect(Number(cronParts[0])).toBeGreaterThan(0);
    expect(Number(cronParts[0])).toBeLessThan(60);

    expect(wf.concurrency?.group).toBe(
      "bump-localmodels-pin-${{ inputs.base_branch || 'main' }}",
    );
    expect(wf.concurrency?.["cancel-in-progress"]).toBe(false);

    expect(wf.permissions).toEqual({});
    const job = wf.jobs.bump;
    expect(job.permissions).toEqual({
      contents: "write",
      "pull-requests": "write",
    });

    const steps = job.steps ?? [];
    for (const step of steps) {
      if (!step.run) continue;
      expect(
        step.run,
        `step "${step.name ?? step.id ?? "unnamed"}" must pass values via env, not shell interpolation`,
      ).not.toContain("${{");
    }

    const validateStep = steps.find((s) => s.id === "validate");
    expect(validateStep?.env?.EVENT_NAME).toBe("${{ github.event_name }}");
    expect(validateStep?.run).toContain('if [ "$EVENT_NAME" = "schedule" ]');
    expect(validateStep?.run).toContain('echo "allow_prerelease=true"');
    expect(validateStep?.run).toContain(
      'echo "allow_script_body_changes=false"',
    );
    expect(validateStep?.run).toContain('echo "base_branch=main"');
    expect(validateStep?.run).toContain(
      'echo "pr_branch=chore/bump-localmodels-next-auto"',
    );

    const pollStep = steps.find((s) => s.id === "poll");
    expect(pollStep?.if).toBe("steps.validate.outputs.mode == 'schedule'");
    expect(pollStep?.run).toContain(
      "node scripts/ci/localmodels-next-poll.mjs --json",
    );
    expect(pollStep?.run).toContain("Already up to date at");
    expect(pollStep?.run).toContain("GITHUB_STEP_SUMMARY");

    const resolveStep = steps.find((s) => s.id === "resolve");
    expect(resolveStep?.if).toBe(
      "steps.validate.outputs.mode == 'manual' || steps.poll.outputs.should_bump == 'true'",
    );
    expect(resolveStep?.env?.TARGET_VERSION).toBe(
      "${{ steps.validate.outputs.version || steps.poll.outputs.candidate_version }}",
    );

    const pushStep = steps.find((s) => (s.name ?? "").includes("Push branch"));
    expect(pushStep?.if).toBe(
      "steps.validate.outputs.mode == 'manual' || steps.poll.outputs.should_bump == 'true'",
    );
    expect(pushStep?.run).toContain(
      'gh api "repos/${REPO}/pulls?state=open&base=${BASE_BRANCH}&head=${REPO%%/*}:${PR_BRANCH}"',
    );
    expect(pushStep?.run).toContain(
      'gh api "repos/${REPO}/pulls?state=open&base=${BASE_BRANCH}&head=${REPO%%/*}:${manual_branch}"',
    );
    expect(pushStep?.run).toContain("d.html_url");
    expect(pushStep?.run).toContain(
      'git diff --quiet "origin/${PR_BRANCH}" -- "${pin_paths[@]}"',
    );
    expect(pushStep?.run).toContain("gh pr edit");
    expect(pushStep?.env?.GH_TOKEN).toBe(
      "${{ secrets.LINGER_PR_BOT_TOKEN || github.token }}",
    );
    expect(pushStep?.env?.HAS_PR_BOT_TOKEN).toBe(
      "${{ secrets.LINGER_PR_BOT_TOKEN != '' }}",
    );
  });
});
