package typedcard

import (
	"encoding/json"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestStoredConnectorRequestMatchesCanonicalJSONAndMismatches(t *testing.T) {
	t.Parallel()
	actionJSON, err := json.Marshal(map[string]any{
		"tool_slug":    "LINEAR_CREATE_ISSUE",
		"tool_version": "20261015_00",
		"arguments": map[string]any{
			"team_id":  "ENG",
			"priority": json.Number("2"),
			"nested":   map[string]any{"b": 1, "a": true},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	rawRequest, err := json.Marshal(ConnectorWriteRequest{
		ConnectionID: "connection_linear_1",
		ActionDigest: "sha256:abc",
		Action:       actionJSON,
	})
	if err != nil {
		t.Fatal(err)
	}

	matching := ConnectorOperationSpec{
		ConnectionID: " connection_linear_1 ",
		ToolSlug:     " LINEAR_CREATE_ISSUE ",
		ToolVersion:  "20261015_00",
		Arguments: map[string]any{
			"nested":   map[string]any{"a": true, "b": float64(1)},
			"priority": float64(2),
			"team_id":  "ENG",
		},
	}
	if !storedConnectorRequestMatches(rawRequest, matching) {
		t.Fatal("expected canonical JSON arguments and trimmed identifiers to match")
	}

	for name, spec := range map[string]ConnectorOperationSpec{
		"different connection": {
			ConnectionID: "connection_linear_2",
			ToolSlug:     "LINEAR_CREATE_ISSUE",
			ToolVersion:  "20261015_00",
			Arguments:    matching.Arguments,
		},
		"different tool": {
			ConnectionID: "connection_linear_1",
			ToolSlug:     "LINEAR_UPDATE_ISSUE",
			ToolVersion:  "20261015_00",
			Arguments:    matching.Arguments,
		},
		"different version": {
			ConnectionID: "connection_linear_1",
			ToolSlug:     "LINEAR_CREATE_ISSUE",
			ToolVersion:  "20261101_00",
			Arguments:    matching.Arguments,
		},
		"different arguments": {
			ConnectionID: "connection_linear_1",
			ToolSlug:     "LINEAR_CREATE_ISSUE",
			ToolVersion:  "20261015_00",
			Arguments:    map[string]any{"team_id": "ENG", "priority": float64(3)},
		},
	} {
		if storedConnectorRequestMatches(rawRequest, spec) {
			t.Fatalf("%s: expected mismatch, got match", name)
		}
	}

	if storedConnectorRequestMatches([]byte(`{bad json`), matching) {
		t.Fatal("expected malformed stored request to fail closed")
	}
}

func TestEncodeDecisionCardIncludesOutcomeCodesAndConnectionRememberCapability(t *testing.T) {
	t.Parallel()
	decider := store.Actor{ID: "actor_alice", Kind: "human", DisplayName: "Alice"}
	requester := store.Actor{ID: "actor_nova", Kind: "agent", DisplayName: "Nova"}
	record := store.MessageCard{CardType: "personal_notice", Intent: "decision_requested", Version: 2}

	writeView, _ := json.Marshal(ConnectorWriteView{
		Kind: "change", App: "linear", Title: "Create Linear issue", Tool: "LINEAR_CREATE_ISSUE", CanRemember: true,
	})
	for _, code := range []string{OutcomeCodeWithdrawnByAgent, OutcomeCodeStoppedByUser} {
		resultJSON, _ := json.Marshal(decisionStoredResult{OutcomeCode: code})
		encoded, err := encodeDecisionCard(record, decider, requester, nil, decisionRecord{
			ID:     "decision_1",
			Kind:   DecisionKindConnectorWrite,
			Status: "expired",
			View:   writeView,
			Result: resultJSON,
		})
		if err != nil {
			t.Fatalf("%s: %v", code, err)
		}
		var card map[string]any
		if err := json.Unmarshal(encoded, &card); err != nil {
			t.Fatalf("%s: %v", code, err)
		}
		if card["status"] != "expired" || card["outcome_code"] != code {
			t.Fatalf("%s: card=%s", code, encoded)
		}
	}

	connView, _ := json.Marshal(connectionView{Prompt: "Allow Nova to use GitHub", AppKey: "github"})
	encoded, err := encodeDecisionCard(record, decider, requester, nil, decisionRecord{
		ID:     "decision_auth_1",
		Kind:   DecisionKindConnectionAuth,
		Status: "pending",
		View:   connView,
	})
	if err != nil {
		t.Fatal(err)
	}
	var card map[string]any
	if err := json.Unmarshal(encoded, &card); err != nil {
		t.Fatal(err)
	}
	authView, ok := card["connection_auth"].(map[string]any)
	if !ok || authView["can_remember_active"] != true {
		t.Fatalf("expected can_remember_active=true in connection_auth view, got %s", encoded)
	}
}
