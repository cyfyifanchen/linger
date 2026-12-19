# Independent local installer

This app owns the headless loopback installation manager and CLI helpers used by
Desktop. It starts without Docker or product services and calls the shared
local-installation package. Do not import other apps' source or add product
business ownership.

Consume generated linger-installer contract types; edit OpenAPI source first.
Keep bootstrap/control/session capabilities out of argv, logs and diagnostics.
Only the authorized no-store login endpoint may show the user's password; redact
events, diagnostics and persisted job snapshots.
Client disconnect never cancels installation. Repeated launches reuse the manager,
instance mutations remain locked, and cancellation retains account/data/device.
Native sign-in cancellation and manager shutdown invalidate pending runtime
inspections before they can launch a login process; a newer explicit start owns
the instance's pending inspection.
A queued job is busy while its initial private files are being saved. Canceling
it prevents execution after those writes, and shutdown drains that initial save
before returning, just as it waits for an executing job. An initial input-save
failure is reported by start without interrupting shutdown's remaining cleanup;
storage failures for retained jobs still propagate.
A closed native sign-in input reports failure without stopping the installer;
retry starts a new owned login process.
A start returns the instance's running or queued job; a job that finished its
run and waits for the person (`waiting_user`, e.g. `LOCAL_MODELS_UNAVAILABLE`)
is canceled and replaced, so Try Again checks the computer again. A start that
names another choice (`setupChoice`, or BYOK for another runtime) than the
active job's is the person's latest choice: it cancels that job (stopping a
local model download chosen before, which the manager keeps running after the
desktop quits) and runs once it has ended. The start answers at once with the
new `queued` job: the earlier job may be in a step that only stops at its end
(services, account, computer), which can take minutes, so the new job waits for
it in the background and shutdown or a cancel stops it before it runs. A start
without a choice follows the active job.
An idle desktop-owned manager steps aside when the desktop relaunches the same
instance with another checkout. Every installation runs natively from the
source checkout `--source-repo` names. Start failures print their real cause
on stderr for the desktop to show.
Native sign-in sessions belong to an instance and its selected runtime. A changed
setup choice must not reuse another runtime's URL or accept a code for its process;
starting sign-in for the new runtime stops the previous runtime's pending login.
A Codex start may name its login method: `browser` (localhost callback; on
Linux it runs with `BROWSER=true` so only the caller opens the link, elsewhere
the CLI opens its own page) or `device` (device code).
Without one, macOS and Windows use the browser login, which opens its own
page, and other platforms the device code. A start with another method replaces
the running login. A failed login carries its `reason`; a timeout stays
`timed_out` after the process exits.

