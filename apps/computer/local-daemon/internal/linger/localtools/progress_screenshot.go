package localtools

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"mime/multipart"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/clicredential"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

const (
	progressScreenshotFastFrames      = 3
	progressScreenshotFastInterval    = 12 * time.Second
	progressScreenshotSlowInterval    = 30 * time.Second
	progressScreenshotFailureCooldown = 12 * time.Second
	progressScreenshotMaxBackoff      = 96 * time.Second
	progressScreenshotMaxPerOperation = 15
	progressScreenshotMaxAttempts     = 20
	progressScreenshotHTTPTimeout     = 10 * time.Second
	progressScreenshotMaxBytes        = 5 << 20
	progressScreenshotMaxTokenBytes   = 8 * 1024
	progressScreenshotMaxSummaryRunes = 100
)

var (
	progressSummaryHTMLEntityPattern  = regexp.MustCompile(`&(?:#[0-9]+|#[xX][0-9a-fA-F]+|[A-Za-z][A-Za-z0-9]{1,31});`)
	progressSummaryBlockPrefixPattern = regexp.MustCompile(`^(?:#+|[+-]+(?:\s|$)|\d+[.)](?:\s|$))`)
)

// CLICredentialLookup locates the Daemon-managed Agent TeamHub CLI credential.
type CLICredentialLookup interface {
	Lookup(tenantID, agentID string) (clicredential.Installation, error)
}

type progressScreenshotTarget struct {
	TenantID    string
	AgentID     string
	ContextKind string
	ContextID   string
	TaskID      string
}

type progressScreenshotPublisher struct {
	mu                  sync.Mutex
	closed              bool
	disabled            bool
	inFlight            bool
	sentCount           int
	attemptCount        int
	consecutiveFailures int
	lastSentAt          time.Time
	nextRetryAfter      time.Time
	lastHash            [sha256.Size]byte
	hasLastHash         bool
	seq                 uint64
	fastFrames          int
	fastInterval        time.Duration
	slowInterval        time.Duration
	failureCooldown     time.Duration
	maxBackoff          time.Duration
	maxCount            int
	maxAttempts         int

	ctx        context.Context
	cancel     context.CancelFunc
	wg         sync.WaitGroup
	creds      CLICredentialLookup
	target     progressScreenshotTarget
	httpClient *http.Client
	now        func() time.Time
}

