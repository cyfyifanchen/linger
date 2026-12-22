package localmodels

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// ApplyUnifiedKitRequest carries a Desktop-staged Schema 3 app-manifest.json
// (.sig) and verified local archive paths for 3+1 localmodels hot-swapping.
type ApplyUnifiedKitRequest struct {
	AppManifestRaw       []byte
	AppManifestSignature string
	Target               string
	KitArchivePath       string
	PythonArchivePath    string
}

// ApplyUnifiedKitResult is the structured outcome returned to Desktop over
// the stdio channel after a unified 3+1 localmodels hot-swap attempt.
type ApplyUnifiedKitResult struct {
	OK              bool   `json:"ok"`
	Version         string `json:"version,omitempty"`
	PreviousVersion string `json:"previous_version,omitempty"`
	NoOp            bool   `json:"no_op,omitempty"`
	RolledBack      bool   `json:"rolled_back,omitempty"`
	ErrorCode       string `json:"error_code,omitempty"`
	ErrorMessage    string `json:"error,omitempty"`
}

// SetActiveInferenceCount installs a callback reporting active inference calls
// (such as Daemon.ActiveModelInvokeCount) so unified 3+1 swaps wait until both
// CLI jobs and active inference requests drain to zero.
func (u *KitUpdater) SetActiveInferenceCount(fn func() int) {
	if u == nil {
		return
	}
	u.mu.Lock()
	u.activeInferenceCountFn = fn
	u.mu.Unlock()
}

func (u *KitUpdater) activeInferenceCount() int {
	if u == nil {
		return 0
	}
	count := 0
	if u.library != nil {
		count += u.library.ActiveInferenceLeaseCount()
	}
	u.mu.Lock()
	fn := u.activeInferenceCountFn
	u.mu.Unlock()
	if fn != nil {
		count += fn()
	}
	return count
}

func (u *KitUpdater) activeUnifiedBusyCount() int {
	return u.activeKitSwitchWorkCount() + u.activeInferenceCount()
}

