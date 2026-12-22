package localmodels

import (
	"context"
	"errors"
	"fmt"
)

func (l *Library) refreshForKitSwap(
	callerCtx context.Context,
	verifyCtx context.Context,
	newTool *Tool,
	prevAvailable bool,
	prevModelCount int,
	stopGenBefore uint64,
	onVerified func(),
) error {
	l.refreshMu.Lock()
	defer l.refreshMu.Unlock()
	if stopping, stopGenNow := l.stopState(); stopping || stopGenNow != stopGenBefore {
		return &liveVerifyAbortError{code: "library_stopping", err: errors.New("local models library is stopping")}
	}
	if err := callerCtx.Err(); err != nil {
		return &liveVerifyAbortError{code: "canceled", err: err}
	}
	if newTool == nil || !newTool.installed() {
		return fmt.Errorf("%s: localmodels tool is not installed", CodeToolNotInstalled)
	}
	readAfterSettle := l.settled()
	stdout, exitCode, runErr := l.runOnceWithTool(verifyCtx, newTool, Action{Name: ActionRefresh})
	if stoppingAfter, stopGenAfter := l.stopState(); stoppingAfter || stopGenAfter != stopGenBefore {
		return &liveVerifyAbortError{code: "library_stopping", err: errors.New("local models library is stopping")}
	}
	if err := callerCtx.Err(); err != nil {
		return &liveVerifyAbortError{code: "canceled", err: err}
	}
	if verifyCtx.Err() != nil {
		return fmt.Errorf("post-swap library refresh timed out: %w", verifyCtx.Err())
	}
	if runErr != nil {
		return fmt.Errorf("post-swap live status failed: %w", runErr)
	}
	if exitCode != 0 {
		return fmt.Errorf("post-swap live status exited %d", exitCode)
	}
	ready := make(map[engineTarget]bool)
	snapshot, parsedSpecs, mapErr := mapStatusWithStaging(stdout, l.now(), ready)
	if mapErr != nil {
		return fmt.Errorf("post-swap live status failed mapping: %w", mapErr)
	}
	if prevAvailable && prevModelCount > 0 && len(snapshot.Models) == 0 {
		return fmt.Errorf("post-swap library refresh returned 0 models (previously %d)", prevModelCount)
	}
	if onVerified != nil {
		onVerified()
	}
	l.engines.pendingReady = ready
	newTool.CacheVersion(snapshot.ToolVersion)
	populateHostModelsDir(&snapshot, newTool)
	l.restoreCauses(&snapshot)
	l.finishRefreshLocked(verifyCtx, newTool, snapshot, parsedSpecs, stopGenBefore, readAfterSettle, nil, nil)
	if stoppingAfter, stopGenAfter := l.stopState(); stoppingAfter || stopGenAfter != stopGenBefore {
		return &liveVerifyAbortError{code: "library_stopping", err: errors.New("local models library is stopping")}
	}
	if err := callerCtx.Err(); err != nil {
		return &liveVerifyAbortError{code: "canceled", err: err}
	}
	if verifyCtx.Err() != nil {
		return fmt.Errorf("post-swap library refresh timed out: %w", verifyCtx.Err())
	}
	return nil
}
