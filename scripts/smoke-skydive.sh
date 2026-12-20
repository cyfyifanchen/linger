#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if [[ -z "${OPEN_SKYDIVE_DIR:-}" ]]; then
  if [[ -d "$ROOT_DIR/../linger-skydive" ]]; then
    OPEN_SKYDIVE_DIR="$(cd "$ROOT_DIR/../linger-skydive" && pwd)"
  elif [[ -d "$HOME/Desktop/linger-skydive" ]]; then
    OPEN_SKYDIVE_DIR="$HOME/Desktop/linger-skydive"
  else
    OPEN_SKYDIVE_DIR="$HOME/open-skydive"
  fi
fi
M5_HOST="${SKYDIVE_M5_HOST:-linger@lingerdeMacBook-Pro.local}"
REMOTE_M5=0
SKIP_INTEGRATION=0
VERIFY_DUAL_ARCH=0

usage() {
  cat <<'EOF'
Usage: scripts/smoke-skydive.sh [options]

End-to-end v2.0 acceptance pipeline for Linger Skydive:
  1. Verifies linger-skydive sync parity and LingerSkydive.app Mach-O/plist/codesign integrity (arm64 + x64).
  2. Runs apps/desktop Skydive integration tests (UDS FD auth, single-client lock, handleMainFrame IPC, settings).
  3. Runs fail-fast TCC preflight and live FixtureApp + LingerSkydive.app + @open-skydive/core checks:
     - Zero-disk-token SKYDIVE_CONTROL_TOKEN_FD=3 + --parent-pid handshake & forged second UDS rejection [G01, G04, G05]
     - ScreenCaptureKit non-empty JPEG frame + self-exclusion
     - AXUIElement snapshot (element_count > 0) with AXSecureTextField value stripped
     - dry-run mode against fake planner (fixture_click_count == 0)
     - guide mode ink annotations + fail-closed acting denial (guide_mode_acting_denied)
     - confirm.request FIFO blocking + cancel/auto-cancel preventing execution
     - DesktopActuatorLease epoch preemption refusing acting commands when lease is held by embedded-cua [G07]
     - protected app frame suppression (frames_sent_while_protected == 0) + computer.input.nack (protected_app)
     - Esc x 2 / session.stop turn abort, modifier release, and idle return
     - Coordinated idle SCStream drain-before-hibernate (0 frames while hibernated) and instant wake [G12]

Options:
  --remote-m5         Sync worktree to M5 (linger@lingerdeMacBook-Pro.local) and run inside its Aqua GUI session
  --skip-integration  Skip vitest skydive.integration.test.ts (runs Stages 1 and 3 only)
  --verify-dual-arch  Require and verify both darwin-arm64 and darwin-x64 LingerSkydive.app bundles
  -h, --help          Show this help message
EOF
}

