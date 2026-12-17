package localmodels

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func buildSignedDesktopAppManifestForKit(
	t *testing.T,
	priv ed25519.PrivateKey,
	appVersion string,
	channel string,
	minShellVersion string,
	kit builtTestV2Kit,
	extraKitFields map[string]any,
) ([]byte, string) {
	return buildSignedDesktopAppManifestForKitWithNotes(t, priv, appVersion, channel, minShellVersion, "", kit, extraKitFields)
}

func buildSignedDesktopAppManifestForKitWithNotes(
	t *testing.T,
	priv ed25519.PrivateKey,
	appVersion string,
	channel string,
	minShellVersion string,
	releaseNotesURL string,
	kit builtTestV2Kit,
	extraKitFields map[string]any,
) ([]byte, string) {
	t.Helper()
	target := CurrentKitTarget()
	lmTarget := map[string]any{
		"artifactId":     "localmodels-" + target + "-" + kit.sha256[:12],
		"format":         "tar.gz",
		"url":            "https://releases.heylinger.com/cli/localmodels/" + kit.version + "/" + target + ".tgz",
		"mirrors":        []string{"https://cdn.example.com/localmodels/" + target + ".tgz"},
		"sha256":         kit.sha256,
		"size":           kit.bytes,
		"version":        kit.version,
		"sourceCommit":   kit.commit,
		"manifestSha256": kit.manifestSHA256,
		"cliContract":    "4.0",
	}
	for k, v := range extraKitFields {
		lmTarget[k] = v
	}
	pyTarget := map[string]any{
		"artifactId":     "localmodels-python-" + target + "-" + kit.runtime.sha256[:12],
		"format":         "tar.gz",
		"url":            "https://releases.heylinger.com/cli/localmodels-python/" + kit.runtime.version + "/" + target + ".tgz",
		"sha256":         kit.runtime.sha256,
		"size":           kit.runtime.bytes,
		"package":        kit.runtime.pkg,
		"version":        kit.runtime.version,
		"manifestSha256": kit.runtime.manifestSHA256,
		"python":         kit.runtime.pythonRel,
	}
	doc := map[string]any{
		"schema":      3,
		"appVersion":  appVersion,
		"channel":     channel,
		"publishedAt": "2026-12-17T00:00:00Z",
		"compat": map[string]any{
			"minShellVersion":   minShellVersion,
			"minNativeDepsHash": "sha256:" + strings.Repeat("a", 64),
			"dbSchemaVersion":   1,
			"rollbackSafe":      true,
		},
		"bundles": map[string]any{
			"localmodels": map[string]any{
				"arch":             "per-target",
				"originAppVersion": appVersion,
				"inputHash":        strings.Repeat("b", 64),
				"version":          kit.version,
				"cliContract":      "4.0",
				"targets":          map[string]any{target: lmTarget},
			},
			"localmodels-python": map[string]any{
				"arch":             "per-target",
				"originAppVersion": appVersion,
				"inputHash":        strings.Repeat("c", 64),
				"targets":          map[string]any{target: pyTarget},
			},
		},
	}
	if releaseNotesURL != "" {
		doc["releaseNotesUrl"] = releaseNotesURL
	}
	raw, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	sig := base64.StdEncoding.EncodeToString(ed25519.Sign(priv, raw))
	return raw, sig
}