// ApplyUnified stages, verifies, smoke-tests, drains active inference and CLI
// jobs, and atomically activates a localmodels kit delivered via Desktop's
// unified signed Schema 3 app-manifest.json.
//
// Failure domain isolation:
//   - Any verification, unpack, smoke, migrate, or live-swap failure leaves
//     (or restores) the prior working kit intact and records the failed kit in
//     rejected.json so future polls do not retry-loop, returning OK=false to
//     Desktop without ever disturbing web/backend services.
//   - On success (including already-active no-op), asynchronously triggers
//     Phase 2 idle sequential `--stage-only` engine pre-warming.
func (u *KitUpdater) ApplyUnified(ctx context.Context, req ApplyUnifiedKitRequest) ApplyUnifiedKitResult {
	if u == nil {
		return ApplyUnifiedKitResult{
			OK:           false,
			ErrorCode:    "updater_disabled",
			ErrorMessage: ErrKitUpdateDisabled.Error(),
		}
	}
	if err := u.acquireOp(); err != nil {
		code := "updater_disabled"
		if errors.Is(err, ErrKitUpdateInProgress) {
			code = "update_in_progress"
		} else if errors.Is(err, context.Canceled) {
			code = "canceled"
		}
		return ApplyUnifiedKitResult{
			OK:           false,
			ErrorCode:    code,
			ErrorMessage: err.Error(),
		}
	}
	defer u.requestEngineStaging()
	defer u.releaseOp()

	opCtx, cancelOp := u.bindOperationContext(ctx)
	defer cancelOp()

	if u.library != nil {
		if err := u.library.CancelBackgroundEnginePrefetch(opCtx); err != nil {
			return ApplyUnifiedKitResult{OK: false, ErrorCode: "engine_prefetch_busy", ErrorMessage: err.Error()}
		}
	}

	target := strings.TrimSpace(req.Target)
	if target == "" {
		target = u.target
	}
	if target != u.target {
		return ApplyUnifiedKitResult{
			OK:           false,
			ErrorCode:    string(ErrCodeUnsupportedTarget),
			ErrorMessage: fmt.Sprintf("requested target %q does not match host target %q", target, u.target),
		}
	}

	verifyOpts := u.verifyManifestOptions()
	verifyOpts.Target = target
	manifest, kit, _, verifyErr := VerifyDesktopAppManifestLocalmodels(req.AppManifestRaw, req.AppManifestSignature, verifyOpts)
	if verifyErr != nil {
		return ApplyUnifiedKitResult{
			OK:           false,
			ErrorCode:    errorCodeFor(verifyErr, "manifest_verify_failed"),
			ErrorMessage: verifyErr.Error(),
		}
	}

	prevVersion, _, _, _ := u.inspectCurrentKit()

	// Fast-path no-op: if the running kit is already the exact target SHA-256
	// and verifies cleanly on disk, kick off Phase 2 engine prefetch and succeed.
	if curTool := u.toolHandle.Current(); curTool != nil {
		if _, curDir, ok := KitDirFromTool(curTool); ok && filepath.Base(curDir) == kit.SHA256 {
			if _, checkErr := verifyExistingKitDir(opCtx, u.toolsRoot, target, kit); checkErr == nil {
				u.triggerBackgroundEnginePrefetch()
				return ApplyUnifiedKitResult{
					OK:              true,
					Version:         manifest.Version,
					PreviousVersion: prevVersion,
					NoOp:            true,
				}
			}
		}
	}

	if IsKitRejected(u.toolsRoot, manifest.Version, kit.SHA256) {
		return ApplyUnifiedKitResult{
			OK:           false,
			ErrorCode:    "kit_rejected",
			ErrorMessage: fmt.Sprintf("localmodels kit %s (%s) was previously rejected after rollback", manifest.Version, kit.SHA256[:12]),
		}
	}

	cand := &verifiedKitCandidate{
		manifestKind: ActiveKitManifestKindAppV3,
		manifestRaw:  append([]byte(nil), req.AppManifestRaw...),
		signature:    strings.TrimSpace(req.AppManifestSignature),
		manifest:     manifest,
		target:       target,
		kit:          kit,
		checkedAt:    u.now(),
	}

	staged, stageErr := u.stageUnifiedArchives(opCtx, cand, req)
	if stageErr != nil {
		code := errorCodeFor(stageErr, "stage_failed")
		if code == "smoke_test_failed" || code == "unpack_verify_failed" {
			_ = RecordRejectedKit(u.toolsRoot, RejectedKitEntry{
				Version:    manifest.Version,
				SHA256:     kit.SHA256,
				Reason:     code + ": " + clip(strings.TrimSpace(stageErr.Error()), 400),
				RejectedAt: u.now().UTC().Format(time.RFC3339),
			})
		}
		return ApplyUnifiedKitResult{
			OK:           false,
			ErrorCode:    code,
			ErrorMessage: stageErr.Error(),
		}
	}

	status, activateErr := u.activateUnifiedKit(opCtx, cand, staged)
	if activateErr != nil {
		errCode := errorCodeFor(activateErr, status.ErrorCode)
		if status.State == KitUpdateStateRolledBack {
			if status.ErrorCode != "" {
				errCode = status.ErrorCode
			} else if errCode == "" {
				errCode = "live_verify_failed"
			}
		}
		return ApplyUnifiedKitResult{
			OK:              false,
			PreviousVersion: prevVersion,
			RolledBack:      status.State == KitUpdateStateRolledBack,
			ErrorCode:       errCode,
			ErrorMessage:    activateErr.Error(),
		}
	}

	u.triggerBackgroundEnginePrefetch()
	return ApplyUnifiedKitResult{
		OK:              true,
		Version:         manifest.Version,
		PreviousVersion: prevVersion,
	}
}

