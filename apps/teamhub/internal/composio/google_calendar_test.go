package composio

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestGoogleCalendarImportsExplicitlyZonedLocalTimes(t *testing.T) {
	for _, tc := range []struct {
		name             string
		calendarTimeZone string
		eventJSON        string
		wantDay          string
		wantError        bool
	}{
		{
			name:             "cancelled event falls back to calendar-local update date",
			calendarTimeZone: "Asia/Shanghai",
			eventJSON:        `{"id":"event","status":"cancelled","updated":"2026-12-06T16:30:00Z","created":"2026-12-05T08:00:00Z"}`,
			wantDay:          "2026-12-07",
		},
		{
			name:             "cancelled event falls back to calendar-local creation date",
			calendarTimeZone: "America/New_York",
			eventJSON:        `{"id":"event","status":"cancelled","created":"2026-12-07T01:00:00Z"}`,
			wantDay:          "2026-12-06",
		},
		{
			name:             "missing calendar timezone keeps the UTC fallback date",
			calendarTimeZone: "",
			eventJSON:        `{"id":"event","status":"cancelled","updated":"2026-12-06T16:30:00Z"}`,
			wantDay:          "2026-12-06",
		},
		{
			name:             "Local calendar timezone rejected on fallback date",
			calendarTimeZone: "Local",
			eventJSON:        `{"id":"event","status":"cancelled","updated":"2026-12-06T16:30:00Z"}`,
			wantError:        true,
		},
		{
			name:             "local start",
			calendarTimeZone: "UTC",
			eventJSON:        `{"id":"event","status":"confirmed","start":{"dateTime":"2026-12-07T00:30:00","timeZone":"Asia/Shanghai"}}`,
			wantDay:          "2026-12-07",
		},
		{
			name:             "fractional local start",
			calendarTimeZone: "UTC",
			eventJSON:        `{"id":"event","status":"confirmed","start":{"dateTime":"2026-12-07T00:30:00.125","timeZone":"Asia/Shanghai"}}`,
			wantDay:          "2026-12-07",
		},
		{
			name:             "cancelled instance local originalStartTime",
			calendarTimeZone: "UTC",
			eventJSON:        `{"id":"event","status":"cancelled","originalStartTime":{"dateTime":"2026-12-07T00:30:00","timeZone":"America/New_York"}}`,
			wantDay:          "2026-12-07",
		},
		{
			name:             "cancelled instance fractional originalStartTime",
			calendarTimeZone: "UTC",
			eventJSON:        `{"id":"event","status":"cancelled","originalStartTime":{"dateTime":"2026-12-07T00:30:00.25","timeZone":"America/New_York"}}`,
			wantDay:          "2026-12-07",
		},
		{
			name:             "explicit offset with event timezone",
			calendarTimeZone: "UTC",
			eventJSON:        `{"id":"event","status":"confirmed","start":{"dateTime":"2026-12-06T16:30:00Z","timeZone":"Asia/Shanghai"}}`,
			wantDay:          "2026-12-07",
		},
		{
			name:             "explicit offset with calendar fallback timezone",
			calendarTimeZone: "Asia/Shanghai",
			eventJSON:        `{"id":"event","status":"confirmed","start":{"dateTime":"2026-12-06T16:30:00Z"}}`,
			wantDay:          "2026-12-07",
		},
		{
			name:             "repeated DST fall-back local time",
			calendarTimeZone: "UTC",
			eventJSON:        `{"id":"event","status":"confirmed","start":{"dateTime":"2026-11-01T01:30:00","timeZone":"America/New_York"}}`,
			wantDay:          "2026-11-01",
		},
		{
			name:             "nonexistent DST spring-forward gap",
			calendarTimeZone: "UTC",
			eventJSON:        `{"id":"event","status":"confirmed","start":{"dateTime":"2026-03-08T02:30:00","timeZone":"America/New_York"}}`,
			wantError:        true,
		},
		{
			name:             "skipped midnight DST spring-forward gap",
			calendarTimeZone: "UTC",
			eventJSON:        `{"id":"event","status":"confirmed","start":{"dateTime":"2018-11-04T00:30:00","timeZone":"America/Sao_Paulo"}}`,
			wantError:        true,
		},
		{
			name:             "missing explicit zone even with calendar timezone",
			calendarTimeZone: "Asia/Shanghai",
			eventJSON:        `{"id":"event","status":"confirmed","start":{"dateTime":"2026-12-07T00:30:00"}}`,
			wantError:        true,
		},
		{
			name:             "whitespace explicit zone",
			calendarTimeZone: "UTC",
			eventJSON:        `{"id":"event","status":"confirmed","start":{"dateTime":"2026-12-07T00:30:00","timeZone":"   "}}`,
			wantError:        true,
		},
		{
			name:             "invalid zone",
			calendarTimeZone: "UTC",
			eventJSON:        `{"id":"event","status":"confirmed","start":{"dateTime":"2026-12-07T00:30:00","timeZone":"Invalid/Zone"}}`,
			wantError:        true,
		},
		{
			name:             "Local zone rejected on offsetless start",
			calendarTimeZone: "UTC",
			eventJSON:        `{"id":"event","status":"confirmed","start":{"dateTime":"2026-12-07T00:30:00","timeZone":"Local"}}`,
			wantError:        true,
		},
		{
			name:             "lowercase local zone rejected on offsetless start",
			calendarTimeZone: "UTC",
			eventJSON:        `{"id":"event","status":"confirmed","start":{"dateTime":"2026-12-07T00:30:00","timeZone":"local"}}`,
			wantError:        true,
		},
		{
			name:             "uppercase LOCAL zone rejected on offsetless start",
			calendarTimeZone: "UTC",
			eventJSON:        `{"id":"event","status":"confirmed","start":{"dateTime":"2026-12-07T00:30:00","timeZone":"LOCAL"}}`,
			wantError:        true,
		},
		{
			name:             "Local zone rejected on RFC3339 event timezone",
			calendarTimeZone: "UTC",
			eventJSON:        `{"id":"event","status":"confirmed","start":{"dateTime":"2026-12-06T16:30:00Z","timeZone":"Local"}}`,
			wantError:        true,
		},
		{
			name:             "Local calendar timezone rejected on RFC3339 fallback",
			calendarTimeZone: "Local",
			eventJSON:        `{"id":"event","status":"confirmed","start":{"dateTime":"2026-12-06T16:30:00Z"}}`,
			wantError:        true,
		},
		{
			name:             "comma fractional seconds rejected",
			calendarTimeZone: "UTC",
			eventJSON:        `{"id":"event","status":"confirmed","start":{"dateTime":"2026-12-07T00:30:00,125","timeZone":"Asia/Shanghai"}}`,
			wantError:        true,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				data := json.RawMessage(`{"items":[` + tc.eventJSON + `]}`)
				_ = json.NewEncoder(w).Encode(proxyResponse{Status: http.StatusOK, Data: data})
			}))
			defer server.Close()

			client, err := newTestClient(Config{BaseURL: server.URL, APIKey: "key", HTTPClient: server.Client(), RetryLimit: -1})
			if err != nil {
				t.Fatal(err)
			}
			page, err := client.ListGoogleCalendarEvents(
				context.Background(),
				"account",
				"calendar",
				"",
				time.Date(2018, 1, 1, 0, 0, 0, 0, time.UTC),
				time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC),
				100,
			)
			if err != nil {
				t.Fatal(err)
			}
			documents, err := RenderGoogleCalendarDocumentsWithLimits(
				GoogleCalendarIdentity{CalendarID: "calendar"},
				map[string]GoogleCalendar{"calendar": {ID: "calendar", TimeZone: tc.calendarTimeZone}},
				map[string][]GoogleCalendarEvent{"calendar": page.Events},
				DefaultAppImportLimits(),
			)
			if tc.wantError {
				if err == nil {
					t.Fatalf("invalid local time produced documents: %+v", documents)
				}
				return
			}
			if err != nil || len(documents) != 1 {
				t.Fatalf("documents=%d err=%v", len(documents), err)
			}
			if want := "google_calendar:calendar:" + tc.wantDay; documents[0].RemoteID != want {
				t.Errorf("import day = %q; want %q", documents[0].RemoteID, want)
			}
		})
	}
}