`--resume` (native source with `--instance`) starts an installed instance's
stopped services headless, reusing its saved choices; the desktop client runs it
after a reboot and reads the outcome from the single JSON line on stdout. The
desktop does not read its stderr (detached services could hold a pipe open), so
every `--resume` also writes its progress lines (logging repeated byte-progress
stage ticks at most once per step per stage) and outcome, timestamped,
redacted and capped at 512 KiB, to `<home>/installer/resume.log`, keeping the
previous run as `resume.1.log`; Save Diagnostics collects both. Cold
resumes on the same checkout pass `resume: true` so an already-installed runtime
is reused after one status check, runtime/foundation preparation overlaps
service startup, and inspected runtime descriptors are passed directly to
`instanceRuntime` without a second status probe; a resume onto another checkout
passes `reuseInstalledIfCompatible: true` (omitting `resume: true`) so an
already-installed runtime meeting the pinned `runtimeBaselines` is reused via
daemon probe without `harness plan/apply` while still keeping checkout
migrations sequential after runtime checks. It also restarts running
services when the instance's `user.env` no longer
matches the configuration they started with, or when `--source-repo` names
another checkout than the instance's. An instance follows a new checkout only
once its services are ready on it: until then `instance.json` keeps naming the
checkout they run from, the new checkout's migrations run only after blocking
runtime checks are ready (while degraded-tolerant local-model and BYOK recovery
starts eagerly in the background alongside `release`, `migrate`, and service
startup and is awaited before local-stack preparation), and a run that
stops earlier leaves the running services and their schema as they were. A successful
outcome's `details.source` names the checkout the services serve from, and
`details.origin` the origin they serve at, which the run moves when another
program took the web port. A local model install resolves its model directly
from `localmodels library status` (building and saving an approved plan before
downloading or loading the chosen library model; no separate Bifrost gateway or
`stack up` step is used). Only a plan the person approved is ever applied, and a
load or download failure ends `LOCAL_MODELS_RECOVERY_REQUIRED` with any upstream
library error code in `details.causeCode` (exposed on jobs as `errorCauseCode`).
When the services already run, warm resume reconciles any legacy
BYOK state (`restoreByokSource`, which returns immediately with zero
subprocesses for direct-Pi BYOK — including custom-path endpoints pointing at
`pi-home/.pi/agent` — and migrates only legacy Bifrost or non-Pi BYOK
state once), reporting any BYOK failure in `details.byokGateway` without
failing the resume. Local model startup restore is owned solely by the Go
Computer Daemon (`Library.StartStartupRestore`), so warm and cold resumes never
restore local models in TypeScript, never acquire `operation.sqlite` for stop
or resume, and never trigger a post-resume Daemon restart. Resource-choice
mismatches omit stale binding reason codes so Quick Install still triggers a
replan. Both same-version resume and version upgrades from the saved setup
choice keep `model-source.json` untouched when it was switched to
`subscription` or `byok` and leave `resume-models.json` for the Go Daemon.
A failed installation records the stage that caused it, even when native
checkout preparation and runtime setup ran in parallel. A BYOK mount failure
belongs to runtime and keeps the redacted provider error in the job.
A failed job's `errorCode` is the runtime's cause when it
has one (`RUNTIME_PLAN_REFUSED`, a harness plan refused before anything
changed, such as an unusable `SIMPLEX_PI_PATH` or a Windows runtime root too
long for Pi without long paths; `RUNTIME_ACTION_FAILED`;
`RUNTIME_EXTENSIONS_FAILED`), otherwise `INSTALL_FAILED`. With
`--external-computer`, a successful outcome carries `runtime`, the same instance runtime as
`GET /api/instances/{name}/runtime` (runtime and localmodels tool paths), so
the desktop's Computer follows them. The HTTP lookup writes one JSON line to
stderr, `{"event":"installer.runtime_lookup_timings","instance",...,"timings"}`,
whose `timings` holds `config`, `runtime`, `localModels`, `tool` and `total`
in ms; the `--resume` outcome carries the same object as
`runtimeLookupTimings` whenever the lookup ran, plus `resumeTimings`
(`path`, `probeMs`, optional `restoreByokGatewayMs` / `coldStartMs`, and
`totalMs`), and logs `Resume timings (<path>, ms): ...`
on stderr. The desktop logs `runtimeLookupTimings` (from both the HTTP lookup
stderr event and `--resume`) at info as `local_server.installer_runtime_timings`,
keyed on that event name and field shape, and logs `resumeTimings` at info as
`local_server.installer_resume_timings`. The route's response body does not
carry these timings.

A desktop-owned install uses the selected runtime descriptor to return the
paths on its live completed job and emits the same timings event. Listing jobs
and reloading saved jobs omit the runtime so a later setup reads current paths.
When the handoff fails, the job still succeeds without `runtime`, stderr gets
one `{"event":"installer.runtime_handoff_failed","instance","message"}` line,
and the desktop falls back to `GET /api/instances/{name}/runtime`.

`GET /api/instances/{name}/runtime` runs one lookup per instance at a time
(`runtime-lookup.ts`): a second request joins the running one, and a finished
answer is kept for 10 minutes, so a desktop that stopped waiting picks up the
late result on Try Again or its next launch instead of starting the lookup
over. Starting or finishing an install, or saving a runtime key, forgets it.
The runtime descriptors an install inspected answer the lookup in place of a
second status probe, as on the resume path.

`--stop` (with `--instance`, plus optional repeatable `--extra-home`,
`--requested-at`, `--skip-localmodels`, and `--daemon-state-dir`) is used by
explicit Desktop Quit, Windows replacement setup, and uninstall: it stops the
manager the desktop started for that instance (its `/api/stop` cancels a running
job), retries `INSTANCE_BUSY` briefly while stopping the instance's native
services, and unless `--skip-localmodels` is passed, delegates localmodels
teardown to `stopLocalmodelsWithDaemon` (`linger-computer-daemon localmodels
stop`, verifying any pinned kit first and retiring any legacy foundations
controller or legacy Bifrost process) without acquiring or creating
`runtime/localmodels/operation.sqlite`. When `<active home>` exists and its
`installer` directory can hold a private lock, concurrent `--stop` runs
serialize on `<active home>/installer/operation.sqlite` up to the stop deadline
so an explicit quit and a preserved older Windows uninstaller's `--stop` never
race on `withInstanceLock` (3 s); a clean, unaborted stop writes
`<active home>/installer/stop-completed.json` (recording whether local models
were included), allowing a waiting or late `--stop --requested-at <epoch-ms>`
whose target homes and localmodels requirement were already covered cleanly
after `requestedAt` to return without duplicating teardown (missing or
inaccessible lock homes fall back to unlocked teardown without writing
`stop-completed.json` so remote-only installs, remaining homes, CUA cleanup,
and uninstall still succeed). Desktop explicit Quit calls the Go Daemon directly
before terminating it and passes `--skip-localmodels` to `installer.js --stop`
so only the installation manager and native services stop in Node. It deletes
nothing, prints one JSON line with what failed, forwards `options.log` into
`stopNativeSource`, and logs durations for each stop stage. It needs nothing
beside `installer.js`, so setup can run it from a copy on an earlier release's
`Linger.exe`. A kit that is present but fails verification is a stop failure,
so the helper logs the repair
guidance, prints a JSON failure and exits nonzero without running or
downloading that tool; Windows uninstall aborts on that failure, replacement
setup reports it and proceeds, and Desktop explicit Quit logs it in
`<active home>/installer/quit-stop.log`. A missing pinned kit with no live
daemon or sidecar state has nothing to stop.

