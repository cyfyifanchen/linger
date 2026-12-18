package localtools

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/clicredential"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

type stubCLICredentialLookup struct {
	install clicredential.Installation
	err     error
}

func (s stubCLICredentialLookup) Lookup(string, string) (clicredential.Installation, error) {
	return s.install, s.err
}

func makeImagePart(t *testing.T, mimeType string, payload []byte) json.RawMessage {
	t.Helper()
	raw, err := json.Marshal(map[string]string{
		"type":     "image",
		"mimeType": mimeType,
		"data":     base64.StdEncoding.EncodeToString(payload),
	})
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func writeTempAgentToken(t *testing.T, token string) string {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "cred")
	if err := privatefs.EnsureDir(dir); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "credential")
	if err := privatefs.WriteFile(path, []byte(token+"\n"), true); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestParseProgressScreenshotScope(t *testing.T) {
	cases := []struct {
		scope    string
		wantKind string
		wantID   string
		wantOK   bool
	}{
		{scope: `["meta","agent_1","room","room_42"]`, wantKind: "room", wantID: "room_42", wantOK: true},
		{scope: `["alter_ego","agent_1","task_99"]`, wantKind: "task", wantID: "task_99", wantOK: true},
		{scope: `["document","agent_1","doc_1"]`, wantOK: false},
		{scope: `["meta","agent_1","room",""]`, wantOK: false},
		{scope: `not-json`, wantOK: false},
		{scope: ``, wantOK: false},
	}
	for _, tc := range cases {
		kind, id, ok := parseProgressScreenshotScope(tc.scope)
		if ok != tc.wantOK || kind != tc.wantKind || id != tc.wantID {
			t.Errorf("parseProgressScreenshotScope(%q) = (%q, %q, %v), want (%q, %q, %v)",
				tc.scope, kind, id, ok, tc.wantKind, tc.wantID, tc.wantOK)
		}
	}
}

func TestSanitizeProgressSummary(t *testing.T) {
	if got := sanitizeProgressSummary("  Checking   PR #42\nrelease   checks  "); got != "Checking PR #42 release checks" {
		t.Fatalf("whitespace normalize = %q", got)
	}
	if got := sanitizeProgressSummary("Opening https://evil.com and www.evil.com for @Alice"); got != "Opening and for" {
		t.Fatalf("stripped URLs/mentions = %q", got)
	}
	if got := sanitizeProgressSummary("# **Exporting** `report` [now]"); got != "Exporting report now" {
		t.Fatalf("stripped markdown = %q", got)
	}
	if got := sanitizeProgressSummary("Open https&colon;//evil.com and www&#46;evil.com"); got != "Open and" {
		t.Fatalf("stripped html entity URLs = %q", got)
	}
	if got := sanitizeProgressSummary("1. Reviewing Q4 metrics & charts"); got != "Reviewing Q4 metrics & charts" {
		t.Fatalf("stripped ordered list prefix while keeping ampersand = %q", got)
	}
	if got := sanitizeProgressSummary("- - -"); got != "" {
		t.Fatalf("horizontal rule should become empty, got %q", got)
	}
	if got := sanitizeProgressSummary("https://only-url.example"); got != "" {
		t.Fatalf("URL-only summary should become empty, got %q", got)
	}
	long := strings.Repeat("a", progressScreenshotMaxSummaryRunes+25)
	if got := sanitizeProgressSummary(long); len([]rune(got)) != progressScreenshotMaxSummaryRunes || !strings.HasSuffix(got, "\u2026") {
		t.Fatalf("truncated len=%d got=%q", len([]rune(got)), got)
	}
	cjk := "\u6b63\u5728\u6253\u5f00\u8fd0\u7ef4\u770b\u677f\uff0c\u6838\u5bf9\u670d\u52a1\u72b6\u6001"
	if got := sanitizeProgressSummary(cjk); got != cjk {
		t.Fatalf("unicode summary = %q want %q", got, cjk)
	}
}

