# Repository Scripts: Repeatable local development automation

Scripts support existing build, generation, and verification entrypoints.

## Common Commands

- `pnpm vitest run --no-file-parallelism scripts/<test-file>`: run one script test.
- `pnpm dev:windows`: start the host development stack on Windows, which has
  neither `sh` nor `make`. It runs the steps `pnpm dev` orchestrates.
- `pnpm computer:release:windows`: build the Local Computer release a Windows
  checkout serves from `/install/`.
- `make check-scripts-fast`: run the fast repository script gate with bounded parallelism.
- `make check-computer-release`: build and install the real Local Computer bundle.
- `make check-scripts-heavy`: run Local Computer install, package, and release tests.
- `make check-scripts`: run both script-test layers.
- `node scripts/ci/localmodels-pin-resolve.mjs --version <version>`: Ed25519-verify a `localmodels` Schema v2 `manifest.json` + `.sig`, cross-check unsigned `release.json` and `stack.{sh,ps1}` pin headers (failing closed on launcher body changes outside `# >>> release pin` / `# >>> bootstrap targets` unless `--allow-script-body-changes` is passed), and update or check repository pins (supports `--dry-run`, `--check`, `--allow-prerelease`, `--allow-script-body-changes`, `--linger-version`, `--daemon-version`, `--manifest-only`, `--write-manifest-dir`, `--apply-distributions`, `--apply-manifest`, `--sig`, `--expected-manifest-sha256`, `--expected-version`, `--feed-base-url`, `--root`, and `--json-summary`).
- `node scripts/ci/localmodels-next-poll.mjs --json`: Ed25519-verify `channels/v4/next/manifest.json` + `.sig` (never `stable`), validate daemon and Linger host compatibility plus distribution-pin consistency, and report via PEP 440 ordering whether a strictly newer release is available for scheduled `.github/workflows/bump-localmodels-pin.yml` runs (supports `--channel-url`, `--feed-base-url`, `--root`, `--daemon-version`, `--linger-version`, `--json`, and `--json-summary`).

## Structure

- Keep automation in small Bash or TypeScript modules with colocated tests.
- Script telemetry must be structured, bounded, and free of credentials or business payloads.
- Write transient logs and PIDs under `.linger-runtime/`.

## Important Conventions

- Scripts must be idempotent and safe to rerun.
- Build Local Computer Linux and macOS archives on a Unix host so the tar
  entries retain executable modes. On Windows, pass `--targets win32-x64`
  or `--targets win32-arm64` to `prepare-local-computer-release.mjs`.
- The PowerShell installer loads its built-in cmdlets from the current shell
  so it works when launched by either Windows PowerShell 5.1 or PowerShell 7.
- `check-scripts-fast` runs fast-lane files that reference `child_process`
  under `SCRIPT_TEST_PROCESS_TIMEOUT_MS`; pure files keep the 5s Vitest default.
  New process-spawning tests need no per-test timeout for the shared Runner.
- Do not introduce workflow gates when existing lint, typecheck, tests, or generation checks suffice.
- Never store secrets, generated database dumps, or long-lived state here.
- During ordinary `scripts/**` iteration, run the focused test and then
  `make check-scripts-fast`. Changes to the Local Computer installer,
  uninstaller, installer fixtures, bundle or manifest generation, signatures,
  or release images must also run `make check-scripts-heavy` locally.
- Before delivery, run `make check BASE=<target-branch>`, which runs the
  fast checks the change selects through `scripts/check-plan.mjs`. Do not replace installer security failures,
  the complete install path, signature or rollback checks, or release
  integrity with pure unit coverage unless equivalent end-to-end coverage is
  identified and documented.
- Installer tests may share only immutable source artifacts. Every concurrent
  case must keep a private HOME, install root, state directory, and invocation
  log; cleanup runs only after all concurrent cases settle. Use
  `SCRIPT_TEST_INSTALLER_CONCURRENCY=1` when diagnosing a concurrency-sensitive
  failure. Do not add automatic retries.
- Verify dependency-scope changes from a checkout without existing node_modules.
- `SCRIPT_ISOLATED_PROCESS_TESTS` uses two workers and `SCRIPT_FAST_PROCESS_TESTS`
  one by default. New process tests must use private temp directories and
  `listen(0)` ports, never shared paths, fixed ports or global Git config.
  Audit private filesystem/process/port ownership before adding a process
  suite, and compare the new suite with one and two workers.
- `SCRIPT_TEST_PROCESS_TIMEOUT_MS` controls only the Vitest harness budget for
  process tests that create real Git, pnpm, apt, or process-tree fixtures. It is
  not a product deadline and must not replace their internal timeout and
  cleanup assertions.