func (u *KitUpdater) stageUnifiedArchives(
	ctx context.Context,
	cand *verifiedKitCandidate,
	req ApplyUnifiedKitRequest,
) (unpackedKitResult, error) {
	unlock, lockErr := u.acquireKitUpdateLock(ctx)
	if lockErr != nil {
		return unpackedKitResult{}, &kitUpdaterError{code: "lock_failed", message: lockErr.Error(), err: lockErr}
	}
	defer unlock()

	var (
		unpacked unpackedKitResult
		found    bool
	)
	if existing, err := verifyExistingKitDir(ctx, u.toolsRoot, cand.target, cand.kit); err == nil {
		unpacked = existing
		found = true
	}

	if !found {
		var verifiedRuntimePython string
		if cand.kit.PythonRuntime != nil {
			rt := *cand.kit.PythonRuntime
			if existingPy, rtErr := verifyExistingRuntimeDir(ctx, u.toolsRoot, cand.target, rt); rtErr == nil {
				verifiedRuntimePython = existingPy
			} else {
				pyArchive := strings.TrimSpace(req.PythonArchivePath)
				if pyArchive == "" {
					return unpackedKitResult{}, &kitUpdaterError{
						code:    "missing_python_archive",
						message: "v2 localmodels kit requires a staged localmodels-python archive",
					}
				}
				if err := verifyLocalArchiveDigest(pyArchive, rt.Bytes, rt.SHA256); err != nil {
					return unpackedKitResult{}, &kitUpdaterError{
						code:    "checksum_mismatch",
						message: fmt.Sprintf("localmodels-python archive: %v", err),
						err:     err,
					}
				}
				rtPython, unpackErr := unpackAndVerifyRuntimeArchive(ctx, pyArchive, u.toolsRoot, cand.target, rt)
				if unpackErr != nil {
					if ctxErr := ctx.Err(); ctxErr != nil {
						return unpackedKitResult{}, &kitUpdaterError{code: "canceled", message: ctxErr.Error(), err: ctxErr}
					}
					return unpackedKitResult{}, &kitUpdaterError{
						code:    "unpack_verify_failed",
						message: fmt.Sprintf("unpack localmodels-python: %v", unpackErr),
						err:     unpackErr,
					}
				}
				verifiedRuntimePython = rtPython
			}
		}

		kitArchive := strings.TrimSpace(req.KitArchivePath)
		if kitArchive == "" {
			return unpackedKitResult{}, &kitUpdaterError{
				code:    "missing_kit_archive",
				message: "staged localmodels kit archive path is required",
			}
		}
		if err := verifyLocalArchiveDigest(kitArchive, cand.kit.Bytes, cand.kit.SHA256); err != nil {
			return unpackedKitResult{}, &kitUpdaterError{
				code:    "checksum_mismatch",
				message: fmt.Sprintf("localmodels kit archive: %v", err),
				err:     err,
			}
		}
		var unpackErr error
		unpacked, unpackErr = unpackAndVerifyKitArchive(ctx, kitArchive, u.toolsRoot, cand.target, cand.kit, verifiedRuntimePython)
		if unpackErr != nil {
			if ctxErr := ctx.Err(); ctxErr != nil {
				return unpackedKitResult{}, &kitUpdaterError{code: "canceled", message: ctxErr.Error(), err: ctxErr}
			}
			return unpackedKitResult{}, &kitUpdaterError{
				code:    "unpack_verify_failed",
				message: fmt.Sprintf("unpack localmodels kit: %v", unpackErr),
				err:     unpackErr,
			}
		}
	}

	if smokeErr := RunKitSmokeTests(ctx, unpacked.Python, unpacked.ModuleDirectory, KitSmokeOptions{
		Environment: u.environment,
		StepTimeout: u.smokeTimeout,
	}); smokeErr != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return unpackedKitResult{}, &kitUpdaterError{code: "canceled", message: ctxErr.Error(), err: ctxErr}
		}
		return unpackedKitResult{}, &kitUpdaterError{code: "smoke_test_failed", message: smokeErr.Error(), err: smokeErr}
	}

	return unpacked, nil
}