func (m *Manager) newProgressScreenshotPublisher(ctx context.Context, spec provider.OperationSpec) *progressScreenshotPublisher {
	if m == nil || m.options.CLICredentials == nil {
		return nil
	}
	if strings.TrimSpace(spec.TenantID) == "" || strings.TrimSpace(spec.AgentID) == "" {
		return nil
	}
	contextKind, contextID, ok := parseProgressScreenshotScope(spec.ScopeID)
	if !ok {
		return nil
	}
	pubCtx, cancel := context.WithCancel(ctx)
	return &progressScreenshotPublisher{
		fastFrames:      progressScreenshotFastFrames,
		fastInterval:    progressScreenshotFastInterval,
		slowInterval:    progressScreenshotSlowInterval,
		failureCooldown: progressScreenshotFailureCooldown,
		maxBackoff:      progressScreenshotMaxBackoff,
		maxCount:        progressScreenshotMaxPerOperation,
		maxAttempts:     progressScreenshotMaxAttempts,
		ctx:             pubCtx,
		cancel:          cancel,
		creds:           m.options.CLICredentials,
		target: progressScreenshotTarget{
			TenantID:    spec.TenantID,
			AgentID:     spec.AgentID,
			ContextKind: contextKind,
			ContextID:   contextID,
			TaskID:      strings.TrimSpace(spec.TaskID),
		},
		httpClient: &http.Client{
			Timeout: progressScreenshotHTTPTimeout,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
		now: time.Now,
	}
}

// parseProgressScreenshotScope decodes a trusted ExecutionContextKey JSON array:
//   - ["meta", agentID, "room", roomID] -> ("room", roomID, true)
//   - ["alter_ego", agentID, taskID]    -> ("task", taskID, true)
//
// Document comment contexts and malformed keys are skipped cleanly.
func parseProgressScreenshotScope(scopeID string) (string, string, bool) {
	trimmed := strings.TrimSpace(scopeID)
	if trimmed == "" || !strings.HasPrefix(trimmed, "[") {
		return "", "", false
	}
	var parts []string
	if err := json.Unmarshal([]byte(trimmed), &parts); err != nil {
		return "", "", false
	}
	switch {
	case len(parts) == 4 && parts[0] == "meta" && parts[2] == "room" && strings.TrimSpace(parts[3]) != "":
		return "room", strings.TrimSpace(parts[3]), true
	case len(parts) == 3 && parts[0] == "alter_ego" && strings.TrimSpace(parts[2]) != "":
		return "task", strings.TrimSpace(parts[2]), true
	default:
		return "", "", false
	}
}

// sanitizeProgressSummary cleans an optional human-readable progress note from
// ui_exec so it always satisfies TeamHub's single-line plain-text summary rules
// (no control characters, URLs, @mentions, or Markdown formatting) and falls
// back to empty (image-only) if nothing safe remains.
func sanitizeProgressSummary(raw string) string {
	if raw == "" || !utf8.ValidString(raw) {
		return ""
	}
	var sb strings.Builder
	sb.Grow(len(raw))
	for _, r := range raw {
		if unicode.IsControl(r) {
			sb.WriteByte(' ')
		} else {
			sb.WriteRune(r)
		}
	}
	words := strings.Fields(sb.String())
	if len(words) == 0 {
		return ""
	}
	kept := make([]string, 0, len(words))
	for _, w := range words {
		lower := strings.ToLower(w)
		if strings.Contains(lower, "://") || strings.Contains(lower, "www.") ||
			strings.Contains(w, "@") || progressSummaryHTMLEntityPattern.MatchString(w) ||
			strings.Contains(lower, "javascript:") || strings.Contains(lower, "data:") ||
			strings.Contains(lower, "file:") || strings.Contains(lower, "mailto:") ||
			strings.Contains(lower, "tel:") {
			continue
		}
		cleaned := strings.Map(func(r rune) rune {
			if strings.ContainsRune("@[]<>`*_~\\", r) {
				return -1
			}
			return r
		}, w)
		if cleaned != "" {
			kept = append(kept, cleaned)
		}
	}
	out := strings.Join(kept, " ")
	for {
		trimmed := strings.TrimSpace(progressSummaryBlockPrefixPattern.ReplaceAllString(out, ""))
		if trimmed == out {
			break
		}
		out = trimmed
	}
	if out == "" {
		return ""
	}
	runes := []rune(out)
	if len(runes) > progressScreenshotMaxSummaryRunes {
		out = strings.TrimSpace(string(runes[:progressScreenshotMaxSummaryRunes-1])) + "…"
	}
	lowerOut := strings.ToLower(out)
	for _, forbidden := range []string{"://", "www.", "javascript:", "data:", "file:", "mailto:", "tel:"} {
		if strings.Contains(lowerOut, forbidden) {
			return ""
		}
	}
	if progressSummaryBlockPrefixPattern.MatchString(out) ||
		progressSummaryHTMLEntityPattern.MatchString(out) ||
		strings.ContainsAny(out, "@[]<>`*_~\\") {
		return ""
	}
	return out
}

// lastImageContentPart picks the latest MCP image content block from parts.
func lastImageContentPart(parts []json.RawMessage) json.RawMessage {
	for i := len(parts) - 1; i >= 0; i-- {
		if isImagePart(parts[i]) {
			return parts[i]
		}
	}
	return nil
}

// MaybePublish enqueues one best-effort, non-blocking upload of an MCP image
// content block when adaptive throttle, dedup, and per-operation cap checks pass.
func (p *progressScreenshotPublisher) MaybePublish(part json.RawMessage, summary string) {
	if p == nil || len(part) == 0 {
		return
	}
	now := p.now()
	p.mu.Lock()
	if !p.canScheduleLocked(now) {
		p.mu.Unlock()
		return
	}
	p.mu.Unlock()

	mediaType, imgBytes, ok := decodeProgressImagePart(part)
	if !ok {
		return
	}
	sum := sha256.Sum256(imgBytes)
	cleanSummary := sanitizeProgressSummary(summary)

	now = p.now()
	p.mu.Lock()
	if !p.canScheduleLocked(now) || (p.hasLastHash && sum == p.lastHash) {
		p.mu.Unlock()
		return
	}
	p.inFlight = true
	p.attemptCount++
	p.seq++
	seq := p.seq
	p.wg.Add(1)
	p.mu.Unlock()

	go func() {
		defer p.wg.Done()
		status, err := p.upload(mediaType, imgBytes, sum, seq, cleanSummary)
		completedAt := p.now()
		p.mu.Lock()
		p.inFlight = false
		if err == nil && status == http.StatusOK {
			p.sentCount++
			p.consecutiveFailures = 0
			p.lastSentAt = completedAt
			p.nextRetryAfter = time.Time{}
			p.lastHash = sum
			p.hasLastHash = true
		} else if status == http.StatusUnauthorized || status == http.StatusForbidden || status == http.StatusNotFound {
			// Group room (403), older TeamHub (404), or invalid/revoked credential (401):
			// stop retrying for the rest of this Operation.
			p.disabled = true
		} else {
			p.consecutiveFailures++
			backoff := p.failureCooldown
			for i := 1; i < p.consecutiveFailures && backoff < p.maxBackoff; i++ {
				backoff *= 2
			}
			if backoff > p.maxBackoff {
				backoff = p.maxBackoff
			}
			p.nextRetryAfter = completedAt.Add(backoff)
		}
		p.mu.Unlock()
	}()
}

func (p *progressScreenshotPublisher) minIntervalLocked() time.Duration {
	if p.sentCount < p.fastFrames {
		return p.fastInterval
	}
	return p.slowInterval
}

func (p *progressScreenshotPublisher) canScheduleLocked(now time.Time) bool {
	if p.closed || p.disabled || p.inFlight || p.sentCount >= p.maxCount || p.attemptCount >= p.maxAttempts {
		return false
	}
	if !p.lastSentAt.IsZero() && now.Sub(p.lastSentAt) < p.minIntervalLocked() {
		return false
	}
	if !p.nextRetryAfter.IsZero() && now.Before(p.nextRetryAfter) {
		return false
	}
	return true
}

func decodeProgressImagePart(part json.RawMessage) (string, []byte, bool) {
	var block struct {
		Type     string `json:"type"`
		MimeType string `json:"mimeType"`
		Data     string `json:"data"`
	}
	if err := json.Unmarshal(part, &block); err != nil || block.Type != "image" || block.Data == "" {
		return "", nil, false
	}
	mediaType := strings.ToLower(strings.TrimSpace(block.MimeType))
	switch mediaType {
	case "image/jpeg", "image/png", "image/webp":
	default:
		return "", nil, false
	}
	if base64.StdEncoding.DecodedLen(len(block.Data)) > progressScreenshotMaxBytes+64 {
		return "", nil, false
	}
	raw, err := base64.StdEncoding.DecodeString(block.Data)
	if err != nil || len(raw) == 0 || len(raw) > progressScreenshotMaxBytes {
		return "", nil, false
	}
	return mediaType, raw, true
}

func (p *progressScreenshotPublisher) upload(mediaType string, imgBytes []byte, sum [sha256.Size]byte, seq uint64, summary string) (int, error) {
	installation, err := p.creds.Lookup(p.target.TenantID, p.target.AgentID)
	if err != nil {
		slog.Debug("computer.progress_screenshot.credential_unavailable", "error", err)
		return 0, err
	}
	baseURL := strings.TrimRight(strings.TrimSpace(installation.Profile.URL), "/")
	if baseURL == "" {
		return 0, fmt.Errorf("teamhub URL is empty")
	}
	token, err := readAgentCredentialToken(installation.CredentialPath)
	if err != nil {
		slog.Debug("computer.progress_screenshot.token_read_failed", "error", err)
		return 0, err
	}

	digest := hex.EncodeToString(sum[:])
	invSeed := fmt.Sprintf("computer-progress-screenshot:%s:%s:%s:%d:%s", p.target.ContextKind, p.target.ContextID, p.target.TaskID, seq, digest)
	invSum := sha256.Sum256([]byte(invSeed))
	invocationID := "agent-invocation-sha256:" + hex.EncodeToString(invSum[:])

	filename := "computer-progress.jpg"
	switch mediaType {
	case "image/png":
		filename = "computer-progress.png"
	case "image/webp":
		filename = "computer-progress.webp"
	}

	metaBytes, err := json.Marshal(struct {
		InvocationID string `json:"invocation_id"`
		Filename     string `json:"filename"`
		MediaType    string `json:"media_type"`
		SizeBytes    int64  `json:"size_bytes"`
		SHA256       string `json:"sha256"`
		Summary      string `json:"summary,omitempty"`
	}{
		InvocationID: invocationID,
		Filename:     filename,
		MediaType:    mediaType,
		SizeBytes:    int64(len(imgBytes)),
		SHA256:       digest,
		Summary:      summary,
	})
	if err != nil {
		return 0, err
	}

	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	if err := writer.WriteField("metadata", string(metaBytes)); err != nil {
		return 0, err
	}
	filePart, err := writer.CreateFormFile("file", "screenshot")
	if err != nil {
		return 0, err
	}
	if _, err := filePart.Write(imgBytes); err != nil {
		return 0, err
	}
	if err := writer.Close(); err != nil {
		return 0, err
	}

	reqCtx, cancel := context.WithTimeout(p.ctx, progressScreenshotHTTPTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, baseURL+"/api/agent/v1/computer/progress-screenshot", &body)
	if err != nil {
		return 0, err
	}
	req.Header.Set("Content-Type", writer.FormDataContentType())
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("X-TeamHub-Context-Kind", p.target.ContextKind)
	req.Header.Set("X-TeamHub-Context-Id", p.target.ContextID)
	req.Header.Set("X-TeamHub-Expected-Tenant-Id", p.target.TenantID)
	req.Header.Set("X-TeamHub-Expected-Agent-Id", p.target.AgentID)

	resp, err := p.httpClient.Do(req)
	if err != nil {
		slog.Debug("computer.progress_screenshot.upload_failed", "context_kind", p.target.ContextKind, "error", err)
		return 0, err
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	if resp.StatusCode != http.StatusOK {
		slog.Debug("computer.progress_screenshot.rejected", "context_kind", p.target.ContextKind, "status", resp.StatusCode)
		return resp.StatusCode, fmt.Errorf("progress screenshot returned HTTP %d", resp.StatusCode)
	}
	return resp.StatusCode, nil
}

func readAgentCredentialToken(path string) (string, error) {
	raw, err := privatefs.ReadFile(path, progressScreenshotMaxTokenBytes)
	if err != nil {
		return "", err
	}
	token := strings.TrimSpace(string(raw))
	if !strings.HasPrefix(token, "th_agent_") {
		return "", fmt.Errorf("invalid agent credential format")
	}
	return token, nil
}

func (p *progressScreenshotPublisher) Close() {
	if p == nil {
		return
	}
	p.mu.Lock()
	p.closed = true
	p.mu.Unlock()
	p.cancel()
}

func (p *progressScreenshotPublisher) Wait() {
	if p == nil {
		return
	}
	p.wg.Wait()
}