The desktop setup page's headless commands run before anything is installed
(`src/server/setup-commands.ts`), each answering in JSON lines on stdout:
`--runtime-status` reads whether Claude Code, Codex and Pi are installed and
signed in; `--prepare-runtime <runtime>` installs one into the home's managed
runtimes with progress lines; `--runtime-login <codex|claude>` (with
`--device-login` for Codex's device code) runs its sign-in against the
runtime's managed profile when it exists or the inherited terminal environment
for a host runtime. Sign-in distinguishes a missing executable, incompatible
runtime, failed probe, or missing Computer daemon from a runtime that lacks
native sign-in. Pasted codes arrive on stdin and SIGTERM stops sign-in.
`--download-local-model <id:quant>` downloads the planned model into
the model library with progress. No secret, sign-in code or password is
printed or logged. A new installation's owner is `admin@gmail.com`
(`DEFAULT_OWNER_EMAIL` from `@linger/local-installation/account`) with a
generated password; an installation that has `local-account.json` keeps it. A job's optional
`linkedRuntimes` (`codex`/`claude`, with a `codex` or `claude`
`setupChoice`) names the subscription runtimes signed in at setup that the
Computer also configures beside the default runtime.

`--inspect` checks without migrating installations. Its optional
`--inspect-target` selects the home whose disk and runtimes are checked;
`--home` still owns the inspection tool cache and state. When `--home` fails
Windows private-path validation, `--inspect` reports the `WINDOWS_PRIVATE_PATH_UNSAFE`
code on stderr and writes `{ error, refusal }` on stdout before exiting nonzero.

`--prepare-voice-tools --home <dir> --instance <name>` is the detached
background worker spawned on cold first installs without voice provider keys
(skipping legacy migration), wired explicitly by `serve` through
`createVoiceToolsBackgroundLauncher(fileURLToPath(import.meta.url))`. It
listens on stdin for `"go\n"` vs `"abort\n"`/EOF while extracting and verifying
the bundled voice tools, cancels in-flight extraction on abort/EOF, and on
`"go\n"` acquires `withInstanceLock(instance)` (waiting boundedly on
`INSTANCE_BUSY`), checks that both `postgres` and `teamhub` are running and
`livekit` is not yet running, and starts LiveKit.

Every other mode first converts an install from before the rename to Linger
(`migrateLegacyInstallation`); `--migrate` does only that and exits, for the
desktop client. An instance it could not convert never stops the
installer, and the next start tries again. Only `--migrate` reports them: a
warning naming each and why on stderr, and one JSON line
`{"skipped":[{instance,reason}]}` on stdout. Other modes stay silent, so a
warning is never taken for the reason a start failed, and refuse a skipped
instance when they open it. Fresh native installs and same-checkout cold resumes
overlap `migrate`, `services`, and `account` with `runtime` while holding
`services`/`account` completion until both branches succeed; upgrades and live
re-runs keep blocking `runtime` checks and `migrate` sequential first, then
overlap legacy foundation/gateway retirement with service startup after
`bindLiveKit()`, while degraded-tolerant local-model/BYOK recovery starts
eagerly in the background alongside `release`, `migrate`, and `services` on both
paths and is awaited before local-stack preparation (and drained on abort).

Run `make check-installer`. Never stop a user's existing stack
or global Computer to run acceptance.

## V2 Release Switching Flags

- `--switch-release <appVersion|baseline> [--services teamhub,node-services,web]`
  with `--home` and `--instance` runs headless V2 service release switching
  (`switchNativeRelease` / `restoreBaselineNativeRelease`) under the instance
  lock, printing one JSON outcome line on stdout while keeping PostgreSQL and
  LiveKit running.
- `--stop-services <teamhub,node-services,web>` with `--home` and `--instance`
  stops only the selected application services (`stopNativeReleaseServices`)
  before V2 database backup/restore while keeping PostgreSQL and LiveKit up.
- `--start-database` with `--home` and `--instance` starts only the instance's
  private PostgreSQL cluster (`startNativeDatabaseOnly`, never TeamHub,
  node-services, web, or LiveKit) during post-reboot V2 pre-commit crash
  recovery so atomic database restore can run before application services boot.
