package app

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentsendmessage"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

type stubScreenshotAuth struct {
	auth agentauth.Authorization
	err  error
}

func (s stubScreenshotAuth) Authorize(context.Context, string, string) (agentauth.Authorization, error) {
	return s.auth, s.err
}

func (s stubScreenshotAuth) AuthorizeInTx(context.Context, pgx.Tx, string, string) (agentauth.Authorization, error) {
	return s.auth, s.err
}

type stubScreenshotSender struct {
	last   agentsendmessage.ComputerScreenshotInput
	result agentsendmessage.ComputerScreenshotResult
	err    error
}

func (s *stubScreenshotSender) Send(context.Context, string, agentsendmessage.Input) (agentsendmessage.Result, error) {
	return agentsendmessage.Result{}, nil
}

func (s *stubScreenshotSender) CreateTeamMd(context.Context, string, agentsendmessage.CreateTeamMdInput) (agentsendmessage.TeamMdResult, error) {
	return agentsendmessage.TeamMdResult{}, nil
}

func (s *stubScreenshotSender) PostComputerScreenshot(_ context.Context, _ string, input agentsendmessage.ComputerScreenshotInput) (agentsendmessage.ComputerScreenshotResult, error) {
	s.last = input
	return s.result, s.err
}

type memoryObjectStore struct {
	artifactstore.ObjectStore
	objects map[string][]byte
	deleted []string
	putErr  error
}

func (m *memoryObjectStore) Put(_ context.Context, content io.Reader) (artifactstore.Object, error) {
	if m.putErr != nil {
		return artifactstore.Object{}, m.putErr
	}
	data, err := io.ReadAll(content)
	if err != nil {
		return artifactstore.Object{}, err
	}
	sum := sha256.Sum256(data)
	key := "obj_" + hex.EncodeToString(sum[:8])
	if m.objects == nil {
		m.objects = map[string][]byte{}
	}
	m.objects[key] = data
	return artifactstore.Object{Key: key, Size: int64(len(data)), SHA256: sum}, nil
}

func (m *memoryObjectStore) Head(_ context.Context, key string) (artifactstore.Object, error) {
	data, ok := m.objects[key]
	if !ok {
		return artifactstore.Object{}, os.ErrNotExist
	}
	sum := sha256.Sum256(data)
	return artifactstore.Object{Key: key, Size: int64(len(data)), SHA256: sum}, nil
}

func (m *memoryObjectStore) Open(_ context.Context, key string) (io.ReadCloser, error) {
	data, ok := m.objects[key]
	if !ok {
		return nil, os.ErrNotExist
	}
	return io.NopCloser(bytes.NewReader(data)), nil
}

func (m *memoryObjectStore) Delete(_ context.Context, key string) error {
	delete(m.objects, key)
	m.deleted = append(m.deleted, key)
	return nil
}

func (m *memoryObjectStore) AvailableBytes() (int64, error) {
	return 1 << 30, nil
}

func (m *memoryObjectStore) MaxBytes() int64 {
	return 50 << 20
}

func buildScreenshotMultipartRequest(t *testing.T, metadata map[string]any, filePartName string, fileBytes []byte) *http.Request {
	t.Helper()
	var buf bytes.Buffer
	writer := multipart.NewWriter(&buf)
	metaJSON, err := json.Marshal(metadata)
	if err != nil {
		t.Fatal(err)
	}
	if err := writer.WriteField("metadata", string(metaJSON)); err != nil {
		t.Fatal(err)
	}
	part, err := writer.CreateFormFile("file", filePartName)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := part.Write(fileBytes); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/computer/progress-screenshot", &buf)
	req.Header.Set("Content-Type", writer.FormDataContentType())
	req.Header.Set("Authorization", "Bearer th_agent_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG")
	return req
}