func TestVerifyDesktopAppManifestLocalmodelsAndActiveKitResolution(t *testing.T) {
	// Ensure pinned production Desktop public key parses cleanly.
	if pub := ProductionDesktopUpdatePublicKey(); len(pub) != ed25519.PublicKeySize {
		t.Fatalf("unexpected production desktop key size: %d", len(pub))
	}

	priv := ed25519.NewKeyFromSeed(bytes.Repeat([]byte{0x41}, ed25519.SeedSize))
	pub := priv.Public().(ed25519.PublicKey)

	rt := buildRunnableV2RuntimeArchive(t, "3.12.16", fakeKitPythonConfig{ToolVersion: "0.2.0-dev.1"})
	kit := buildRunnableV2ThinKitArchive(t, "0.2.0.dev1", strings.Repeat("d", 40), rt, fakeKitPythonConfig{ToolVersion: "0.2.0.dev1"})

	raw, sig := buildSignedDesktopAppManifestForKit(t, priv, "0.3.0-canary.1", "canary", "0.2.5", kit, nil)

	manifest, targetKit, appVer, err := VerifyDesktopAppManifestLocalmodels(raw, sig, VerifyKitManifestOptions{
		DesktopPublicKey: pub,
		LingerVersion:    "0.3.0-canary.1",
	})
	if err != nil {
		t.Fatalf("VerifyDesktopAppManifestLocalmodels failed: %v", err)
	}
	if appVer != "0.3.0-canary.1" || manifest.Version != "0.2.0.dev1" || targetKit.SHA256 != kit.sha256 {
		t.Fatalf("unexpected verified result: appVer=%q manifest=%+v targetKit=%+v", appVer, manifest, targetKit)
	}
	if targetKit.PythonRuntime == nil || targetKit.PythonRuntime.SHA256 != rt.sha256 {
		t.Fatalf("expected paired pythonRuntime, got %+v", targetKit.PythonRuntime)
	}

	// Tampered manifest must fail closed with invalid_signature.
	tampered := bytes.Replace(raw, []byte("0.3.0-canary.1"), []byte("0.3.0-canary.2"), 1)
	if _, _, _, err := VerifyDesktopAppManifestLocalmodels(tampered, sig, VerifyKitManifestOptions{DesktopPublicKey: pub}); err == nil {
		t.Fatal("expected tampered app manifest to fail verification")
	}

	// Incompatible minShellVersion must return a compatibility error.
	if _, _, _, err := VerifyDesktopAppManifestLocalmodels(raw, sig, VerifyKitManifestOptions{
		DesktopPublicKey: pub,
		LingerVersion:    "0.2.0",
	}); !IsCompatibilityError(err) {
		t.Fatalf("expected compatibility error for old Linger version, got %v", err)
	}

	// Unpack and write active.json with manifestKind="app-v3" and verify cold-start resolution.
	toolsRoot := filepath.Join(t.TempDir(), "tools", "localmodels")
	rtPath := filepath.Join(t.TempDir(), "rt.tgz")
	kitPath := filepath.Join(t.TempDir(), "kit.tgz")
	if err := os.WriteFile(rtPath, rt.archiveBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(kitPath, kit.archiveBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	pyExec, err := unpackAndVerifyRuntimeArchive(context.Background(), rtPath, toolsRoot, CurrentKitTarget(), *targetKit.PythonRuntime)
	if err != nil {
		t.Fatalf("unpack runtime: %v", err)
	}
	unpacked, err := unpackAndVerifyKitArchive(context.Background(), kitPath, toolsRoot, CurrentKitTarget(), targetKit, pyExec)
	if err != nil {
		t.Fatalf("unpack kit: %v", err)
	}
	rec := ActiveKitRecord{
		Schema:       ActiveKitRecordSchema,
		ManifestKind: ActiveKitManifestKindAppV3,
		ManifestRaw:  string(raw),
		Signature:    sig,
		Target:       CurrentKitTarget(),
		KitDir:       unpacked.KitDir,
		UpdatedAt:    time.Now().UTC().Format(time.RFC3339),
	}
	if err := WriteActiveKitRecord(toolsRoot, rec); err != nil {
		t.Fatalf("WriteActiveKitRecord: %v", err)
	}

	// Missing LingerVersion fails closed without retiring app-v3 active.json.
	missingLinger := ResolveEffectiveKit(toolsRoot, &Tool{
		Python:          filepath.Join(toolsRoot, strings.Repeat("1", 64), "python"),
		ModuleDirectory: filepath.Join(toolsRoot, strings.Repeat("1", 64), "modules"),
	}, ResolveEffectiveKitOptions{
		VerifyKitManifestOptions: VerifyKitManifestOptions{
			DesktopPublicKey: pub,
		},
		BundledVersion: "0.1.5",
		RetireStale:    true,
	})
	if missingLinger.Origin != KitOriginBundled || missingLinger.RetiredStale || missingLinger.Reason != "active_incompatible" {
		t.Fatalf("expected missing LingerVersion to fail closed without retiring app-v3 active.json, got %+v", missingLinger)
	}
	if _, statErr := os.Stat(ActiveKitFilePath(toolsRoot)); statErr != nil {
		t.Fatalf("expected app-v3 active.json to remain on disk when LingerVersion is missing: %v", statErr)
	}

	// Even when bundled baseline is stable (0.1.5), a signed canary app-v3
	// active.json (0.2.0.dev1) must stay active instead of being rejected by
	// legacy v2 channel rules.
	res := ResolveEffectiveKit(toolsRoot, &Tool{
		Python:          filepath.Join(toolsRoot, strings.Repeat("1", 64), "python"),
		ModuleDirectory: filepath.Join(toolsRoot, strings.Repeat("1", 64), "modules"),
	}, ResolveEffectiveKitOptions{
		VerifyKitManifestOptions: VerifyKitManifestOptions{
			DesktopPublicKey: pub,
			LingerVersion:    "0.3.0-canary.1",
		},
		BundledVersion: "0.1.5",
		RetireStale:    true,
	})
	if res.Origin != KitOriginActive || res.Active == nil || res.Active.Manifest.Version != "0.2.0.dev1" {
		t.Fatalf("expected active app-v3 kit to win over older stable bundled baseline, got %+v", res)
	}

	// When a newer Shell bundles 0.2.0, ResolveEffectiveKit retires the older active.json.
	overtaken := ResolveEffectiveKit(toolsRoot, &Tool{
		Python:          filepath.Join(toolsRoot, strings.Repeat("2", 64), "python"),
		ModuleDirectory: filepath.Join(toolsRoot, strings.Repeat("2", 64), "modules"),
	}, ResolveEffectiveKitOptions{
		VerifyKitManifestOptions: VerifyKitManifestOptions{
			DesktopPublicKey: pub,
			LingerVersion:    "0.3.0",
		},
		BundledVersion: "0.2.0",
		RetireStale:    true,
	})
	if overtaken.Origin != KitOriginBundled || !overtaken.RetiredStale || overtaken.Reason != "bundled_overtook_active" {
		t.Fatalf("expected newer bundled kit to retire stale app-v3 active.json, got %+v", overtaken)
	}
}

func TestKitUpdaterApplyUnifiedDrainsInferenceSwapsAtomicallyAndPrefetches(t *testing.T) {
	priv := ed25519.NewKeyFromSeed(bytes.Repeat([]byte{0x42}, ed25519.SeedSize))
	pub := priv.Public().(ed25519.PublicKey)

	env := setupKitUpdaterTestEnv(t, "0.1.0.dev111")

	// Build v2 thin kit + shared Python runtime.
	rt := buildRunnableV2RuntimeArchive(t, "3.12.16", fakeKitPythonConfig{ToolVersion: "0.1.0.dev186"})
	kit := buildRunnableV2ThinKitArchive(t, "0.1.0.dev186", strings.Repeat("e", 40), rt, fakeKitPythonConfig{ToolVersion: "0.1.0.dev186"})

	stageDir := t.TempDir()
	rtArchivePath := filepath.Join(stageDir, "python.tgz")
	kitArchivePath := filepath.Join(stageDir, "kit.tgz")
	if err := os.WriteFile(rtArchivePath, rt.archiveBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(kitArchivePath, kit.archiveBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	manifestRaw, sig := buildSignedDesktopAppManifestForKit(t, priv, "0.2.8", "stable", "0.2.5", kit, nil)

	var activeInvokes atomic.Int32
	activeInvokes.Store(1)

	var configMu sync.Mutex
	var updatedPython, updatedModule string
	updater := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:                env.handle,
		BundledTool:               env.bundled,
		BundledVersion:            "0.1.0.dev111",
		ToolsRoot:                 env.toolsRoot,
		StateDirectory:            env.stateDir,
		BaseDirectory:             env.baseDir,
		LingerVersion:             "0.2.8",
		DesktopPublicKey:          pub,
		DisableAutoCheck:          true,
		DisableAutoUpdate:         true,
		DisableBackgroundPrefetch: true,
		JobPollInterval:           15 * time.Millisecond,
		JobWaitTimeout:            5 * time.Second,
		ActiveInferenceCount: func() int {
			return int(activeInvokes.Load())
		},
		UpdateComputerConfig: func(pythonPath, moduleDir string) error {
			configMu.Lock()
			updatedPython, updatedModule = pythonPath, moduleDir
			configMu.Unlock()
			return nil
		},
	})
	defer updater.Close()

	doneCh := make(chan ApplyUnifiedKitResult, 1)
	go func() {
		doneCh <- updater.ApplyUnified(context.Background(), ApplyUnifiedKitRequest{
			AppManifestRaw:       manifestRaw,
			AppManifestSignature: sig,
			Target:               CurrentKitTarget(),
			KitArchivePath:       kitArchivePath,
			PythonArchivePath:    rtArchivePath,
		})
	}()

	// While inference is active, swap must NOT commit yet.
	time.Sleep(120 * time.Millisecond)
	select {
	case res := <-doneCh:
		t.Fatalf("ApplyUnified committed while active inference was still running: %+v", res)
	default:
	}
	if env.handle.ActiveOrigin() != KitOriginBundled {
		t.Fatalf("expected bundled kit while waiting for inference drain, got %s", env.handle.ActiveOrigin())
	}

	// Drain inference to 0 and verify atomic swap completes.
	activeInvokes.Store(0)
	var res ApplyUnifiedKitResult
	select {
	case res = <-doneCh:
	case <-time.After(15 * time.Second):
		t.Fatal("timed out waiting for ApplyUnified after inference drained")
	}
	if !res.OK || res.Version != "0.1.0.dev186" || res.NoOp {
		t.Fatalf("unexpected ApplyUnified result: %+v", res)
	}
	if env.handle.ActiveOrigin() != KitOriginActive {
		t.Fatalf("expected KitOriginActive after swap, got %s", env.handle.ActiveOrigin())
	}
	configMu.Lock()
	if updatedPython == "" || updatedModule == "" {
		configMu.Unlock()
		t.Fatalf("expected computer.json callback to be updated, got python=%q module=%q", updatedPython, updatedModule)
	}
	configMu.Unlock()

	active, err := ReadVerifiedActiveKit(env.toolsRoot, VerifyKitManifestOptions{
		DesktopPublicKey: pub,
		LingerVersion:    "0.2.8",
	})
	if err != nil {
		t.Fatalf("ReadVerifiedActiveKit after ApplyUnified: %v", err)
	}
	if active.Record.ManifestKind != ActiveKitManifestKindAppV3 || active.Manifest.Version != "0.1.0.dev186" {
		t.Fatalf("unexpected active.json record: %+v", active.Record)
	}

	// Re-applying the exact same SHA-256 must short-circuit as a NoOp.
	noopRes := updater.ApplyUnified(context.Background(), ApplyUnifiedKitRequest{
		AppManifestRaw:       manifestRaw,
		AppManifestSignature: sig,
		Target:               CurrentKitTarget(),
		KitArchivePath:       kitArchivePath,
		PythonArchivePath:    rtArchivePath,
	})
	if !noopRes.OK || !noopRes.NoOp {
		t.Fatalf("expected NoOp on repeat ApplyUnified, got %+v", noopRes)
	}
}

func TestKitUpdaterApplyUnifiedSmokeFailurePreservesWorkingKitAndRejects(t *testing.T) {
	priv := ed25519.NewKeyFromSeed(bytes.Repeat([]byte{0x43}, ed25519.SeedSize))
	pub := priv.Public().(ed25519.PublicKey)

	env := setupKitUpdaterTestEnv(t, "0.1.0.dev111")

	// Build a kit whose smoke check fails (`library status` exits non-zero).
	badPyCfg := fakeKitPythonConfig{
		ToolVersion: "0.1.0.dev199",
		StatusExit:  2,
	}
	rt := buildRunnableV2RuntimeArchive(t, "3.12.16", badPyCfg)
	badKit := buildRunnableV2ThinKitArchive(t, "0.1.0.dev199", strings.Repeat("f", 40), rt, badPyCfg)

	stageDir := t.TempDir()
	rtArchivePath := filepath.Join(stageDir, "python.tgz")
	kitArchivePath := filepath.Join(stageDir, "kit.tgz")
	if err := os.WriteFile(rtArchivePath, rt.archiveBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(kitArchivePath, badKit.archiveBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	manifestRaw, sig := buildSignedDesktopAppManifestForKit(t, priv, "0.2.9", "stable", "0.2.5", badKit, nil)

	updater := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:                env.handle,
		BundledTool:               env.bundled,
		BundledVersion:            "0.1.0.dev111",
		ToolsRoot:                 env.toolsRoot,
		StateDirectory:            env.stateDir,
		BaseDirectory:             env.baseDir,
		LingerVersion:             "0.2.9",
		DesktopPublicKey:          pub,
		DisableAutoCheck:          true,
		DisableAutoUpdate:         true,
		DisableBackgroundPrefetch: true,
	})
	defer updater.Close()

	res := updater.ApplyUnified(context.Background(), ApplyUnifiedKitRequest{
		AppManifestRaw:       manifestRaw,
		AppManifestSignature: sig,
		Target:               CurrentKitTarget(),
		KitArchivePath:       kitArchivePath,
		PythonArchivePath:    rtArchivePath,
	})
	if res.OK || res.ErrorCode != "smoke_test_failed" {
		t.Fatalf("expected smoke_test_failed, got %+v", res)
	}
	if env.handle.ActiveOrigin() != KitOriginBundled || env.handle.Current().Python != env.bundled.Python {
		t.Fatalf("expected original bundled tool to remain active after smoke failure")
	}
	if !IsKitRejected(env.toolsRoot, "0.1.0.dev199", badKit.sha256) {
		t.Fatalf("expected failed kit to be recorded in rejected.json")
	}

	// Second attempt must be blocked immediately by rejected.json.
	retryRes := updater.ApplyUnified(context.Background(), ApplyUnifiedKitRequest{
		AppManifestRaw:       manifestRaw,
		AppManifestSignature: sig,
		Target:               CurrentKitTarget(),
		KitArchivePath:       kitArchivePath,
		PythonArchivePath:    rtArchivePath,
	})
	if retryRes.OK || retryRes.ErrorCode != "kit_rejected" {
		t.Fatalf("expected kit_rejected on retry, got %+v", retryRes)
	}
}

func TestLibraryStageDriftedEnginesBackgroundSequentialYieldAndWindowsGuard(t *testing.T) {
	fake := newFakeTool(t)
	writeEngineUpgradeCapableKit(t, fake)
	fake.script("upgrade", fakeScript{
		Lines: []fakeLine{
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"done","staged":true}`)},
		},
	})
	record := &recorder{}
	lib := newLibrary(t, fake, record, 10*time.Millisecond)

	// Seed snapshot with 3 models:
	//  - model-a: idle, upgradeable -> should stage
	//  - model-b: loaded polystrata, upgradeable -> skipped on Windows, staged on darwin
	//  - model-c: absent -> skipped
	lib.mu.Lock()
	lib.current = &wire.LocalModelsSnapshot{
		Available: true,
		Models: []wire.LocalModel{
			{
				ID:     "model-a",
				State:  "idle",
				Engine: "llama-cpp",
				EngineUpdate: &wire.LocalModelEngineUpdate{
					Available:     true,
					Upgradeable:   true,
					TargetVersion: "b5000",
				},
			},
			{
				ID:     "model-b",
				State:  "loaded",
				Engine: "polystrata",
				EngineUpdate: &wire.LocalModelEngineUpdate{
					Available:     true,
					Upgradeable:   true,
					TargetVersion: "0.9.1",
				},
			},
			{
				ID:     "model-c",
				State:  "absent",
				Engine: "llama-cpp",
				EngineUpdate: &wire.LocalModelEngineUpdate{
					Available:     true,
					Upgradeable:   true,
					TargetVersion: "b5000",
				},
			},
		},
	}
	lib.mu.Unlock()

	// Windows guard skips loaded polystrata while staging idle model-a.
	winReport := lib.StageDriftedEnginesBackground(context.Background(), "windows", nil)
	if winReport.Preempted {
		t.Fatalf("unexpected preemption: %+v", winReport)
	}
	if len(winReport.Staged) != 1 || winReport.Staged[0] != "model-a" {
		t.Fatalf("expected only model-a staged on windows, got %+v", winReport)
	}
	if len(winReport.Skipped) != 1 || winReport.Skipped[0] != "model-b" {
		t.Fatalf("expected loaded windows polystrata model-b skipped, got %+v", winReport)
	}

	// Second pass skips already-staged model-a, and yields when shouldYield() is true.
	yieldReport := lib.StageDriftedEnginesBackground(context.Background(), "darwin", func() bool { return true })
	if !yieldReport.Preempted || len(yieldReport.Staged) != 0 {
		t.Fatalf("expected immediate preemption when shouldYield=true, got %+v", yieldReport)
	}

	// Non-Windows pass skips already-staged model-a and stages model-b.
	darwinReport := lib.StageDriftedEnginesBackground(context.Background(), "darwin", nil)
	if darwinReport.Preempted {
		t.Fatalf("unexpected preemption on darwin: %+v", darwinReport)
	}
	if len(darwinReport.Staged) != 1 || darwinReport.Staged[0] != "model-b" {
		t.Fatalf("expected model-b staged on darwin, got %+v", darwinReport)
	}
	if len(darwinReport.Skipped) != 1 || darwinReport.Skipped[0] != "model-a" {
		t.Fatalf("expected already-staged model-a skipped, got %+v", darwinReport)
	}
}

func TestKitUpdaterApplyUnifiedChainedSwapsAuditTrailAndRollback(t *testing.T) {
	priv := ed25519.NewKeyFromSeed(bytes.Repeat([]byte{0x44}, ed25519.SeedSize))
	pub := priv.Public().(ed25519.PublicKey)

	env := setupKitUpdaterTestEnv(t, "0.1.0.dev111")

	rt := buildRunnableV2RuntimeArchive(t, "3.12.16", fakeKitPythonConfig{ToolVersion: "0.1.0.dev186"})
	kitV1 := buildRunnableV2ThinKitArchive(t, "0.1.0.dev186", strings.Repeat("1", 40), rt, fakeKitPythonConfig{ToolVersion: "0.1.0.dev186"})
	kitV2 := buildRunnableV2ThinKitArchive(t, "0.1.0.dev187", strings.Repeat("2", 40), rt, fakeKitPythonConfig{ToolVersion: "0.1.0.dev187"})

	stageDir := t.TempDir()
	rtPath := filepath.Join(stageDir, "python.tgz")
	kitV1Path := filepath.Join(stageDir, "kit-v1.tgz")
	kitV2Path := filepath.Join(stageDir, "kit-v2.tgz")
	if err := os.WriteFile(rtPath, rt.archiveBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(kitV1Path, kitV1.archiveBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(kitV2Path, kitV2.archiveBytes, 0o600); err != nil {
		t.Fatal(err)
	}

	notesV1 := "https://github.com/simplexai-labs/linger/releases/tag/desktop-v0.2.8"
	notesV2 := "https://github.com/simplexai-labs/linger/releases/tag/desktop-v0.2.9"
	rawV1, sigV1 := buildSignedDesktopAppManifestForKitWithNotes(t, priv, "0.2.8", "stable", "0.2.5", notesV1, kitV1, nil)
	rawV2, sigV2 := buildSignedDesktopAppManifestForKitWithNotes(t, priv, "0.2.9", "stable", "0.2.5", notesV2, kitV2, nil)

	newUpdater := func() *KitUpdater {
		return NewKitUpdater(KitUpdaterOptions{
			ToolHandle:                env.handle,
			BundledTool:               env.bundled,
			BundledVersion:            "0.1.0.dev111",
			ToolsRoot:                 env.toolsRoot,
			StateDirectory:            env.stateDir,
			BaseDirectory:             env.baseDir,
			LingerVersion:             "0.2.9",
			DesktopPublicKey:          pub,
			DisableAutoCheck:          true,
			DisableAutoUpdate:         true,
			DisableBackgroundPrefetch: true,
		})
	}

	updater := newUpdater()
	res1 := updater.ApplyUnified(context.Background(), ApplyUnifiedKitRequest{
		AppManifestRaw:       rawV1,
		AppManifestSignature: sigV1,
		Target:               CurrentKitTarget(),
		KitArchivePath:       kitV1Path,
		PythonArchivePath:    rtPath,
	})
	if !res1.OK || res1.Version != "0.1.0.dev186" {
		t.Fatalf("first ApplyUnified failed: %+v", res1)
	}

	res2 := updater.ApplyUnified(context.Background(), ApplyUnifiedKitRequest{
		AppManifestRaw:       rawV2,
		AppManifestSignature: sigV2,
		Target:               CurrentKitTarget(),
		KitArchivePath:       kitV2Path,
		PythonArchivePath:    rtPath,
	})
	if !res2.OK || res2.Version != "0.1.0.dev187" {
		t.Fatalf("second ApplyUnified failed: %+v", res2)
	}

	st := updater.Status()
	if !st.AutoUpdated || st.AutoUpdatedAt == "" || st.LastAppliedAt != st.AutoUpdatedAt || !st.RollbackAvailable || st.PreviousVersion != "0.1.0.dev186" || st.ReleaseNotesURL != notesV2 {
		t.Fatalf("expected silent audit trail + app-v3 rollback metadata after chained swaps, got %+v", st)
	}
	updater.Close()

	// Simulate daemon restart: hydrateAutoUpdateState + inspectRollbackTarget must
	// reconstruct AutoUpdated, LastAppliedAt, ReleaseNotesURL, RollbackAvailable,
	// and PreviousVersion for an app-v3 Previous snapshot.
	restarted := newUpdater()
	defer restarted.Close()
	restored := restarted.Status()
	if !restored.AutoUpdated || restored.LastAppliedAt != st.LastAppliedAt || !restored.RollbackAvailable || restored.PreviousVersion != "0.1.0.dev186" || restored.ReleaseNotesURL != notesV2 {
		t.Fatalf("expected restart-surviving audit + app-v3 rollback availability, got %+v", restored)
	}

	// Rollback must revert cleanly from dev187 (app-v3) to dev186 (app-v3) and reject dev187.
	rbStatus, err := restarted.Rollback(context.Background())
	if err != nil {
		t.Fatalf("Rollback from chained app-v3 kit failed: %v (status=%+v)", err, rbStatus)
	}
	if env.handle.ActiveOrigin() != KitOriginActive {
		t.Fatalf("expected rollback to previous app-v3 active kit, got origin %s", env.handle.ActiveOrigin())
	}
	active, err := ReadVerifiedActiveKit(env.toolsRoot, VerifyKitManifestOptions{
		DesktopPublicKey: pub,
		LingerVersion:    "0.2.9",
	})
	if err != nil {
		t.Fatalf("ReadVerifiedActiveKit after rollback: %v", err)
	}
	if active.Record.ManifestKind != ActiveKitManifestKindAppV3 || active.Manifest.Version != "0.1.0.dev186" {
		t.Fatalf("expected reverted app-v3 kit 0.1.0.dev186, got kind=%q ver=%q", active.Record.ManifestKind, active.Manifest.Version)
	}
	if rbStatus.LastAppliedAt != active.Record.UpdatedAt {
		t.Fatalf("expected rollback to dev186 to restore LastAppliedAt=%q, got %q", active.Record.UpdatedAt, rbStatus.LastAppliedAt)
	}
	if !IsKitRejected(env.toolsRoot, "0.1.0.dev187", kitV2.sha256) {
		t.Fatalf("expected rolled-back kit 0.1.0.dev187 to be recorded in rejected.json")
	}

	// Second rollback reverts from app-v3 dev186 to bundled and clears LastAppliedAt.
	rbBundled, err := restarted.Rollback(context.Background())
	if err != nil || rbBundled.CurrentOrigin != KitOriginBundled || rbBundled.LastAppliedAt != "" {
		t.Fatalf("expected second rollback to bundled with empty LastAppliedAt, got st=%+v err=%v", rbBundled, err)
	}
}

func TestKitUpdaterApplyUnifiedUnpackVerifyFailedRejectsKit(t *testing.T) {
	priv := ed25519.NewKeyFromSeed(bytes.Repeat([]byte{0x45}, ed25519.SeedSize))
	pub := priv.Public().(ed25519.PublicKey)

	env := setupKitUpdaterTestEnv(t, "0.1.0.dev111")
	rt := buildRunnableV2RuntimeArchive(t, "3.12.16", fakeKitPythonConfig{ToolVersion: "0.1.0.dev198"})

	corruptBytes := []byte("this-is-not-a-valid-gzip-archive")
	sum := sha256.Sum256(corruptBytes)
	corruptKit := builtTestV2Kit{
		version:        "0.1.0.dev198",
		commit:         strings.Repeat("9", 40),
		archiveBytes:   corruptBytes,
		sha256:         hex.EncodeToString(sum[:]),
		bytes:          int64(len(corruptBytes)),
		manifestSHA256: strings.Repeat("8", 64),
		runtime:        rt,
	}

	stageDir := t.TempDir()
	rtPath := filepath.Join(stageDir, "python.tgz")
	kitPath := filepath.Join(stageDir, "corrupt-kit.tgz")
	if err := os.WriteFile(rtPath, rt.archiveBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(kitPath, corruptBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	raw, sig := buildSignedDesktopAppManifestForKit(t, priv, "0.2.9", "stable", "0.2.5", corruptKit, nil)

	updater := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:                env.handle,
		BundledTool:               env.bundled,
		BundledVersion:            "0.1.0.dev111",
		ToolsRoot:                 env.toolsRoot,
		StateDirectory:            env.stateDir,
		BaseDirectory:             env.baseDir,
		LingerVersion:             "0.2.9",
		DesktopPublicKey:          pub,
		DisableAutoCheck:          true,
		DisableAutoUpdate:         true,
		DisableBackgroundPrefetch: true,
	})
	defer updater.Close()

	res := updater.ApplyUnified(context.Background(), ApplyUnifiedKitRequest{
		AppManifestRaw:       raw,
		AppManifestSignature: sig,
		Target:               CurrentKitTarget(),
		KitArchivePath:       kitPath,
		PythonArchivePath:    rtPath,
	})
	if res.OK || res.ErrorCode != "unpack_verify_failed" {
		t.Fatalf("expected unpack_verify_failed, got %+v", res)
	}
	if !IsKitRejected(env.toolsRoot, "0.1.0.dev198", corruptKit.sha256) {
		t.Fatalf("expected corrupt kit to be recorded in rejected.json after unpack_verify_failed")
	}
}

func TestVerifyDesktopAppManifestLocalmodelsStrictRules(t *testing.T) {
	priv := ed25519.NewKeyFromSeed(bytes.Repeat([]byte{0x47}, ed25519.SeedSize))
	pub := priv.Public().(ed25519.PublicKey)

	rt := buildRunnableV2RuntimeArchive(t, "3.12.16-r20261026.h82f48b18154f", fakeKitPythonConfig{ToolVersion: "0.2.1"})
	kit := buildRunnableV2ThinKitArchive(t, "0.2.1", strings.Repeat("a", 40), rt, fakeKitPythonConfig{ToolVersion: "0.2.1"})

	// Accepts TOOL_VERSION python runtime + MAJOR.MINOR cliContract.
	raw, sig := buildSignedDesktopAppManifestForKit(t, priv, "0.2.9", "stable", "0.2.5", kit, nil)
	if _, targetKit, _, err := VerifyDesktopAppManifestLocalmodels(raw, sig, VerifyKitManifestOptions{
		DesktopPublicKey: pub,
		LingerVersion:    "0.2.9",
	}); err != nil {
		t.Fatalf("expected valid Schema 3 manifest to pass: %v", err)
	} else if targetKit.PythonRuntime == nil || targetKit.PythonRuntime.Version != "3.12.16-r20261026.h82f48b18154f" {
		t.Fatalf("unexpected pythonRuntime: %+v", targetKit.PythonRuntime)
	}

	hasManifestErrCode := func(err error, want KitManifestErrorCode) bool {
		var mErr *KitManifestError
		return errors.As(err, &mErr) && mErr.Code == want
	}

	// Fails closed when LingerVersion is missing or non-semver unless AllowMissingLingerVersion is set.
	if _, _, _, err := VerifyDesktopAppManifestLocalmodels(raw, sig, VerifyKitManifestOptions{
		DesktopPublicKey: pub,
	}); !hasManifestErrCode(err, ErrCodeIncompatibleLingerVersion) {
		t.Fatalf("expected incompatible_linger_version when LingerVersion is empty, got %v", err)
	}
	if _, _, _, err := VerifyDesktopAppManifestLocalmodels(raw, sig, VerifyKitManifestOptions{
		DesktopPublicKey:          pub,
		LingerVersion:             "dev",
		AllowMissingLingerVersion: true,
	}); !hasManifestErrCode(err, ErrCodeIncompatibleLingerVersion) {
		t.Fatalf("expected incompatible_linger_version when LingerVersion is non-semver, got %v", err)
	}
	if _, _, _, err := VerifyDesktopAppManifestLocalmodels(raw, sig, VerifyKitManifestOptions{
		DesktopPublicKey:          pub,
		AllowMissingLingerVersion: true,
	}); err != nil {
		t.Fatalf("expected explicit AllowMissingLingerVersion with empty LingerVersion to pass, got %v", err)
	}

	// Rejects missing/empty or malformed minShellVersion even when LingerVersion is valid.
	for _, badMin := range []string{"", "not-semver"} {
		badMinRaw, badMinSig := buildSignedDesktopAppManifestForKit(t, priv, "0.2.9", "stable", badMin, kit, nil)
		if _, _, _, err := VerifyDesktopAppManifestLocalmodels(badMinRaw, badMinSig, VerifyKitManifestOptions{
			DesktopPublicKey: pub,
			LingerVersion:    "0.2.9",
		}); !hasManifestErrCode(err, ErrCodeIncompatibleLingerVersion) {
			t.Fatalf("expected incompatible_linger_version for minShellVersion=%q, got %v", badMin, err)
		}
	}

	// Accepts a shell-capped 3+1 manifest where LingerVersion (release.appVersion)
	// advances past compat.maxShellVersion, while still rejecting malformed or
	// out-of-order maxShellVersion values.
	signMutatedCompat := func(maxShell string) ([]byte, string) {
		var doc map[string]any
		if err := json.Unmarshal(raw, &doc); err != nil {
			t.Fatal(err)
		}
		compat := doc["compat"].(map[string]any)
		compat["maxShellVersion"] = maxShell
		mutRaw, err := json.Marshal(doc)
		if err != nil {
			t.Fatal(err)
		}
		return mutRaw, base64.StdEncoding.EncodeToString(ed25519.Sign(priv, mutRaw))
	}
	cappedRaw, cappedSig := signMutatedCompat("0.2.5")
	if cappedManifest, _, _, err := VerifyDesktopAppManifestLocalmodels(cappedRaw, cappedSig, VerifyKitManifestOptions{
		DesktopPublicKey: pub,
		LingerVersion:    "0.2.9",
	}); err != nil {
		t.Fatalf("expected shell-capped manifest (maxShellVersion=0.2.5) to accept appVersion LingerVersion=0.2.9, got %v", err)
	} else if cappedManifest.Compatibility.MaxLingerVersion != nil {
		t.Fatalf("expected synthesized MaxLingerVersion to remain nil for app-v3 maxShellVersion, got %q", *cappedManifest.Compatibility.MaxLingerVersion)
	}
	for _, badMax := range []string{"not-semver", "0.2.4"} {
		badMaxRaw, badMaxSig := signMutatedCompat(badMax)
		if _, _, _, err := VerifyDesktopAppManifestLocalmodels(badMaxRaw, badMaxSig, VerifyKitManifestOptions{
			DesktopPublicKey: pub,
			LingerVersion:    "0.2.9",
		}); !hasManifestErrCode(err, ErrCodeIncompatibleLingerVersion) {
			t.Fatalf("expected incompatible_linger_version for maxShellVersion=%q, got %v", badMax, err)
		}
	}

	// Rejects relative bundles/... external URLs.
	relRaw, relSig := buildSignedDesktopAppManifestForKit(t, priv, "0.2.9", "stable", "0.2.5", kit, map[string]any{
		"url": "bundles/localmodels/darwin-arm64.tgz",
	})
	if _, _, _, err := VerifyDesktopAppManifestLocalmodels(relRaw, relSig, VerifyKitManifestOptions{
		DesktopPublicKey: pub,
		LingerVersion:    "0.2.9",
	}); !hasManifestErrCode(err, ErrCodeInvalidKit) {
		t.Fatalf("expected invalid_kit for relative bundles/ URL on localmodels, got %v", err)
	}

	// Rejects 3-segment semver or bogus cliContract values.
	for _, bad := range []string{"4.0.0", "4.bogus", "4abc"} {
		badRaw, badSig := buildSignedDesktopAppManifestForKit(t, priv, "0.2.9", "stable", "0.2.5", kit, map[string]any{
			"cliContract": bad,
		})
		if _, _, _, err := VerifyDesktopAppManifestLocalmodels(badRaw, badSig, VerifyKitManifestOptions{
			DesktopPublicKey: pub,
			LingerVersion:    "0.2.9",
		}); !hasManifestErrCode(err, ErrCodeIncompatibleCLIContract) {
			t.Fatalf("expected incompatible_cli_contract for invalid cliContract %q, got %v", bad, err)
		}
	}
}

func TestShouldSkipBackgroundPrefetchForModelCoversPolyStrataAliases(t *testing.T) {
	for _, engine := range []string{"polystrata", "strata", "strata-poly", "PolyStrata"} {
		if !shouldSkipBackgroundPrefetchForModel("windows", "loaded", engine) {
			t.Fatalf("expected windows loaded %q model to skip background prefetch", engine)
		}
		if shouldSkipBackgroundPrefetchForModel("darwin", "loaded", engine) {
			t.Fatalf("expected darwin loaded %q model not to skip background prefetch", engine)
		}
		if shouldSkipBackgroundPrefetchForModel("windows", "idle", engine) {
			t.Fatalf("expected windows idle %q model not to skip background prefetch", engine)
		}
	}
	if shouldSkipBackgroundPrefetchForModel("windows", "loaded", "llama.cpp") {
		t.Fatalf("expected windows loaded llama.cpp model not to skip background prefetch")
	}
}

func TestStageDriftedEnginesBackgroundPreemptedByAcquireUseAndShouldYield(t *testing.T) {
	fake := newFakeTool(t)
	writeEngineUpgradeCapableKit(t, fake)
	fake.script("upgrade", fakeScript{
		Lines: []fakeLine{
			{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"progress"}`)},
			{DelayMS: 30000, Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"done","staged":true}`)},
		},
	})
	record := &recorder{}
	lib := newLibrary(t, fake, record, 10*time.Millisecond)
	lib.mu.Lock()
	lib.current = &wire.LocalModelsSnapshot{
		Available: true,
		Models: []wire.LocalModel{
			{
				ID:      "qwen-test",
				PiModel: "local/qwen-test",
				State:   "loaded",
				Engine:  "llama.cpp",
				EngineUpdate: &wire.LocalModelEngineUpdate{
					Available:     true,
					Upgradeable:   true,
					TargetVersion: "b5000",
				},
			},
		},
	}
	lib.mu.Unlock()

	// 1. AcquireUse cancels an in-flight --stage-only subprocess immediately.
	done := make(chan EnginePrefetchReport, 1)
	go func() {
		done <- lib.StageDriftedEnginesBackground(context.Background(), "darwin", nil)
	}()
	deadline := time.Now().Add(3 * time.Second)
	for {
		lib.mu.Lock()
		active := lib.prefetchActive
		lib.mu.Unlock()
		if active {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for background prefetch to become active")
		}
		time.Sleep(10 * time.Millisecond)
	}
	time.Sleep(80 * time.Millisecond)

	release := lib.AcquireUse("local/qwen-test")
	select {
	case rep := <-done:
		if !rep.Preempted {
			t.Fatalf("expected AcquireUse to preempt in-flight prefetch, got %+v", rep)
		}
	case <-time.After(3 * time.Second):
		release()
		t.Fatalf("AcquireUse did not cancel active --stage-only subprocess promptly")
	}
	release()

	// 2. External shouldYield() flipping true cancels an in-flight --stage-only subprocess.
	var yieldNow atomic.Bool
	doneYield := make(chan EnginePrefetchReport, 1)
	go func() {
		doneYield <- lib.StageDriftedEnginesBackground(context.Background(), "darwin", yieldNow.Load)
	}()
	deadline = time.Now().Add(3 * time.Second)
	for {
		lib.mu.Lock()
		active := lib.prefetchActive
		lib.mu.Unlock()
		if active {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for second background prefetch to become active")
		}
		time.Sleep(10 * time.Millisecond)
	}
	time.Sleep(80 * time.Millisecond)
	yieldNow.Store(true)

	select {
	case rep := <-doneYield:
		if !rep.Preempted {
			t.Fatalf("expected shouldYield() to preempt in-flight prefetch, got %+v", rep)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("shouldYield() did not cancel active --stage-only subprocess promptly")
	}
}
