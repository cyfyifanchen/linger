package typedcard

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
)

// ConnectorOperationSpec identifies a connected-app tool call for idempotency
// comparison, including legacy confirmation cards whose stored request hash
// pre-dated the current hash format.
type ConnectorOperationSpec struct {
	ConnectionID string
	ToolSlug     string
	ToolVersion  string
	Arguments    map[string]any
}

// LookupConnectorWriteDecisionReplay checks whether operationID was already
// used to create a connector_write confirmation card in roomID. Direct tool
// executions (including read-only tools and multi-step wrapped CLI commands
// that share one invocation-wide X-TeamHub-Operation-Id) are never reserved or
// stored in command_replays; only an existing connector_write decision card
// triggers replay or ErrIdempotencyConflict if write_policy later flips to
// always_allow.
func (s *Service) LookupConnectorWriteDecisionReplay(
	ctx context.Context,
	roomID, agentActorID, operationID string,
	requestHash []byte,
	spec ConnectorOperationSpec,
) (*CreateResult, bool, error) {
	if s == nil || s.pool == nil || roomID == "" || agentActorID == "" || operationID == "" {
		return nil, false, nil
	}
	key := idempotency.AgentKey(agentActorID, "createAgentMessage:"+roomID, operationID)
	record, storedHash, found, err := idempotency.Stored(ctx, s.pool, key)
	if err != nil || !found {
		return nil, false, err
	}
	if record.ResourceID == "" {
		return nil, false, nil
	}
	var decisionID string
	var rawRequest []byte
	err = s.pool.QueryRow(ctx, `SELECT id, request FROM decisions WHERE message_id=$1 AND kind='connector_write'`, record.ResourceID).Scan(&decisionID, &rawRequest)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, err
	}
	if !bytes.Equal(storedHash, requestHash) && !storedConnectorRequestMatches(rawRequest, spec) {
		return nil, false, ErrIdempotencyConflict
	}
	return &CreateResult{
		Status:     record.Status,
		Body:       record.Body,
		MessageID:  record.ResourceID,
		DecisionID: decisionID,
		Replay:     true,
	}, true, nil
}

func storedConnectorRequestMatches(rawRequest []byte, spec ConnectorOperationSpec) bool {
	var req ConnectorWriteRequest
	if json.Unmarshal(rawRequest, &req) != nil {
		return false
	}
	var storedAction struct {
		ToolSlug    string         `json:"tool_slug"`
		ToolVersion string         `json:"tool_version"`
		Arguments   map[string]any `json:"arguments"`
	}
	if json.Unmarshal(req.Action, &storedAction) != nil {
		return false
	}
	if strings.TrimSpace(req.ConnectionID) != strings.TrimSpace(spec.ConnectionID) ||
		strings.TrimSpace(storedAction.ToolSlug) != strings.TrimSpace(spec.ToolSlug) ||
		strings.TrimSpace(storedAction.ToolVersion) != strings.TrimSpace(spec.ToolVersion) {
		return false
	}
	left, leftOK := canonicalJSONBytes(storedAction.Arguments)
	right, rightOK := canonicalJSONBytes(spec.Arguments)
	return leftOK && rightOK && bytes.Equal(left, right)
}

func canonicalJSONBytes(value map[string]any) ([]byte, bool) {
	if value == nil {
		value = map[string]any{}
	}
	// Round-trip through JSON so json.Number and float64 compare identically.
	encoded, err := json.Marshal(value)
	if err != nil {
		return nil, false
	}
	var normalized any
	if json.Unmarshal(encoded, &normalized) != nil {
		return nil, false
	}
	canonical, err := json.Marshal(normalized)
	if err != nil {
		return nil, false
	}
	return canonical, true
}