func TestProgressScreenshotPublisherAdaptiveCadenceMetadataAndCap(t *testing.T) {
	const testToken = "th_agent_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG"
	var (
		mu       sync.Mutex
		requests int
		lastHdr  http.Header
		metas    []map[string]any
		lastBody []byte
	)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/agent/v1/computer/progress-screenshot" {
			t.Errorf("unexpected path %q", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
			return
		}
		reader, err := r.MultipartReader()
		if err != nil {
			t.Errorf("multipart reader: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		metaPart, err := reader.NextPart()
		if err != nil || metaPart.FormName() != "metadata" {
			t.Errorf("expected metadata part, err=%v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		metaBytes, _ := io.ReadAll(metaPart)
		var meta map[string]any
		_ = json.Unmarshal(metaBytes, &meta)

		filePart, err := reader.NextPart()
		if err != nil || filePart.FormName() != "file" || filePart.FileName() != "screenshot" {
			t.Errorf("expected file part named screenshot, err=%v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		fileBytes, _ := io.ReadAll(filePart)

		mu.Lock()
		requests++
		lastHdr = r.Header.Clone()
		metas = append(metas, meta)
		lastBody = fileBytes
		mu.Unlock()

		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"accepted":true,"room_id":"room_1","message_id":"msg_1","document_id":"doc_1","document_version_id":"ver_1","replayed":false}`))
	}))
	defer server.Close()

	tokenPath := writeTempAgentToken(t, testToken)
	m := &Manager{
		options: Options{
			CLICredentials: stubCLICredentialLookup{
				install: clicredential.Installation{
					CredentialPath: tokenPath,
					Profile: clicredential.Profile{
						URL:      server.URL,
						TenantID: "tenant_1",
						AgentID:  "agent_1",
					},
				},
			},
		},
	}
	spec := provider.OperationSpec{
		TenantID:        "tenant_1",
		AgentID:         "agent_1",
		ScopeID:         `["alter_ego","agent_1","task_77"]`,
		ExecutionRunRef: "run_123",
		TaskID:          "op_1",
	}
	pub := m.newProgressScreenshotPublisher(context.Background(), spec)
	if pub == nil {
		t.Fatal("expected publisher to initialize for alter_ego task scope")
	}
	defer pub.Close()

	clock := time.Date(2026, 12, 18, 2, 0, 0, 0, time.UTC)
	pub.now = func() time.Time { return clock }
	pub.fastFrames = 2
	pub.maxCount = 3

	frame1 := []byte{0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02}
	frame2 := []byte{0xff, 0xd8, 0xff, 0xe0, 0x03, 0x04}
	frame3 := []byte{0xff, 0xd8, 0xff, 0xe0, 0x05, 0x06}
	frame4 := []byte{0xff, 0xd8, 0xff, 0xe0, 0x07, 0x08}

	// 1. First frame uploads immediately with sanitized summary.
	pub.MaybePublish(makeImagePart(t, "image/jpeg", frame1), "Opening release dashboard")
	pub.Wait()

	mu.Lock()
	if requests != 1 {
		t.Fatalf("requests=%d want 1", requests)
	}
	if got := lastHdr.Get("Authorization"); got != "Bearer "+testToken {
		t.Fatalf("Authorization=%q", got)
	}
	if got := lastHdr.Get("X-TeamHub-Context-Kind"); got != "task" {
		t.Fatalf("Context-Kind=%q want task", got)
	}
	if got := lastHdr.Get("X-TeamHub-Context-Id"); got != "task_77" {
		t.Fatalf("Context-Id=%q want task_77", got)
	}
	if got := lastHdr.Get("X-TeamHub-Run-Id"); got != "" {
		t.Fatalf("Run-Id=%q want empty", got)
	}
	sum1 := sha256.Sum256(frame1)
	if metas[0]["sha256"] != hex.EncodeToString(sum1[:]) || len(lastBody) != len(frame1) ||
		metas[0]["summary"] != "Opening release dashboard" {
		t.Fatalf("unexpected frame1 metadata: %+v", metas[0])
	}
	mu.Unlock()

	// 2. Different frame within 12s fast interval is skipped.
	clock = clock.Add(5 * time.Second)
	pub.MaybePublish(makeImagePart(t, "image/jpeg", frame2), "Skipped throttled frame")
	pub.Wait()
	if requests != 1 {
		t.Fatalf("throttled frame should be skipped, requests=%d", requests)
	}

	// 3. Identical frame after 12s is deduplicated.
	clock = clock.Add(10 * time.Second)
	pub.MaybePublish(makeImagePart(t, "image/jpeg", frame1), "Duplicate frame")
	pub.Wait()
	if requests != 1 {
		t.Fatalf("duplicate frame should be skipped, requests=%d", requests)
	}

	// 4. Frame 2 uploads after 12s with empty summary (image-only) and switches cadence to 30s.
	pub.MaybePublish(makeImagePart(t, "image/jpeg", frame2), "")
	pub.Wait()
	mu.Lock()
	if requests != 2 {
		t.Fatalf("unexpected frame2 count: requests=%d", requests)
	}
	if _, hasSummary := metas[1]["summary"]; hasSummary {
		t.Fatalf("empty summary should be omitted for image-only message, got %+v", metas[1])
	}
	mu.Unlock()

	// 5. Only 15s after frame 2 is skipped because adaptive cadence switched to 30s!
	clock = clock.Add(15 * time.Second)
	pub.MaybePublish(makeImagePart(t, "image/jpeg", frame3), "Too soon in slow phase")
	pub.Wait()
	if requests != 2 {
		t.Fatalf("frame3 at +15s should wait for 30s slow interval, requests=%d", requests)
	}

	// 6. +16s more (31s total) -> frame 3 uploads with summary (reaches maxCount=3).
	clock = clock.Add(16 * time.Second)
	pub.MaybePublish(makeImagePart(t, "image/jpeg", frame3), "Checking final sign-off checklist")
	pub.Wait()
	mu.Lock()
	if requests != 3 || metas[2]["summary"] != "Checking final sign-off checklist" {
		t.Fatalf("unexpected frame3 state: requests=%d metas=%+v", requests, metas)
	}
	mu.Unlock()

	// 7. Frame 4 after 60s is blocked by maxCount=3.
	clock = clock.Add(60 * time.Second)
	pub.MaybePublish(makeImagePart(t, "image/jpeg", frame4), "Over cap")
	pub.Wait()
	if requests != 3 {
		t.Fatalf("cap should prevent fourth upload, requests=%d", requests)
	}
}

func TestProgressScreenshotPublisherBackoffAttemptCapAndPermanentDisable(t *testing.T) {
	const testToken = "th_agent_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG"
	var redirectHits atomic.Int32
	redirectTarget := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		redirectHits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer redirectTarget.Close()

	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch calls.Add(1) {
		case 1:
			http.Redirect(w, r, redirectTarget.URL, http.StatusFound)
		case 2:
			w.WriteHeader(http.StatusTooManyRequests)
		default:
			w.WriteHeader(http.StatusServiceUnavailable)
		}
	}))
	defer server.Close()

	tokenPath := writeTempAgentToken(t, testToken)
	m := &Manager{
		options: Options{
			CLICredentials: stubCLICredentialLookup{
				install: clicredential.Installation{
					CredentialPath: tokenPath,
					Profile: clicredential.Profile{
						URL:      server.URL,
						TenantID: "tenant_1",
						AgentID:  "agent_1",
					},
				},
			},
		},
	}
	pub := m.newProgressScreenshotPublisher(context.Background(), provider.OperationSpec{
		TenantID: "tenant_1",
		AgentID:  "agent_1",
		ScopeID:  `["meta","agent_1","room","room_9"]`,
	})
	defer pub.Close()

	clock := time.Date(2026, 12, 18, 2, 0, 0, 0, time.UTC)
	pub.now = func() time.Time { return clock }
	pub.maxAttempts = 3

	frame1 := []byte{0xff, 0xd8, 0xff, 0xe0, 0xaa}
	frame2 := []byte{0xff, 0xd8, 0xff, 0xe0, 0xbb}
	frame3 := []byte{0xff, 0xd8, 0xff, 0xe0, 0xcc}
	frame4 := []byte{0xff, 0xd8, 0xff, 0xe0, 0xdd}

	pub.MaybePublish(makeImagePart(t, "image/jpeg", frame1), "")
	pub.Wait()
	if redirectHits.Load() != 0 {
		t.Fatalf("publisher followed redirect and leaked bearer token")
	}

	clock = clock.Add(12 * time.Second)
	pub.MaybePublish(makeImagePart(t, "image/jpeg", frame2), "")
	pub.Wait()
	if calls.Load() != 2 {
		t.Fatalf("calls=%d want 2", calls.Load())
	}

	clock = clock.Add(15 * time.Second)
	pub.MaybePublish(makeImagePart(t, "image/jpeg", frame3), "")
	pub.Wait()
	if calls.Load() != 2 {
		t.Fatalf("exponential backoff should skip retry at +15s, calls=%d", calls.Load())
	}

	clock = clock.Add(10 * time.Second)
	pub.MaybePublish(makeImagePart(t, "image/jpeg", frame3), "")
	pub.Wait()
	if calls.Load() != 3 {
		t.Fatalf("calls=%d want 3", calls.Load())
	}

	clock = clock.Add(5 * time.Minute)
	pub.MaybePublish(makeImagePart(t, "image/jpeg", frame4), "")
	pub.Wait()
	if calls.Load() != 3 {
		t.Fatalf("attempt cap should stop further retries, calls=%d", calls.Load())
	}
}

func TestProgressScreenshotPublisherDisablesOn401And403And404(t *testing.T) {
	const testToken = "th_agent_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG"
	for _, status := range []int{http.StatusUnauthorized, http.StatusForbidden, http.StatusNotFound} {
		t.Run(http.StatusText(status), func(t *testing.T) {
			var calls atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				w.WriteHeader(status)
			}))
			defer server.Close()

			tokenPath := writeTempAgentToken(t, testToken)
			m := &Manager{
				options: Options{
					CLICredentials: stubCLICredentialLookup{
						install: clicredential.Installation{
							CredentialPath: tokenPath,
							Profile: clicredential.Profile{
								URL:      server.URL,
								TenantID: "tenant_1",
								AgentID:  "agent_1",
							},
						},
					},
				},
			}
			pub := m.newProgressScreenshotPublisher(context.Background(), provider.OperationSpec{
				TenantID: "tenant_1",
				AgentID:  "agent_1",
				ScopeID:  `["meta","agent_1","room","room_9"]`,
			})
			defer pub.Close()

			clock := time.Date(2026, 12, 18, 2, 0, 0, 0, time.UTC)
			pub.now = func() time.Time { return clock }

			pub.MaybePublish(makeImagePart(t, "image/jpeg", []byte{0xff, 0xd8, 0xff, 0xe0, 0x01}), "")
			pub.Wait()
			clock = clock.Add(2 * time.Minute)
			pub.MaybePublish(makeImagePart(t, "image/jpeg", []byte{0xff, 0xd8, 0xff, 0xe0, 0x02}), "")
			pub.Wait()

			if calls.Load() != 1 {
				t.Fatalf("status %d should disable publisher after first call, calls=%d", status, calls.Load())
			}
		})
	}
}
