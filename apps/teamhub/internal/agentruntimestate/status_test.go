package agentruntimestate

import (
	"context"
	"errors"
	"reflect"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type activityLookup struct {
	store.DBTX
	latest string
	err    error
}

func (lookup activityLookup) QueryRow(context.Context, string, ...any) pgx.Row { return lookup }

func (lookup activityLookup) Scan(dest ...any) error {
	*dest[0].(*string) = lookup.latest
	return lookup.err
}

func TestPresentationActivityLifecycleConflicts(t *testing.T) {
	for _, tc := range []struct {
		latest string
		next   string
		err    error
		want   error
	}{
		{"", "activity.started", pgx.ErrNoRows, nil},
		{"activity.started", "activity.started", nil, ErrPresentationActivityLifecycle},
		{"", "activity.updated", pgx.ErrNoRows, ErrPresentationActivityLifecycle},
		{"activity.finished", "activity.finished", nil, ErrPresentationActivityLifecycle},
		{"activity.updated", "activity.finished", nil, nil},
		{"", "activity.updated", context.Canceled, context.Canceled},
		{"activity.finished", "activity.updated", context.Canceled, context.Canceled},
	} {
		queries := store.New(activityLookup{latest: tc.latest, err: tc.err})
		got := validatePresentationActivityLifecycle(t.Context(), queries, "run", normalizedPresentationEvent{EventType: tc.next, ActivityID: "activity"})
		if !errors.Is(got, tc.want) || errors.Is(got, ErrConflict) != errors.Is(tc.want, ErrPresentationActivityLifecycle) {
			t.Errorf("%q after %q: got %v, want %v", tc.next, tc.latest, got, tc.want)
		}
	}
	if !errors.Is(ErrPresentationLogStopped, ErrConflict) || errors.Is(ErrPresentationLogStopped, ErrPresentationActivityLifecycle) {
		t.Fatal("stopped status logs must be distinct from activity lifecycle conflicts")
	}
}

func TestOpenRuntimeStatusInitialSourcesMatchRollingDeployCompat(t *testing.T) {
	rows := []store.ListAgentLocalRunInputsRow{
		{
			InputID:     "in-initial",
			RunRelation: "initial",
			Payload:     []byte(`{"sourceInboxIds":["room:A"]}`),
		},
		{
			InputID:      "in-applied-steer",
			RunRelation:  "steer",
			SteerOutcome: pgtype.Text{String: "applied", Valid: true},
			Payload:      []byte(`{"sourceInboxIds":["thread:B"]}`),
		},
		{
			InputID:      "in-pending-steer",
			RunRelation:  "steer",
			SteerOutcome: pgtype.Text{String: "pending", Valid: true},
			Payload:      []byte(`{"sourceInboxIds":["thread:C"]}`),
		},
	}

	initialProv, err := runtimeStatusProvenance(rows)
	if err != nil {
		t.Fatalf("runtimeStatusProvenance: %v", err)
	}
	if !reflect.DeepEqual(initialProv.SourceInboxIDs, []string{"room:A"}) {
		t.Fatalf("initial provenance = %v, want [room:A]", initialProv.SourceInboxIDs)
	}

	// New Agent Services send initial-only provenance on both attempt 1 and retries.
	if !openRuntimeStatusInitialSourcesMatch([]string{"room:A"}, rows, initialProv, 1) {
		t.Fatal("attempt 1 must accept initial provenance")
	}
	if !openRuntimeStatusInitialSourcesMatch([]string{"room:A"}, rows, initialProv, 2) {
		t.Fatal("attempt 2 must accept initial provenance")
	}

	// Older Agent Services during TeamHub-first rolling deploy send initial + applied steers on retries.
	if openRuntimeStatusInitialSourcesMatch([]string{"room:A", "thread:B"}, rows, initialProv, 1) {
		t.Fatal("attempt 1 must reject applied-steer provenance expansion")
	}
	if !openRuntimeStatusInitialSourcesMatch([]string{"room:A", "thread:B"}, rows, initialProv, 2) {
		t.Fatal("attempt 2 must accept initial + applied steer provenance for rolling-deploy compatibility")
	}

	// Pending/unapplied steers and unrelated inboxes must always be rejected.
	if openRuntimeStatusInitialSourcesMatch([]string{"room:A", "thread:B", "thread:C"}, rows, initialProv, 2) {
		t.Fatal("attempt 2 must reject unapplied/pending steer inbox IDs")
	}
	if openRuntimeStatusInitialSourcesMatch([]string{"room:A", "room:OTHER"}, rows, initialProv, 2) {
		t.Fatal("attempt 2 must reject unrelated inbox IDs")
	}
}

func TestResolveRuntimeStatusRoomForDocumentInbox(t *testing.T) {
	for _, tc := range []struct {
		contextKind string
		wantErr     error
	}{
		{contextKind: "document"},
		{contextKind: "room", wantErr: ErrInvalid},
	} {
		t.Run(tc.contextKind, func(t *testing.T) {
			roomID, memberRoomID, publishable, err := resolveRuntimeStatusRoom(
				t.Context(), nil, contextRecord{ContextKind: tc.contextKind}, []string{"document:doc_1"},
			)
			if roomID != "" || memberRoomID != "" || publishable || !errors.Is(err, tc.wantErr) {
				t.Fatalf("resolved (%q, %q, %t, %v), want empty IDs, false, %v", roomID, memberRoomID, publishable, err, tc.wantErr)
			}
		})
	}
}