func (u *KitUpdater) activateUnifiedKit(
	ctx context.Context,
	cand *verifiedKitCandidate,
	staged unpackedKitResult,
) (KitUpdateStatus, error) {
	deadline := u.now().Add(u.jobWaitTimeout)
	for {
		if err := u.waitForUnifiedIdle(ctx, deadline); err != nil {
			curVer, curOrig, _, _ := u.inspectCurrentKit()
			return u.failStatus(errorCodeFor(err, "jobs_busy_timeout"), err.Error(), curVer, curOrig), err
		}

		if u.library != nil {
			u.library.lifecycleMu.Lock()
		}
		if u.library != nil && u.library.isStoppingOrClosed() {
			u.library.lifecycleMu.Unlock()
			err := errors.New("local models library is stopping")
			curVer, curOrig, _, _ := u.inspectCurrentKit()
			return u.failStatus("library_stopping", err.Error(), curVer, curOrig), err
		}
		if u.activeUnifiedBusyCount() > 0 {
			if u.library != nil {
				u.library.lifecycleMu.Unlock()
			}
			continue
		}

		releaseFence, fenceErr := u.beginKitSwitchLocked(ctx, true)
		if fenceErr != nil {
			if u.library != nil {
				u.library.lifecycleMu.Unlock()
			}
			if errorCodeFor(fenceErr, "library_busy") == "library_busy" && u.now().Before(deadline) {
				if waitErr := u.waitKitSwitchPoll(ctx, deadline); waitErr == nil {
					continue
				} else {
					curVer, curOrig, _, _ := u.inspectCurrentKit()
					return u.failStatus(errorCodeFor(waitErr, "jobs_busy_timeout"), waitErr.Error(), curVer, curOrig), waitErr
				}
			}
			curVer, curOrig, _, _ := u.inspectCurrentKit()
			return u.failStatus(errorCodeFor(fenceErr, "library_busy"), fenceErr.Error(), curVer, curOrig), fenceErr
		}
		// Pass autoUpdate=false so legacy independent KitUpdater opt-out flags
		// do not cancel 3+1 unified applies, while recordSilentAudit=true
		// preserves #1518's restart-surviving LastAutoUpdate audit record.
		status, err := u.commitActivationLocked(ctx, cand, staged, false, false, true)
		releaseFence()
		if u.library != nil {
			u.library.lifecycleMu.Unlock()
		}
		if err == nil {
			u.refreshVoiceLibrariesAsync()
		}
		return status, err
	}
}

func (u *KitUpdater) waitForUnifiedIdle(ctx context.Context, deadline time.Time) error {
	if u.activeUnifiedBusyCount() == 0 {
		return nil
	}
	u.updateStatus(func(s *KitUpdateStatus) {
		s.State = KitUpdateStateWaitingForJobs
	})
	ticker := time.NewTicker(u.jobPollInterval)
	defer ticker.Stop()
	for {
		if u.activeUnifiedBusyCount() == 0 {
			return nil
		}
		if !u.now().Before(deadline) {
			return &kitUpdaterError{
				code:    "jobs_busy_timeout",
				message: "timed out waiting for active localmodels inference and jobs to drain",
			}
		}
		select {
		case <-ctx.Done():
			return &kitUpdaterError{code: "canceled", message: ctx.Err().Error(), err: ctx.Err()}
		case <-u.ctx.Done():
			return &kitUpdaterError{code: "canceled", message: "updater closed", err: u.ctx.Err()}
		case <-ticker.C:
		}
	}
}

func (u *KitUpdater) triggerBackgroundEnginePrefetch() {
	u.requestEngineStaging()
}

func verifyLocalArchiveDigest(archivePath string, expectedBytes int64, expectedSHA256 string) error {
	cleanPath := filepath.Clean(strings.TrimSpace(archivePath))
	if !filepath.IsAbs(cleanPath) {
		return errors.New("archive path must be absolute")
	}
	info, err := os.Lstat(cleanPath)
	if err != nil {
		return fmt.Errorf("stat archive: %w", err)
	}
	if !info.Mode().IsRegular() {
		return errors.New("archive path must be a regular non-symlink file")
	}
	if info.Size() != expectedBytes {
		return fmt.Errorf("archive size %d does not match expected %d", info.Size(), expectedBytes)
	}
	f, err := os.Open(cleanPath)
	if err != nil {
		return fmt.Errorf("open archive: %w", err)
	}
	defer f.Close()
	hasher := sha256.New()
	copied, err := io.Copy(hasher, io.LimitReader(f, expectedBytes+1))
	if err != nil {
		return fmt.Errorf("hash archive: %w", err)
	}
	if copied != expectedBytes {
		return fmt.Errorf("archive read %d bytes, expected %d", copied, expectedBytes)
	}
	actualSHA := hex.EncodeToString(hasher.Sum(nil))
	if actualSHA != expectedSHA256 {
		return fmt.Errorf("archive sha256 %s does not match manifest %s", actualSHA, expectedSHA256)
	}
	return nil
}
