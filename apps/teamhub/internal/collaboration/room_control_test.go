package collaboration

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestSubtractRoomIDs(t *testing.T) {
	if got := subtractRoomIDs(nil, []string{"a"}); got == nil || len(got) != 0 {
		t.Fatalf("nil ids = %v", got)
	}
	if got := subtractRoomIDs([]string{"a", "b"}, nil); !slices.Equal(got, []string{"a", "b"}) {
		t.Fatalf("no exclude = %v", got)
	}
	if got := subtractRoomIDs([]string{"a", "b", "c"}, []string{"b"}); !slices.Equal(got, []string{"a", "c"}) {
		t.Fatalf("subtract = %v", got)
	}
}

type recordedRoomPresenceExec struct {
	notifications []realtime.Notification
}

func (r *recordedRoomPresenceExec) Exec(_ context.Context, _ string, args ...any) (pgconn.CommandTag, error) {
	if len(args) >= 2 {
		if payload, ok := args[1].(string); ok {
			notification, err := realtime.DecodeNotification([]byte(payload))
			if err != nil {
				return pgconn.CommandTag{}, err
			}
			r.notifications = append(r.notifications, notification)
		}
	}
	return pgconn.CommandTag{}, nil
}

func TestNotifyRoomPresenceContextsIntentAndMultiAgentDowngrade(t *testing.T) {
	t.Run("single-Agent compose emits context.prepare.compose", func(t *testing.T) {
		exec := &recordedRoomPresenceExec{}
		sent := notifyRoomPresenceContexts(context.Background(), exec, "room-1", []string{"ctx-1"}, RoomPresenceIntentCompose, nil)
		if sent != 1 || len(exec.notifications) != 1 {
			t.Fatalf("sent=%d notifications=%+v", sent, exec.notifications)
		}
		if exec.notifications[0].Kind != realtime.ContextPrepareComposeKind || exec.notifications[0].ResourceID != "ctx-1" {
			t.Fatalf("got %+v, want compose for ctx-1", exec.notifications[0])
		}
	})

	t.Run("multi-Agent compose downgrades to browse context.prepare", func(t *testing.T) {
		exec := &recordedRoomPresenceExec{}
		sent := notifyRoomPresenceContexts(context.Background(), exec, "room-2", []string{"ctx-1", "ctx-2"}, RoomPresenceIntentCompose, nil)
		if sent != 2 || len(exec.notifications) != 2 {
			t.Fatalf("sent=%d notifications=%+v", sent, exec.notifications)
		}
		for i, n := range exec.notifications {
			if n.Kind != realtime.ContextPrepareKind {
				t.Fatalf("notification[%d]=%+v, want browse %q", i, n, realtime.ContextPrepareKind)
			}
		}
	})

	t.Run("browse always emits context.prepare", func(t *testing.T) {
		exec := &recordedRoomPresenceExec{}
		sent := notifyRoomPresenceContexts(context.Background(), exec, "room-3", []string{"ctx-1"}, RoomPresenceIntentBrowse, nil)
		if sent != 1 || len(exec.notifications) != 1 || exec.notifications[0].Kind != realtime.ContextPrepareKind {
			t.Fatalf("sent=%d notifications=%+v", sent, exec.notifications)
		}
	})
}

type roomPresencePrepareDB struct {
	store.DBTX
	recorded   recordedRoomPresenceExec
	recipients [][]any
	preparable [][]any
}

func (db *roomPresencePrepareDB) Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error) {
	return db.recorded.Exec(ctx, sql, args...)
}

func (db *roomPresencePrepareDB) Query(_ context.Context, query string, _ ...any) (pgx.Rows, error) {
	switch {
	case strings.Contains(query, "-- name: ListRoomPresenceRecipients "):
		return &threadBatchRows{values: db.recipients}, nil
	case strings.Contains(query, "-- name: ListPresencePreparableContextKeys "):
		return &threadBatchRows{values: db.preparable}, nil
	default:
		return nil, fmt.Errorf("unexpected query: %s", query)
	}
}

func TestPrepareRoomPresenceContextsWithIntentMultiAgentDowngrade(t *testing.T) {
	t.Run("2 matched recipients narrowed to 1 preparable key downgrades compose to context.prepare", func(t *testing.T) {
		db := &roomPresencePrepareDB{
			recipients: [][]any{
				{"ctx-active", "agent-1"},
				{"ctx-revoked", "agent-2"},
			},
			preparable: [][]any{
				{"ctx-active"},
			},
		}
		svc := &Service{queries: store.New(db), notifyDB: db}
		sent, err := svc.PrepareRoomPresenceContextsWithIntent(t.Context(), "room-multi", nil, RoomPresenceIntentCompose)
		if err != nil {
			t.Fatalf("PrepareRoomPresenceContextsWithIntent err=%v", err)
		}
		if sent != 1 || len(db.recorded.notifications) != 1 {
			t.Fatalf("sent=%d notifications=%+v, want 1", sent, db.recorded.notifications)
		}
		if db.recorded.notifications[0].Kind != realtime.ContextPrepareKind || db.recorded.notifications[0].ResourceID != "ctx-active" {
			t.Fatalf("got %+v, want browse %q for ctx-active", db.recorded.notifications[0], realtime.ContextPrepareKind)
		}
	})

	t.Run("1 matched recipient narrowed to 1 preparable key emits context.prepare.compose", func(t *testing.T) {
		db := &roomPresencePrepareDB{
			recipients: [][]any{
				{"ctx-only", "agent-1"},
			},
			preparable: [][]any{
				{"ctx-only"},
			},
		}
		svc := &Service{queries: store.New(db), notifyDB: db}
		sent, err := svc.PrepareRoomPresenceContextsWithIntent(t.Context(), "room-single", nil, RoomPresenceIntentCompose)
		if err != nil {
			t.Fatalf("PrepareRoomPresenceContextsWithIntent err=%v", err)
		}
		if sent != 1 || len(db.recorded.notifications) != 1 {
			t.Fatalf("sent=%d notifications=%+v, want 1", sent, db.recorded.notifications)
		}
		if db.recorded.notifications[0].Kind != realtime.ContextPrepareComposeKind || db.recorded.notifications[0].ResourceID != "ctx-only" {
			t.Fatalf("got %+v, want compose %q for ctx-only", db.recorded.notifications[0], realtime.ContextPrepareComposeKind)
		}
	})
}