func TestPostAgentComputerProgressScreenshotSuccess(t *testing.T) {
	gin.SetMode(gin.TestMode)
	jpegBytes := []byte{0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 'J', 'F', 'I', 'F', 0x00}
	sum := sha256.Sum256(jpegBytes)
	digest := hex.EncodeToString(sum[:])
	invID := "agent-invocation-sha256:" + digest

	store := &memoryObjectStore{}
	sender := &stubScreenshotSender{
		result: agentsendmessage.ComputerScreenshotResult{
			Accepted:          true,
			RoomID:            "room_1",
			MessageID:         "message_1",
			DocumentID:        "document_1",
			DocumentVersionID: "document_version_1",
		},
	}
	a := &App{
		agentAuth:         stubScreenshotAuth{auth: agentauth.Authorization{RoomID: "room_1"}},
		agentSendMessages: sender,
		artifacts:         store,
	}

	req := buildScreenshotMultipartRequest(t, map[string]any{
		"invocation_id": invID,
		"media_type":    "image/jpeg",
		"size_bytes":    len(jpegBytes),
		"sha256":        digest,
		"summary":       "Checking release dashboard",
	}, "screenshot", jpegBytes)
	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	c.Request = req

	a.postAgentComputerProgressScreenshot(c)

	if recorder.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	if sender.last.ObjectKey == "" || sender.last.SHA256 != digest || sender.last.Summary != "Checking release dashboard" {
		t.Fatalf("unexpected forwarded input: %+v", sender.last)
	}
	if len(store.deleted) != 0 {
		t.Fatalf("expected committed object not to be deleted, deleted=%v", store.deleted)
	}
}

func TestPostAgentComputerProgressScreenshotRejectsCaptionAndThreadFields(t *testing.T) {
	gin.SetMode(gin.TestMode)
	jpegBytes := []byte{0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10}
	sum := sha256.Sum256(jpegBytes)
	digest := hex.EncodeToString(sum[:])
	invID := "agent-invocation-sha256:" + digest

	for _, field := range []string{"caption", "thread_id"} {
		t.Run(field, func(t *testing.T) {
			store := &memoryObjectStore{}
			a := &App{
				agentAuth:         stubScreenshotAuth{auth: agentauth.Authorization{RoomID: "room_1"}},
				agentSendMessages: &stubScreenshotSender{},
				artifacts:         store,
			}
			meta := map[string]any{
				"invocation_id": invID,
				"media_type":    "image/jpeg",
				"size_bytes":    len(jpegBytes),
				"sha256":        digest,
				field:           "disallowed",
			}
			req := buildScreenshotMultipartRequest(t, meta, "screenshot", jpegBytes)
			recorder := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(recorder)
			c.Request = req

			a.postAgentComputerProgressScreenshot(c)

			if recorder.Code != http.StatusBadRequest {
				t.Fatalf("field %s: status=%d want 400 body=%s", field, recorder.Code, recorder.Body.String())
			}
			if len(store.objects) != 0 {
				t.Fatalf("expected rejected metadata not to stage bytes")
			}
		})
	}
}

func TestPostAgentComputerProgressScreenshotRateLimited(t *testing.T) {
	gin.SetMode(gin.TestMode)
	jpegBytes := []byte{0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10}
	sum := sha256.Sum256(jpegBytes)
	digest := hex.EncodeToString(sum[:])
	invID := "agent-invocation-sha256:" + digest

	store := &memoryObjectStore{}
	a := &App{
		agentAuth:         stubScreenshotAuth{auth: agentauth.Authorization{RoomID: "room_1"}},
		agentSendMessages: &stubScreenshotSender{err: agentsendmessage.ErrRateLimited},
		artifacts:         store,
	}

	req := buildScreenshotMultipartRequest(t, map[string]any{
		"invocation_id": invID,
		"media_type":    "image/jpeg",
		"size_bytes":    len(jpegBytes),
		"sha256":        digest,
	}, "screenshot", jpegBytes)
	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	c.Request = req

	a.postAgentComputerProgressScreenshot(c)

	if recorder.Code != http.StatusTooManyRequests {
		t.Fatalf("status=%d want 429 body=%s", recorder.Code, recorder.Body.String())
	}
	if recorder.Header().Get("Retry-After") != "10" {
		t.Fatalf("Retry-After=%q want 10", recorder.Header().Get("Retry-After"))
	}
	assertAgentSendMessageErrorCode(t, recorder.Body.Bytes(), teamhubagentapi.AgentApiErrorCodeRateLimited)
}