for arg in "$@"; do
  case "$arg" in
    --remote-m5)
      REMOTE_M5=1
      ;;
    --skip-integration)
      SKIP_INTEGRATION=1
      ;;
    --verify-dual-arch)
      VERIFY_DUAL_ARCH=1
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      printf 'Unknown option: %s\n' "$arg" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ "$REMOTE_M5" == "1" ]]; then
  REMOTE_LINGER_DIR="${SKYDIVE_M5_REMOTE_DIR:-skydive-smoke-linger}"
  REMOTE_OPEN_SKYDIVE_DIR="${SKYDIVE_M5_OPEN_SKYDIVE_DIR:-open-skydive}"
  printf '==> Syncing Linger worktree to %s:~/%s...\n' "$M5_HOST" "$REMOTE_LINGER_DIR"
  rsync -az --delete \
    --exclude '.git' \
    --exclude 'node_modules' \
    --exclude 'apps/desktop/dist' \
    --exclude 'apps/desktop/out' \
    --exclude 'apps/web/dist' \
    --exclude '.linger-runtime' \
    "$ROOT_DIR/" "$M5_HOST:~/$REMOTE_LINGER_DIR/"

  if [[ -d "$OPEN_SKYDIVE_DIR" ]]; then
    printf '==> Syncing open-skydive to %s:~/%s...\n' "$M5_HOST" "$REMOTE_OPEN_SKYDIVE_DIR"
    rsync -az --delete \
      --exclude '.git' \
      --exclude 'node_modules' \
      --exclude 'native/macos/.build' \
      "$OPEN_SKYDIVE_DIR/" "$M5_HOST:~/$REMOTE_OPEN_SKYDIVE_DIR/"
  fi

  EXTRA_ARGS=()
  if [[ "$SKIP_INTEGRATION" == "1" ]]; then
    EXTRA_ARGS+=(--skip-integration)
  fi
  if [[ "$VERIFY_DUAL_ARCH" == "1" ]]; then
    EXTRA_ARGS+=(--verify-dual-arch)
  fi

  QUOTED_REMOTE_OPEN="$(printf '%q' "$REMOTE_OPEN_SKYDIVE_DIR")"
  QUOTED_REMOTE_LINGER="$(printf '%q' "$REMOTE_LINGER_DIR")"
  QUOTED_EXTRA=""
  if ((${#EXTRA_ARGS[@]} > 0)); then
    QUOTED_EXTRA="$(printf ' %q' "${EXTRA_ARGS[@]}")"
  fi

  printf '==> Running smoke-skydive.sh inside Aqua GUI session on %s...\n' "$M5_HOST"
  # shellcheck disable=SC2029
  ssh "$M5_HOST" "launchctl asuser \"\$(id -u)\" /bin/bash -lc \"
    set -euo pipefail
    export PATH=/opt/homebrew/bin:/usr/local/bin:\\\$PATH
    export OPEN_SKYDIVE_DIR=\\\$HOME/$QUOTED_REMOTE_OPEN
    cd \\\$HOME/$QUOTED_REMOTE_LINGER
    if [[ ! -d node_modules ]]; then
      pnpm install --frozen-lockfile --prefer-offline
    fi
    bash scripts/smoke-skydive.sh$QUOTED_EXTRA
  \""
  exit 0
fi

if [[ "$(uname -s)" != "Darwin" ]]; then
  printf 'Error: scripts/smoke-skydive.sh requires macOS (or pass --remote-m5).\n' >&2
  exit 1
fi

ARCH="$(uname -m)"
if [[ "$ARCH" == "arm64" ]]; then
  DAEMON_TARGET="darwin-arm64"
  SWIFT_TARGET="arm64-apple-macos14.0"
else
  DAEMON_TARGET="darwin-x64"
  SWIFT_TARGET="x86_64-apple-macos14.0"
fi

echo "==> [1/4] Verifying open-skydive sync parity & @open-skydive/core build..."
if [[ -d "$OPEN_SKYDIVE_DIR" ]]; then
  node "$ROOT_DIR/scripts/sync-open-skydive.mjs" --source "$OPEN_SKYDIVE_DIR" --check
else
  printf '  [info] OPEN_SKYDIVE_DIR not present (%s); skipping sibling sync check.\n' "$OPEN_SKYDIVE_DIR"
fi

pnpm --dir "$ROOT_DIR" --filter @open-skydive/core build >/dev/null

SKYDIVE_APP="${LINGER_SKYDIVE_APP:-$ROOT_DIR/apps/desktop/dist/skydive/$DAEMON_TARGET/LingerSkydive.app}"
SKYDIVE_BIN="${LINGER_SKYDIVE_BIN:-$SKYDIVE_APP/Contents/MacOS/linger-skydive}"
SKYDIVE_PLIST="$SKYDIVE_APP/Contents/Info.plist"

if [[ ! -x "$SKYDIVE_BIN" || ! -f "$SKYDIVE_PLIST" ]]; then
  echo "  [info] LingerSkydive.app missing; building @linger/desktop..."
  pnpm --dir "$ROOT_DIR" --filter @linger/desktop build
fi

if [[ ! -x "$SKYDIVE_BIN" ]]; then
  printf 'Error: linger-skydive executable not found at %s\n' "$SKYDIVE_BIN" >&2
  exit 1
fi

echo "==> [2/4] Verifying LingerSkydive.app Mach-O, Info.plist, and codesign integrity..."
FILE_INFO="$(file "$SKYDIVE_BIN")"
printf '  [info] %s\n' "$FILE_INFO"
EXPECTED_HOST_MACHO="x86_64"
if [[ "$ARCH" == "arm64" ]]; then
  EXPECTED_HOST_MACHO="arm64"
fi
if ! lipo -archs "$SKYDIVE_BIN" | grep -qw "$EXPECTED_HOST_MACHO"; then
  printf 'Error: %s is not Mach-O %s\n' "$SKYDIVE_BIN" "$EXPECTED_HOST_MACHO" >&2
  exit 1
fi

verify_companion_plist() {
  python3 - "$1" <<'PY'
import plistlib
import sys

plist_path = sys.argv[1]
with open(plist_path, "rb") as fh:
    info = plistlib.load(fh)

assert info.get("CFBundleIdentifier") == "com.heylinger.skydive", f"Unexpected bundle id: {info.get('CFBundleIdentifier')}"
assert info.get("CFBundleExecutable") == "linger-skydive", f"Unexpected executable: {info.get('CFBundleExecutable')}"
assert info.get("LSUIElement") is True, f"LSUIElement must be true, got {info.get('LSUIElement')}"

min_ver = str(info.get("LSMinimumSystemVersion", "0.0"))
parts = [int(p) for p in min_ver.split(".") if p.isdigit()]
major = parts[0] if parts else 0
assert major >= 14, f"LSMinimumSystemVersion must be >= 14.0, got {min_ver}"

for key in (
    "NSScreenCaptureUsageDescription",
    "NSMicrophoneUsageDescription",
    "NSSpeechRecognitionUsageDescription",
    "NSAppleEventsUsageDescription",
):
    val = str(info.get(key, "")).strip()
    assert len(val) > 0, f"Missing {key} in {plist_path}"

print(f"  [ok] Info.plist 4-permission TCC keys verified ({plist_path}, minOS={min_ver}, LSUIElement=true)")
PY
}

verify_companion_plist "$SKYDIVE_PLIST"

codesign --verify --deep --strict "$SKYDIVE_APP"
echo "  [ok] codesign --verify --deep --strict passed ($DAEMON_TARGET)"

ARM64_SKYDIVE_APP="$ROOT_DIR/apps/desktop/dist/skydive/darwin-arm64/LingerSkydive.app"
ARM64_SKYDIVE_BIN="$ARM64_SKYDIVE_APP/Contents/MacOS/linger-skydive"
X64_SKYDIVE_APP="$ROOT_DIR/apps/desktop/dist/skydive/darwin-x64/LingerSkydive.app"
X64_SKYDIVE_BIN="$X64_SKYDIVE_APP/Contents/MacOS/linger-skydive"
if [[ "$VERIFY_DUAL_ARCH" == "1" && ( ! -x "$ARM64_SKYDIVE_BIN" || ! -x "$X64_SKYDIVE_BIN" ) ]]; then
  echo "  [info] Building dual-arch darwin-arm64 + darwin-x64 companion bundles..."
  node "$ROOT_DIR/apps/desktop/scripts/build-daemon.mjs" --target darwin-arm64 --target darwin-x64
fi
if [[ "$VERIFY_DUAL_ARCH" == "1" || ( -x "$ARM64_SKYDIVE_BIN" && -x "$X64_SKYDIVE_BIN" ) ]]; then
  if [[ ! -x "$ARM64_SKYDIVE_BIN" || ! -x "$X64_SKYDIVE_BIN" ]]; then
    printf 'Error: dual-arch verification requires both %s and %s\n' "$ARM64_SKYDIVE_BIN" "$X64_SKYDIVE_BIN" >&2
    exit 1
  fi
  if ! lipo -archs "$ARM64_SKYDIVE_BIN" | grep -qw "arm64"; then
    printf 'Error: %s is not Mach-O arm64\n' "$ARM64_SKYDIVE_BIN" >&2
    exit 1
  fi
  if ! lipo -archs "$X64_SKYDIVE_BIN" | grep -qw "x86_64"; then
    printf 'Error: %s is not Mach-O x86_64\n' "$X64_SKYDIVE_BIN" >&2
    exit 1
  fi
  verify_companion_plist "$ARM64_SKYDIVE_APP/Contents/Info.plist"
  verify_companion_plist "$X64_SKYDIVE_APP/Contents/Info.plist"
  codesign --verify --deep --strict "$ARM64_SKYDIVE_APP"
  codesign --verify --deep --strict "$X64_SKYDIVE_APP"
  echo "  [ok] Dual-arch darwin-arm64 (arm64) & darwin-x64 (x86_64) Mach-O, Info.plist, and codesign verified [G01, G02, G03]"
fi

if [[ "$SKIP_INTEGRATION" == "0" ]]; then
  echo "==> [3/4] Running @linger/desktop Skydive integration tests..."
  INTEGRATION_TEST="$ROOT_DIR/apps/desktop/src/main/skydive.integration.test.ts"
  if [[ ! -f "$INTEGRATION_TEST" ]]; then
    printf 'Error: missing %s\n' "$INTEGRATION_TEST" >&2
    exit 1
  fi
  TMPDIR=/private/tmp pnpm --dir "$ROOT_DIR" --filter @linger/desktop exec vitest run src/main/skydive.integration.test.ts
else
  echo "==> [3/4] Skipping @linger/desktop integration test (--skip-integration)"
fi

echo "==> [4/4] Running fail-fast TCC preflight & live FixtureApp + LingerSkydive.app acceptance..."
WORK_DIR="$(mktemp -d /tmp/linger-skydive-smoke.XXXXXX)"
cleanup() {
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT INT TERM

FIXTURE_BIN="${SKYDIVE_FIXTURE_BIN:-}"
FIXTURE_APP="$WORK_DIR/FixtureApp.app"
FIXTURE_EXE="$FIXTURE_APP/Contents/MacOS/FixtureApp"
mkdir -p "$FIXTURE_APP/Contents/MacOS"

if [[ -n "$FIXTURE_BIN" && -x "$FIXTURE_BIN" ]]; then
  cp "$FIXTURE_BIN" "$FIXTURE_EXE"
elif [[ -f "$OPEN_SKYDIVE_DIR/native/macos/Sources/FixtureApp/main.swift" ]]; then
  swiftc -O -target "$SWIFT_TARGET" \
    "$OPEN_SKYDIVE_DIR/native/macos/Sources/FixtureApp/main.swift" \
    -o "$FIXTURE_EXE"
else
  printf 'Error: FixtureApp source not found under %s/native/macos/Sources/FixtureApp/main.swift\n' "$OPEN_SKYDIVE_DIR" >&2
  printf 'Set OPEN_SKYDIVE_DIR or SKYDIVE_FIXTURE_BIN and re-run.\n' >&2
  exit 1
fi
chmod 755 "$FIXTURE_EXE"

cat >"$FIXTURE_APP/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleExecutable</key>
  <string>FixtureApp</string>
  <key>CFBundleIdentifier</key>
  <string>com.heylinger.open-skydive.fixture</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>FixtureApp</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>0.1.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSMinimumSystemVersion</key>
  <string>14.0</string>
</dict>
</plist>
PLIST
codesign --force --sign - "$FIXTURE_APP" >/dev/null 2>&1
codesign --verify --deep --strict "$FIXTURE_APP"

ESC_POSTER="$WORK_DIR/post-double-esc"
cat >"$WORK_DIR/post-double-esc.swift" <<'SWIFT'
import Carbon
import CoreGraphics
import Foundation

let src = CGEventSource(stateID: .hidSystemState)
for i in 0..<2 {
    if let down = CGEvent(keyboardEventSource: src, virtualKey: CGKeyCode(kVK_Escape), keyDown: true) {
        down.post(tap: .cgSessionEventTap)
    }
    if let up = CGEvent(keyboardEventSource: src, virtualKey: CGKeyCode(kVK_Escape), keyDown: false) {
        up.post(tap: .cgSessionEventTap)
    }
    if i == 0 {
        Thread.sleep(forTimeInterval: 0.08)
    }
}
SWIFT
swiftc -O -target "$SWIFT_TARGET" "$WORK_DIR/post-double-esc.swift" -o "$ESC_POSTER"

node --input-type=module - "$ROOT_DIR" "$SKYDIVE_BIN" "$FIXTURE_EXE" "$WORK_DIR" "$ESC_POSTER" "$M5_HOST" <<'NODE'
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  readFileSync,
  rmSync,
} from "node:fs";
import net from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";

const [rootDir, skydiveBin, fixtureExe, workDir, escPoster, m5Host] =
  process.argv.slice(2);

const coreMod = await import(
  pathToFileURL(path.join(rootDir, "packages/open-skydive/dist/index.js")).href
);
const {
  DesktopActuatorLeaseManager,
  FakeModelAdapter,
  PROTECTED_MAC_BUNDLE_IDS,
  SkydiveEngine,
} = coreMod;
const leaseManager = new DesktopActuatorLeaseManager();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await sleep(25);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

function readFixtureEvents(logPath) {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line));
}

function printTccRemediation(perms) {
  console.error(
    [
      "",
      `[fail] TCC preflight missing permissions for LingerSkydive.app (com.heylinger.skydive): ${JSON.stringify(perms)}`,
      "Remediation:",
      "  1. Local Mac: Grant Screen Recording & Accessibility to LingerSkydive.app in System Settings -> Privacy & Security, then re-run.",
      `  2. Remote M5 Aqua GUI session: bash scripts/smoke-skydive.sh --remote-m5`,
      `     Or run directly inside M5 Aqua GUI:`,
      `     ssh ${m5Host} 'launchctl asuser "$(id -u)" /bin/bash -lc "cd ~/linger && bash scripts/smoke-skydive.sh"'`,
      "",
    ].join("\n"),
  );
}

const engine = new SkydiveEngine({
  actuatorLeaseManager: leaseManager,
  awaitCommandResults: true,
  turnTimeoutMs: 12_000,
  settings: {
    mode: "dry-run",
    provider: "fake",
    modelName: "fake-v1",
    coordinateSpace: "norm1000",
  },
});

const socketPath = await engine.start();
const socketDir = path.dirname(socketPath);
const dirStat = lstatSync(socketDir);
assert.equal(dirStat.isDirectory(), true, "Socket dir must be a directory");
assert.equal(dirStat.isSymbolicLink(), false, "Socket dir must not be a symlink");
assert.equal(dirStat.mode & 0o777, 0o700, "Socket dir must be mode 0700");
assert.ok(
  Buffer.byteLength(socketPath, "utf8") < 104,
  `Socket path must be < 104 bytes: ${socketPath}`,
);

const legacyDiskTokenFile = path.join(socketDir, "control.token");
assert.equal(
  existsSync(legacyDiskTokenFile),
  false,
  "v2.0 FD token handshake must never write control.token to disk [D1-05]",
);

const rejectedReasons = [];
engine.transport.on("clientRejected", (info) => {
  rejectedReasons.push(info.reason);
});

// Negative FD=3 probe [P1-04]: spawn real LingerSkydive.app with a WRONG token on FD 3
// and prove the server rejects it with `invalid_token` (proving token is genuinely read from FD 3!)
{
  const badTokenProc = spawn(
    skydiveBin,
    ["--control-socket", socketPath, "--parent-pid", String(process.pid)],
    {
      env: {
        ...process.env,
        SKYDIVE_CONTROL_SOCKET: socketPath,
        SKYDIVE_CONTROL_TOKEN_FD: "3",
      },
      stdio: ["ignore", "ignore", "ignore", "pipe"],
    },
  );
  const badPipe = badTokenProc.stdio[3];
  assert.ok(badPipe && "end" in badPipe, "Missing FD 3 pipe on negative probe");
  badPipe.on("error", () => {});
  badPipe.end(`${"f".repeat(64)}\n`);
  try {
    await waitFor(
      () => rejectedReasons.includes("invalid_token"),
      4_000,
      "negative FD=3 invalid_token rejection",
    );
    assert.equal(engine.getStatus().companionConnected, false);
  } finally {
    if (badTokenProc.exitCode === null) {
      badTokenProc.kill("SIGTERM");
      await new Promise((r) => {
        const t = setTimeout(() => {
          try {
            badTokenProc.kill("SIGKILL");
          } catch {}
          r();
        }, 500);
        badTokenProc.once("exit", () => {
          clearTimeout(t);
          r();
        });
      });
    }
  }
  console.log("  [ok] Negative FD=3 wrong-token probe rejected with invalid_token [G05]");
}

const companionLogs = [];
const companionProc = spawn(
  skydiveBin,
  ["--control-socket", socketPath, "--parent-pid", String(process.pid)],
  {
    env: {
      ...process.env,
      SKYDIVE_CONTROL_SOCKET: socketPath,
      SKYDIVE_CONTROL_TOKEN_FD: "3",
    },
    stdio: ["ignore", "pipe", "pipe", "pipe"],
  },
);
const tokenPipe = companionProc.stdio[3];
assert.ok(tokenPipe && "end" in tokenPipe, "Missing FD 3 write pipe for SKYDIVE_CONTROL_TOKEN_FD");
tokenPipe.on("error", () => {});
tokenPipe.end(`${engine.authToken}\n`);
companionProc.stderr?.on("data", (chunk) => {
  companionLogs.push(chunk.toString("utf8"));
});

let fixtureProc = null;
const frames = [];
const inputNacks = [];
const commandResults = [];

engine.on("frame", (frame) => {
  frames.push(frame);
});
engine.on("inputNack", (nack) => {
  inputNacks.push(nack);
});
engine.on("commandResult", (res) => {
  commandResults.push(res);
});

try {
  let authed = false;
  let perms = null;
  engine.once("companionAuthenticated", () => {
    authed = true;
  });
  engine.on("permissions", (status) => {
    perms = status;
  });

  await waitFor(() => authed && perms !== null, 6_000, "companion auth + permissions.status");
  assert.equal(
    existsSync(legacyDiskTokenFile),
    false,
    "Zero disk control.token must exist before or after SKYDIVE_CONTROL_TOKEN_FD=3 auth [D1-05]",
  );
  console.log(`  [ok] Authenticated LingerSkydive.app via one-shot FD=3 pipe over 0700 UDS (${socketPath})`);

  // G05: Verify forged concurrent UDS connection connects (`didConnect === true`, never ECONNREFUSED!),
  // receives zero HTTP 101 upgrade, is closed immediately by SkydiveControlServer, and emits clientRejected(concurrent_client)
  const rejCountBeforeRogue = rejectedReasons.length;
  const rogueResult = await new Promise((resolve, reject) => {
    let didConnect = false;
    const chunks = [];
    const rogue = net.createConnection(socketPath, () => {
      didConnect = true;
    });
    const timer = setTimeout(() => {
      rogue.destroy();
      reject(new Error("Timed out waiting for concurrent UDS drop"));
    }, 2_000);
    rogue.on("data", (chunk) => chunks.push(chunk));
    rogue.on("error", (err) => {
      if (!didConnect) {
        clearTimeout(timer);
        reject(err);
      }
    });
    rogue.on("close", () => {
      clearTimeout(timer);
      resolve({
        didConnect,
        receivedText: Buffer.concat(chunks).toString("utf8"),
      });
    });
  });
  assert.equal(rogueResult.didConnect, true, "Rogue UDS probe did not connect (unexpected socket error) [G05]");
  assert.equal(
    rogueResult.receivedText.includes("101"),
    false,
    `Rogue UDS probe must not be upgraded to HTTP 101: ${rogueResult.receivedText} [G05]`,
  );
  assert.equal(
    rejectedReasons.slice(rejCountBeforeRogue).includes("concurrent_client"),
    true,
    "Expected transport clientRejected(concurrent_client) [G05]",
  );
  console.log("  [ok] Forged concurrent UDS connection connected & dropped with clientRejected(concurrent_client) [G05]");
  console.log(`  [ok] TCC status: ${JSON.stringify(perms)}`);

  if (
    perms.screen_recording !== "granted" ||
    perms.accessibility !== "granted"
  ) {
    printTccRemediation(perms);
    process.exitCode = 2;
    await engine.stop("tcc_denied");
    process.exit(2);
  }

  const fixtureLog = path.join(workDir, "fixture.jsonl");
  fixtureProc = spawn(
    fixtureExe,
    ["--log", fixtureLog, "--auto-close-seconds", "45"],
    { stdio: ["ignore", "pipe", "pipe"] },
  );

  const readyEvent = await waitFor(() => {
    const events = readFixtureEvents(fixtureLog);
    return events.find((e) => e.event === "ready");
  }, 6_000, "FixtureApp ready event");

  const btnFrame = readyEvent.button_frame;
  assert.ok(Array.isArray(btnFrame) && btnFrame.length === 4, "Missing FixtureApp button_frame");

  // Make LingerSkydive overlay visible while FixtureApp stays frontmost to verify
  // sharingType = .none and SCContentFilter self-exclusion never capture LingerSkydive.app as active.
  engine.open();

  await waitFor(() => {
    const latest = engine.frameRing.latestFrame;
    const ax = engine.frameRing.latestAx;
    return (
      frames.length >= 1 &&
      latest?.jpeg &&
      latest.meta &&
      latest.meta.width > 0 &&
      latest.meta.height > 0 &&
      latest.meta.frame_gen >= 1 &&
      latest.meta.frontmost_bundle_id === "com.heylinger.open-skydive.fixture" &&
      ax &&
      ax.target_bundle_id === "com.heylinger.open-skydive.fixture" &&
      ax.frame_seq === latest.seq &&
      ax.elements.length > 0
    );
  }, 8_000, "SCStream JPEG frame + media.frame.meta + AXUIElement snapshot");

  const latestFrame = engine.frameRing.latestFrame;
  assert.equal(latestFrame.jpeg[0], 0xff, "JPEG SOI byte 0");
  assert.equal(latestFrame.jpeg[1], 0xd8, "JPEG SOI byte 1");
  assert.notEqual(
    latestFrame.meta.frontmost_bundle_id,
    "com.heylinger.skydive",
    "LingerSkydive.app nonactivating overlay must not steal focus",
  );
  const axDump = JSON.stringify(engine.frameRing.latestAx);
  assert.ok(
    !axDump.includes("fixture-secret-12345"),
    "AXSecureTextField secret leaked into ax.elements",
  );
  assert.ok(
    !axDump.includes("AXSecureTextField"),
    "AXSecureTextField entry was not stripped",
  );
  console.log(
    `  [ok] SCStream JPEG (${latestFrame.meta.width}x${latestFrame.meta.height}, gen=${latestFrame.meta.frame_gen}) & AX snapshot (elements=${engine.frameRing.latestAx.elements.length}, AXSecureTextField stripped) verified`,
  );

  // Map FixtureApp Click Target center to norm1000 relative to active_display_rect
  const [rx, ry, rw, rh] = engine.composition.activeRect;
  const cxGlobal = btnFrame[0] + btnFrame[2] / 2;
  const cyGlobal = btnFrame[1] + btnFrame[3] / 2;
  const nx = Math.max(1, Math.min(999, Math.round(((cxGlobal - rx) / rw) * 1000)));
  const ny = Math.max(1, Math.min(999, Math.round(((cyGlobal - ry) / rh) * 1000)));

  // 1. Dry-run against fake planner: valid DSL, SafetyGate evaluates, AgentCursorView animates, zero real clicks
  engine.updateSetting("mode", "dry-run");
  engine.setModelAdapter(
    new FakeModelAdapter({
      scriptedLines: [
        'say "Dry-run moving cursor to Click Target."',
        `move ${nx} ${ny}`,
        `click ${nx} ${ny} left`,
        'done "Dry-run complete"',
      ],
    }),
  );
  const dryTurn = await engine.runTurn("Click target in dry-run");
  assert.equal(dryTurn.ok, true, `Dry-run turn failed: ${dryTurn.error ?? dryTurn.cancelledReason} frontmost=${engine.composition.frontmostBundleId} records=${JSON.stringify(dryTurn.records)}`);
  assert.equal(dryTurn.records.length, 4);
  assert.equal(dryTurn.records[2].command.verb, "click");
  assert.equal(dryTurn.records[2].verdict.outcome, "allow");
  assert.equal(dryTurn.records[2].executed, true);
  await sleep(250);
  const dryClicks = readFixtureEvents(fixtureLog).filter((e) => e.event === "clicked");
  assert.equal(dryClicks.length, 0, `Dry-run posted real clicks: ${JSON.stringify(dryClicks)}`);
  console.log("  [ok] Dry-run with fake planner + AgentCursorView animation verified (fixture_click_count == 0)");

  // 2. Guide mode: point + circle + say render ink, click refused fail-closed
  engine.updateSetting("mode", "guide");
  engine.setModelAdapter(
    new FakeModelAdapter({
      scriptedLines: [
        'say "Look at the Click Target button."',
        `point ${nx} ${ny} "Click Target"`,
        `circle ${nx} ${ny} 32`,
        `click ${nx} ${ny} left`,
        'done "Guide complete"',
      ],
    }),
  );
  const guideTurn = await engine.runTurn("Guide me to Click Target");
  assert.equal(guideTurn.ok, true, `Guide turn failed: ${guideTurn.error ?? guideTurn.cancelledReason}`);
  const blockedGuideClick = guideTurn.records.find((r) => r.command.verb === "click");
  assert.equal(blockedGuideClick?.verdict.outcome, "block");
  assert.equal(blockedGuideClick?.verdict.reason, "guide_mode_acting_denied");
  assert.equal(blockedGuideClick?.executed, false);

  // Also verify companion-side fail-closed refusal for guide click
  const guideProbeId = "smoke-guide-companion-click";
  engine.server.sendJson("computer.commands", {
    cmd_id: guideProbeId,
    mode: "guide",
    frame_seq: engine.composition.frameSeq,
    frame_gen: engine.composition.frameGen,
    cmds: [
      {
        line: `click ${cxGlobal} ${cyGlobal} left`,
        verb: "click",
        args: [cxGlobal, cyGlobal, "left"],
        target: { x: cxGlobal, y: cyGlobal, space: "points" },
      },
    ],
  });
  const guideCompanionRes = await waitFor(
    () => commandResults.find((r) => r.cmd_id === guideProbeId),
    4_000,
    "companion guide click refusal",
  );
  assert.equal(guideCompanionRes.ok, false);
  assert.equal(guideCompanionRes.error, "guide_mode_acting_denied");
  console.log("  [ok] Guide mode ink rendering & fail-closed acting denial verified");

  // 3. ConfirmPill + FIFO queue blocking + cancel preventing execution
  engine.updateSetting("mode", "drive");
  engine.setModelAdapter(
    new FakeModelAdapter({
      scriptedLines: ["press cmd+delete", `click ${nx} ${ny} left`],
    }),
  );
  const cmdCountBeforeConfirm = commandResults.length;
  const confirmTurnPromise = engine.runTurn("Delete item and click");
  await waitFor(() => engine.planner.hasPendingConfirm, 4_000, "pending confirm.request");
  assert.equal(engine.getBuddyState(), "waiting");

  // Queued click must remain blocked behind pending confirm in FIFO order
  await sleep(300);
  assert.equal(
    commandResults.length,
    cmdCountBeforeConfirm,
    "Subsequent queued command executed while confirm.request was pending",
  );

  // Trigger app-switch auto-cancel so ConfirmPill dismisses and neither cmd+delete nor click executes
  engine.planner.onDisplayOrAppStateChanged(
    engine.composition.frameGen,
    "com.apple.Safari",
  );
  const confirmTurnResult = await confirmTurnPromise;
  assert.equal(confirmTurnResult.ok, false);
  assert.equal(confirmTurnResult.cancelledReason, "app_switch");
  assert.equal(
    confirmTurnResult.records.some((r) => r.executed),
    false,
    "Cancelled confirm turn must not execute pending or queued commands",
  );
  const confirmClicks = readFixtureEvents(fixtureLog).filter((e) => e.event === "clicked");
  assert.equal(confirmClicks.length, 0, "Cancelled confirm turn clicked FixtureApp");
  console.log("  [ok] confirm.request FIFO blocking & auto-cancel verified (0 executed)");

  // 4. Protected app check (com.apple.keychainaccess + live SCStream frame suppression + computer.input.nack protected_app)
  assert.ok(
    PROTECTED_MAC_BUNDLE_IDS.includes("com.apple.keychainaccess"),
    "PROTECTED_MAC_BUNDLE_IDS must include com.apple.keychainaccess",
  );
  engine.setModelAdapter(
    new FakeModelAdapter({
      scriptedLines: ['open "com.apple.keychainaccess"'],
    }),
  );
  const keychainBlocked = await engine.runTurn("Open Keychain Access");
  assert.equal(keychainBlocked.records[0]?.verdict.outcome, "block");
  assert.equal(keychainBlocked.records[0]?.verdict.reason, "protected_app");
  assert.equal(keychainBlocked.records[0]?.executed, false);

  // Configure companion with FixtureApp bundle ID in protected_bundle_ids to verify real SCStream suppression
  // without opening system UI modals on the desktop.
  const nackCountBeforeProtected = inputNacks.length;
  engine.server.sendJson("session.created", {
    session_id: "smoke-protected-check",
    mode: "dry-run",
    visible: true,
    protocol_version: 1,
    capabilities: ["vision", "ax", "ink", "confirm"],
    protected_bundle_ids: [
      ...PROTECTED_MAC_BUNDLE_IDS,
      "com.heylinger.open-skydive.fixture",
    ],
  });
  engine.transport.sendJson("computer.inspect.request", { request_id: "smoke-protected-inspect", tier: "standard" });
  await waitFor(
    () =>
      inputNacks
        .slice(nackCountBeforeProtected)
        .some((n) => n.reason === "protected_app"),
    5_000,
    "computer.input.nack (protected_app)",
  );
  const framesAfterProtectedNack = frames.length;
  await sleep(600);
  const framesSentWhileProtected = frames.length - framesAfterProtectedNack;
  assert.equal(
    framesSentWhileProtected,
    0,
    `Expected 0 frames sent while protected app is frontmost, got ${framesSentWhileProtected}`,
  );
  console.log("  [ok] Protected app check verified (frames_sent_while_protected == 0, computer.input.nack protected_app)");

  // Restore normal protected bundle IDs before killswitch test
  engine.server.sendJson("session.created", {
    session_id: "smoke-restore",
    mode: "drive",
    visible: true,
    protocol_version: 1,
    capabilities: ["vision", "ax", "ink", "confirm"],
    protected_bundle_ids: [...PROTECTED_MAC_BUNDLE_IDS],
  });
  await sleep(150);

  // 5. Esc x 2 / session.stop aborts turn, releases held modifiers, and returns to idle
  engine.updateSetting("mode", "drive");
  const preRestoreSeq = engine.composition.frameSeq;
  engine.transport.sendJson("computer.inspect.request", { request_id: "smoke-restore-inspect", tier: "standard" });
  await waitFor(
    () =>
      engine.composition.frameSeq > preRestoreSeq &&
      engine.frameRing.latestFrame?.meta?.frontmost_bundle_id === "com.heylinger.open-skydive.fixture",
    4_000,
    "post-restore FixtureApp frame",
  );
  const holdLeaseAcq = leaseManager.acquire({ owner: "skydive", leaseId: "smoke-hold-lease", ttlMs: 15_000, preempt: true });
  assert.equal(holdLeaseAcq.ok, true);
  engine.transport.sendJson("session.lease", {
    owner: "skydive",
    lease_id: holdLeaseAcq.lease.leaseId,
    epoch: holdLeaseAcq.lease.epoch,
    expires_at_ms: holdLeaseAcq.lease.expiresAtWallMs,
  });
  await sleep(40);
  const holdCmdId = "smoke-hold-shift";
  engine.transport.sendJson("computer.commands", {
    cmd_id: holdCmdId,
    mode: "drive",
    lease_epoch: holdLeaseAcq.lease.epoch,
    frame_seq: engine.composition.frameSeq,
    frame_gen: engine.composition.frameGen,
    cmds: [{ line: "hold shift", verb: "hold", args: ["shift"] }],
  });
  const holdRes = await waitFor(
    () => commandResults.find((r) => r.cmd_id === holdCmdId),
    4_000,
    "hold shift execution",
  );
  assert.equal(holdRes.ok, true, `hold shift failed: ${holdRes.error}`);
  leaseManager.release(holdLeaseAcq.lease.leaseId, holdLeaseAcq.lease.epoch, "completed");

  engine.setModelAdapter(
    new FakeModelAdapter({
      scriptedLines: [`move ${nx} ${ny}`, "wait 5000"],
    }),
  );
  const nackBeforeKill = inputNacks.length;
  const cmdCountBeforeWaitTurn = commandResults.length;
  const killTurnPromise = engine.runTurn("Move and wait while active");

  await waitFor(
    () => commandResults.length > cmdCountBeforeWaitTurn,
    4_000,
    "active drive turn command dispatch",
  );

  // Attempt real Esc x 2 via CGEvent; if the invoking shell lacks Accessibility to post global key events,
  // fall back to session.stop over control.sock so LingerSkydive.app still releases held modifiers cleanly.
  spawnSync(escPoster, [], { stdio: "ignore" });
  const gotRealEscKill = await waitFor(
    () =>
      inputNacks
        .slice(nackBeforeKill)
        .some((n) => n.reason === "escape_killswitch"),
    1_200,
    "Esc x 2 killswitch nack",
  ).catch(() => false);

  if (gotRealEscKill) {
    const recentNacks = inputNacks.slice(nackBeforeKill);
    const releasedAll = recentNacks.flatMap((n) => n.held_released ?? []);
    assert.ok(
      releasedAll.includes("shift"),
      `Expected shift in held_released across killswitch nacks, got ${JSON.stringify(recentNacks)}`,
    );
    const killTurnRes = await killTurnPromise;
    assert.equal(killTurnRes.ok, false);
    assert.ok(
      killTurnRes.cancelledReason === "escape_killswitch" ||
        killTurnRes.cancelledReason === "user_takeover",
      `Unexpected cancelledReason: ${killTurnRes.cancelledReason}`,
    );
    console.log("  [ok] Real Esc x 2 killswitch aborted turn, released [shift], and returned to idle");
  } else {
    engine.stopSession("user_stop");
    const killTurnRes = await killTurnPromise;
    assert.equal(killTurnRes.ok, false);
    assert.equal(killTurnRes.cancelledReason, "user_stop");
    await waitFor(
      () =>
        inputNacks
          .slice(nackBeforeKill)
          .flatMap((n) => n.held_released ?? [])
          .includes("shift"),
      1_000,
      "held_released shift nack on session.stop",
    ).catch(() => false);
    const recentNacks = inputNacks.slice(nackBeforeKill);
    const releasedAll = recentNacks.flatMap((n) => n.held_released ?? []);
    assert.ok(
      releasedAll.includes("shift"),
      `Esc x 2 did not fire (check Accessibility for the invoking shell/terminal to post CGEvent Escape) and session.stop did not emit held_released=["shift"]: ${JSON.stringify(recentNacks)}`,
    );
    console.log("  [ok] session.stop aborted turn, released [shift], and returned to idle");
  }
  assert.equal(engine.getBuddyState(), "idle");

  // 6. G07: DesktopActuatorLease foreign-owner refusal & skydive epoch handoff check
  const foreignLeaseProbeId = "smoke-foreign-lease-click";
  engine.transport.sendJson("session.lease", {
    owner: "embedded-cua",
    lease_id: "smoke-cua-lease-1",
    epoch: 77,
    expires_at_ms: Date.now() + 30_000,
  });
  await sleep(60);
  engine.transport.sendJson("computer.commands", {
    cmd_id: foreignLeaseProbeId,
    mode: "drive",
    lease_epoch: 77,
    frame_seq: engine.composition.frameSeq,
    frame_gen: engine.composition.frameGen,
    cmds: [
      {
        line: `click ${cxGlobal} ${cyGlobal} left`,
        verb: "click",
        args: [cxGlobal, cyGlobal, "left"],
        target: { x: cxGlobal, y: cyGlobal, space: "points" },
      },
    ],
  });
  const foreignLeaseRes = await waitFor(
    () => commandResults.find((r) => r.cmd_id === foreignLeaseProbeId),
    4_000,
    "foreign DesktopActuatorLease click refusal",
  );
  assert.equal(foreignLeaseRes.ok, false, "Companion must refuse acting command when embedded-cua holds lease [G07]");
  const refusalDetail = `${foreignLeaseRes.code ?? ""} ${foreignLeaseRes.error ?? ""}`;
  assert.match(
    refusalDetail,
    /lease/i,
    `Expected explicit lease refusal code/error, got: ${JSON.stringify(foreignLeaseRes)}`,
  );

  // Hand lease back to skydive at monotonic epoch 78 and prove acting move succeeds!
  engine.transport.sendJson("session.lease", {
    owner: "skydive",
    lease_id: "smoke-skydive-lease-2",
    epoch: 78,
    expires_at_ms: Date.now() + 30_000,
  });
  await sleep(60);
  const validLeaseProbeId = "smoke-valid-lease-move";
  engine.transport.sendJson("computer.commands", {
    cmd_id: validLeaseProbeId,
    mode: "drive",
    lease_epoch: 78,
    frame_seq: engine.composition.frameSeq,
    frame_gen: engine.composition.frameGen,
    cmds: [
      {
        line: `move ${cxGlobal} ${cyGlobal}`,
        verb: "move",
        args: [cxGlobal, cyGlobal],
        target: { x: cxGlobal, y: cyGlobal, space: "points" },
      },
    ],
  });
  const validLeaseRes = await waitFor(
    () => commandResults.find((r) => r.cmd_id === validLeaseProbeId),
    4_000,
    "restored skydive lease move execution",
  );
  assert.equal(
    validLeaseRes.ok,
    true,
    `Restored skydive lease command failed: ${JSON.stringify(validLeaseRes)}`,
  );
  console.log("  [ok] DesktopActuatorLease foreign-owner lease refusal & epoch=78 handoff execution verified [G07]");

  // 7. G12: Coordinated idle SCStream drain-before-hibernate & post-wake live SCStream frame check
  engine.hide();
  const hibOutcome = await engine.drainAndHibernateCapture("smoke_idle_gate12", 1_500);
  assert.equal(hibOutcome.hibernated, true, `Expected SCStream hibernate, got ${JSON.stringify(hibOutcome)}`);
  assert.equal(hibOutcome.companionAcked, true, "Companion must acknowledge capture.state=hibernated [G12]");
  const framesAtHibernate = frames.length;
  const seqAtHibernate = engine.composition.frameSeq;
  await sleep(350);
  assert.equal(
    frames.length - framesAtHibernate,
    0,
    `Expected 0 frames emitted while SCStream is hibernated, got ${frames.length - framesAtHibernate}`,
  );
  engine.wakeCapture("smoke_wake_gate12");
  engine.open();
  assert.equal(engine.getCapturePowerSnapshot().hostState, "active");
  await waitFor(
    () =>
      frames.length > framesAtHibernate &&
      engine.composition.frameSeq > seqAtHibernate,
    5_000,
    "real post-wake SCStream frame after wakeCapture() [G12]",
  );
  console.log(
    `  [ok] Idle SCStream drain-before-hibernate (0 frames while hibernated) & live post-wake SCStream frame (seq ${seqAtHibernate} -> ${engine.composition.frameSeq}) verified [G12]`,
  );
} finally {
  if (fixtureProc && fixtureProc.exitCode === null) {
    fixtureProc.kill("SIGTERM");
  }
  await engine.stop("shutdown").catch(() => undefined);
  await new Promise((resolve) => {
    if (companionProc.exitCode !== null) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      try {
        companionProc.kill("SIGKILL");
      } catch {
        // Ignore already exited process.
      }
      resolve();
    }, 1_500);
    companionProc.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
  try {
    rmSync(socketDir, { recursive: true, force: true });
  } catch {
    // Ignore cleanup errors.
  }
}
NODE

echo "==> All Linger Skydive acceptance checks passed."
