package pairedphone

import (
	"context"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// TakeoverRun identifies a live Operation the caller may assist.
type TakeoverRun struct {
	RunID        string `json:"runId"`
	ContextKey   string `json:"contextKey"`
	TenantID     string `json:"tenantId"`
	OwnerActorID string `json:"ownerActorId"`
	ComputerID   string `json:"computerId"`
	AgentID      string `json:"agentId"`
	AgentActorID string `json:"agentActorId,omitempty"`
	TaskID       string `json:"taskId"`
}

// BrowserTakeoverRuns returns only ongoing work on the paired phone owner's
// Computer. A stale or unpaired Session sees no request.
func (s *Service) BrowserTakeoverRuns(ctx context.Context, accountID, sessionID, phoneID, roomID string) ([]TakeoverRun, error) {
	runs, err := s.queries.ListBrowserTakeoverRuns(ctx, store.ListBrowserTakeoverRunsParams{
		PhoneID: phoneID, SessionID: sessionID, AccountID: accountID, RoomID: roomID,
	})
	if err != nil {
		return nil, err
	}
	result := make([]TakeoverRun, 0, len(runs))
	for _, run := range runs {
		result = append(result, TakeoverRun{
			RunID: run.RunID, ContextKey: run.ContextKey, TenantID: run.TenantID,
			OwnerActorID: run.OwnerActorID, ComputerID: run.ComputerID,
			AgentID: run.AgentManagementID, AgentActorID: run.AgentActorID, TaskID: run.TaskID,
		})
	}
	return result, nil
}