func TestPostAgentComputerProgressScreenshotRejectsNonImageMagic(t *testing.T) {
	gin.SetMode(gin.TestMode)
	htmlBytes := []byte("<html><script>alert(1)</script></html>")
	sum := sha256.Sum256(htmlBytes)
	digest := hex.EncodeToString(sum[:])
	invID := "agent-invocation-sha256:" + digest

	store := &memoryObjectStore{}
	sender := &stubScreenshotSender{}
	a := &App{
		agentAuth:         stubScreenshotAuth{auth: agentauth.Authorization{RoomID: "room_1"}},
		agentSendMessages: sender,
		artifacts:         store,
	}

	req := buildScreenshotMultipartRequest(t, map[string]any{
		"invocation_id": invID,
		"media_type":    "image/jpeg",
		"size_bytes":    len(htmlBytes),
		"sha256":        digest,
	}, "screenshot", htmlBytes)
	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	c.Request = req

	a.postAgentComputerProgressScreenshot(c)

	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("status=%d want 400 body=%s", recorder.Code, recorder.Body.String())
	}
	if len(store.objects) != 0 {
		t.Fatalf("expected non-image payload not to be staged, objects=%v", store.objects)
	}
}

func TestPostAgentComputerProgressScreenshotCleansUpOnDigestMismatch(t *testing.T) {
	gin.SetMode(gin.TestMode)
	jpegBytes := []byte{0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10}
	wrongSum := sha256.Sum256([]byte("different"))
	wrongDigest := hex.EncodeToString(wrongSum[:])
	invID := "agent-invocation-sha256:" + wrongDigest

	store := &memoryObjectStore{}
	sender := &stubScreenshotSender{}
	a := &App{
		agentAuth:         stubScreenshotAuth{auth: agentauth.Authorization{RoomID: "room_1"}},
		agentSendMessages: sender,
		artifacts:         store,
	}

	req := buildScreenshotMultipartRequest(t, map[string]any{
		"invocation_id": invID,
		"media_type":    "image/jpeg",
		"size_bytes":    len(jpegBytes),
		"sha256":        wrongDigest,
	}, "screenshot", jpegBytes)
	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	c.Request = req

	a.postAgentComputerProgressScreenshot(c)

	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("status=%d want 400 body=%s", recorder.Code, recorder.Body.String())
	}
	if len(store.objects) != 0 || len(store.deleted) != 1 {
		t.Fatalf("expected staged object cleanup on mismatch, objects=%v deleted=%v", store.objects, store.deleted)
	}
}

func TestPostAgentComputerProgressScreenshotPayloadTooLarge(t *testing.T) {
	gin.SetMode(gin.TestMode)
	jpegBytes := []byte{0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10}
	sum := sha256.Sum256(jpegBytes)
	digest := hex.EncodeToString(sum[:])
	invID := "agent-invocation-sha256:" + digest

	for _, tc := range []struct {
		name   string
		putErr error
	}{
		{name: "max bytes error", putErr: &http.MaxBytesError{Limit: agentsendmessage.MaxComputerScreenshotBytes}},
		{name: "artifact store too large", putErr: artifactstore.ErrTooLarge},
	} {
		t.Run(tc.name, func(t *testing.T) {
			store := &memoryObjectStore{putErr: tc.putErr}
			a := &App{
				agentAuth:         stubScreenshotAuth{auth: agentauth.Authorization{RoomID: "room_1"}},
				agentSendMessages: &stubScreenshotSender{},
				artifacts:         store,
			}
			req := buildScreenshotMultipartRequest(t, map[string]any{
				"invocation_id": invID,
				"media_type":    "image/jpeg",
				"size_bytes":    len(jpegBytes),
				"sha256":        digest,
			}, "screenshot", jpegBytes)
			recorder := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(recorder)
			c.Request = req

			a.postAgentComputerProgressScreenshot(c)

			if recorder.Code != http.StatusRequestEntityTooLarge {
				t.Fatalf("status=%d want 413 body=%s", recorder.Code, recorder.Body.String())
			}
			assertAgentSendMessageErrorCode(t, recorder.Body.Bytes(), teamhubagentapi.AgentApiErrorCodePayloadTooLarge)
		})
	}
}
