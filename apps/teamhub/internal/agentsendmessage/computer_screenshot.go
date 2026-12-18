package agentsendmessage

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"path"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const (
	postComputerScreenshotToolName  = "post_computer_screenshot"
	computerScreenshotIdempotencyOp = "post_computer_screenshot"
	// MaxComputerScreenshotBytes caps one Computer Use progress screenshot upload.
	MaxComputerScreenshotBytes = 5 << 20
	// ComputerScreenshotRetryAfterSeconds is the server-side minimum interval between progress screenshots per Agent.
	ComputerScreenshotRetryAfterSeconds = 10
	computerScreenshotMaxPerWindow      = 20
	maxComputerScreenshotSummaryRunes   = 120
)

var (
	summaryHTMLEntityPattern  = regexp.MustCompile(`&(?:#[0-9]+|#[xX][0-9a-fA-F]+|[A-Za-z][A-Za-z0-9]{1,31});`)
	summaryBlockPrefixPattern = regexp.MustCompile(`^(?:#+|[+-]+(?:\s|$)|\d+[.)](?:\s|$))`)
)

// ErrRateLimited reports that the Agent exceeded the Computer Use progress screenshot rate limit.
var ErrRateLimited = errors.New("Agent Computer screenshot rate limit exceeded")

// ComputerScreenshotInput carries one validated progress screenshot upload with
// an optional single-line plain-text progress summary.
type ComputerScreenshotInput struct {
	InvocationID string
	Filename     string
	MediaType    string
	SizeBytes    int64
	SHA256       string
	ObjectKey    string
	Summary      string
}

// ComputerScreenshotResult is the durable receipt of a posted progress screenshot.
type ComputerScreenshotResult struct {
	Accepted          bool
	RoomID            string
	MessageID         string
	DocumentID        string
	DocumentVersionID string
	Replay            bool
}

type persistedComputerScreenshotResult struct {
	Accepted          bool   `json:"accepted"`
	RoomID            string `json:"room_id"`
	MessageID         string `json:"message_id"`
	DocumentID        string `json:"document_id"`
	DocumentVersionID string `json:"document_version_id"`
}

type normalizedComputerScreenshot struct {
	invocationID         string
	filename             string
	mediaType            string
	sizeBytes            int64
	sha256               string
	summary              string
	canonicalRequestHash [sha256.Size]byte
}

// ValidateComputerScreenshotInput checks request fields before staging image bytes.
func ValidateComputerScreenshotInput(input ComputerScreenshotInput) error {
	_, err := normalizeComputerScreenshotInput(input)
	return err
}

func normalizeComputerScreenshotInput(input ComputerScreenshotInput) (normalizedComputerScreenshot, error) {
	if !invocationPattern.MatchString(input.InvocationID) {
		return normalizedComputerScreenshot{}, ErrInvalid
	}
	mediaType := strings.ToLower(strings.TrimSpace(input.MediaType))
	// Always store a server-chosen filename derived from mediaType so Task
	// contexts cannot smuggle arbitrary user-visible strings via filename.
	var filename string
	switch mediaType {
	case "image/jpeg":
		filename = "computer-progress.jpg"
	case "image/png":
		filename = "computer-progress.png"
	case "image/webp":
		filename = "computer-progress.webp"
	default:
		return normalizedComputerScreenshot{}, ErrInvalid
	}
	if input.SizeBytes < 1 || input.SizeBytes > MaxComputerScreenshotBytes || !digestPattern.MatchString(input.SHA256) {
		return normalizedComputerScreenshot{}, ErrInvalid
	}
	if rawFilename := strings.TrimSpace(input.Filename); rawFilename != "" {
		if len(rawFilename) > 255 || path.Base(rawFilename) != rawFilename || strings.ContainsAny(rawFilename, "\\/\x00\r\n") || !utf8.ValidString(rawFilename) {
			return normalizedComputerScreenshot{}, ErrInvalid
		}
	}

	summary, ok := normalizeComputerScreenshotSummary(input.Summary)
	if !ok {
		return normalizedComputerScreenshot{}, ErrInvalid
	}
	canonical, err := json.Marshal(struct {
		Filename  string `json:"filename"`
		MediaType string `json:"media_type"`
		SizeBytes int64  `json:"size_bytes"`
		SHA256    string `json:"sha256"`
		Summary   string `json:"summary,omitempty"`
	}{
		Filename:  filename,
		MediaType: mediaType,
		SizeBytes: input.SizeBytes,
		SHA256:    input.SHA256,
		Summary:   summary,
	})
	if err != nil {
		return normalizedComputerScreenshot{}, ErrUnavailable
	}
	return normalizedComputerScreenshot{
		invocationID:         input.InvocationID,
		filename:             filename,
		mediaType:            mediaType,
		sizeBytes:            input.SizeBytes,
		sha256:               input.SHA256,
		summary:              summary,
		canonicalRequestHash: sha256.Sum256(canonical),
	}, nil
}

// normalizeComputerScreenshotSummary validates an optional single-line
// plain-text progress note while rejecting URLs, @mentions, control characters,
// and Markdown formatting tokens so prompt-injected tasks cannot inject links
// or spoof chat formatting.
func normalizeComputerScreenshotSummary(raw string) (string, bool) {
	if !utf8.ValidString(raw) {
		return "", false
	}
	for _, r := range raw {
		if unicode.IsControl(r) {
			return "", false
		}
	}
	collapsed := strings.Join(strings.Fields(raw), " ")
	if collapsed == "" {
		return "", true
	}
	if utf8.RuneCountInString(collapsed) > maxComputerScreenshotSummaryRunes {
		return "", false
	}
	if summaryBlockPrefixPattern.MatchString(collapsed) || summaryHTMLEntityPattern.MatchString(collapsed) {
		return "", false
	}
	if strings.ContainsAny(collapsed, "@[]<>`*_~\\") {
		return "", false
	}
	lower := strings.ToLower(collapsed)
	for _, forbidden := range []string{"://", "www.", "javascript:", "data:", "file:", "mailto:", "tel:"} {
		if strings.Contains(lower, forbidden) {
			return "", false
		}
	}
	return collapsed, true
}

// PostComputerScreenshot persists a single Computer Use progress screenshot as
// an inline attachment message (with an optional sanitized single-line progress
// summary) and continues=true in the Agent's direct chat with its owner
// (for both Room Meta and delegated Task contexts). Group Rooms, Threads, and
// non-owner Rooms are rejected, and a per-Agent rate limit is enforced inside
// the transaction.
func (s *Service) PostComputerScreenshot(
	ctx context.Context,
	contextToken string,
	input ComputerScreenshotInput,
) (ComputerScreenshotResult, error) {
	normalized, err := normalizeComputerScreenshotInput(input)
	if err != nil {
		return ComputerScreenshotResult{}, err
	}
	if s == nil || s.pool == nil || s.authorizer == nil || s.documents == nil || s.objects == nil {
		return ComputerScreenshotResult{}, ErrUnavailable
	}
	if input.ObjectKey == "" {
		return ComputerScreenshotResult{}, ErrInvalid
	}

	commitAttempted := false
	defer func() {
		if !commitAttempted && input.ObjectKey != "" {
			_ = artifactstore.DeleteDetached(ctx, s.objects, input.ObjectKey)
		}
	}()

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return ComputerScreenshotResult{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	// Lock the Agent's registration row FOR UPDATE before AuthorizeInTx takes
	// FOR SHARE so CreateAgentMessageAttachmentTx never upgrades FOR SHARE ->
	// FOR UPDATE and cannot deadlock with concurrent Send or Task screenshot
	// transactions for the same Agent.
	if agentcredential.ValidToken(contextToken) {
		tokenDigest := sha256.Sum256([]byte(contextToken))
		var lockedActorID string
		lockErr := tx.QueryRow(ctx, `SELECT registration.actor_id
			FROM agent_access_credentials credential
			JOIN agent_registrations registration
			  ON registration.actor_id = credential.agent_actor_id
			 AND registration.tenant_id = credential.tenant_id
			 AND registration.agent_management_id = credential.agent_management_id
			WHERE credential.token_hash = $1
			FOR UPDATE OF registration`, tokenDigest[:]).Scan(&lockedActorID)
		if lockErr != nil && !errors.Is(lockErr, pgx.ErrNoRows) {
			return ComputerScreenshotResult{}, lockErr
		}
	}

	queries := store.New(tx)
	authorization, err := s.authorizer.AuthorizeInTx(
		ctx,
		tx,
		contextToken,
		postComputerScreenshotToolName,
	)
	if err != nil {
		return ComputerScreenshotResult{}, err
	}
	if authorization.RoomID == "" {
		return ComputerScreenshotResult{}, ErrForbidden
	}

	target := inboxTarget{kind: "room", id: authorization.RoomID, raw: "room:" + authorization.RoomID}

	idempotencyKey := agentauth.IdempotencyKey(computerScreenshotIdempotencyOp, normalized.invocationID)
	if err := idempotency.Lock(ctx, tx, idempotency.AgentKey(authorization.AgentActorID, computerScreenshotIdempotencyOp, idempotencyKey)); err != nil {
		return ComputerScreenshotResult{}, err
	}
	replayRecord, replayFound, err := lookupReplayRecord(
		ctx,
		tx,
		authorization.AgentActorID,
		computerScreenshotIdempotencyOp,
		idempotencyKey,
		normalized.canonicalRequestHash[:],
	)
	if err != nil {
		return ComputerScreenshotResult{}, err
	}

	resolved, err := resolveTarget(ctx, queries, authorization, target)
	if err != nil {
		return ComputerScreenshotResult{}, err
	}
	if !agentauth.AllowsRoomTarget(authorization, resolved.roomID) {
		return ComputerScreenshotResult{}, ErrForbidden
	}

	// Restrict progress screenshots strictly to the direct chat between this
	// Agent and its owner/sponsor so desktop or everyday-Chrome pixels are never
	// broadcast to group Room members and never wake other Agents in the Room.
	var directHumanActorID, directAgentActorID pgtype.Text
	if err := tx.QueryRow(ctx, `SELECT direct_human_actor_id, direct_agent_actor_id
		FROM rooms
		WHERE id = $1 AND tenant_id = $2
		  AND parent_room_id IS NULL
		  AND deletion_started_at IS NULL`, resolved.roomID, resolved.tenantID).Scan(&directHumanActorID, &directAgentActorID); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return ComputerScreenshotResult{}, ErrInboxUnavailable
		}
		return ComputerScreenshotResult{}, err
	}
	ownerActorID := authorization.UserArtifactOwnerActorID
	if ownerActorID == "" {
		ownerActorID = authorization.SponsorActorID
	}
	if !directHumanActorID.Valid || !directAgentActorID.Valid ||
		directAgentActorID.String != resolved.author.ID ||
		ownerActorID == "" || directHumanActorID.String != ownerActorID {
		return ComputerScreenshotResult{}, ErrForbidden
	}

	if replayFound {
		replay, err := validateComputerScreenshotReplay(ctx, queries, resolved, replayRecord, normalized.invocationID)
		if err != nil {
			return ComputerScreenshotResult{}, err
		}
		if err := tx.Commit(ctx); err != nil {
			return ComputerScreenshotResult{}, err
		}
		return replay, nil
	}

	// Enforce server-side per-Agent minimum interval and 10-minute burst cap
	// under the held registration FOR UPDATE lock so a compromised runtime
	// cannot flood the direct chat or object storage.
	agentScope := idempotency.AgentKey(resolved.author.ID, computerScreenshotIdempotencyOp, "").Scope
	var recentCount int64
	var tooSoon bool
	if err := tx.QueryRow(ctx, `SELECT
		COUNT(*),
		COALESCE(BOOL_OR(created_at > statement_timestamp() - make_interval(secs => $3)), false)
		FROM command_replays
		WHERE scope = $1 AND operation = $2 AND state = 'completed'
		  AND created_at >= statement_timestamp() - interval '10 minutes'`,
		agentScope, computerScreenshotIdempotencyOp, ComputerScreenshotRetryAfterSeconds).Scan(&recentCount, &tooSoon); err != nil {
		return ComputerScreenshotResult{}, err
	}
	if tooSoon || recentCount >= computerScreenshotMaxPerWindow {
		return ComputerScreenshotResult{}, ErrRateLimited
	}

	object, err := s.objects.Head(ctx, input.ObjectKey)
	if err != nil || object.Size != normalized.sizeBytes || hex.EncodeToString(object.SHA256[:]) != normalized.sha256 {
		return ComputerScreenshotResult{}, ErrInvalid
	}

	// Do not bind progress screenshots to WorkItemID: they are ephemeral chat
	// visibility attachments, not Task-managed output Documents.
	attachment, err := s.documents.CreateAgentMessageAttachmentTx(ctx, tx, document.CreateAgentMessageAttachmentInput{
		NativeDocument:       false,
		TenantID:             resolved.tenantID,
		RoomID:               resolved.documentRoomID(),
		AgentActorID:         resolved.author.ID,
		AttachmentKey:        fmt.Sprintf("%s:0", idempotencyKey),
		SourceInvocationID:   fmt.Sprintf("%s:0", normalized.invocationID),
		Filename:             normalized.filename,
		RepresentationFormat: "binary",
		MediaType:            normalized.mediaType,
		ObjectKey:            input.ObjectKey,
		SizeBytes:            normalized.sizeBytes,
		SHA256:               normalized.sha256,
	})
	if err != nil {
		return ComputerScreenshotResult{}, err
	}

	segments := make([]messagecreation.Segment, 0, 2)
	if normalized.summary != "" {
		segments = append(segments, messagecreation.Segment{Type: "text", Content: normalized.summary})
	}
	segments = append(segments, messagecreation.Segment{
		Type:              "file",
		Content:           normalized.filename,
		DocumentID:        attachment.DocumentID,
		DocumentVersionID: attachment.DocumentVersionID,
		Filename:          normalized.filename,
		MediaType:         normalized.mediaType,
	})
	content, err := messagecreation.Normalize(segments)
	if err != nil {
		return ComputerScreenshotResult{}, ErrInvalid
	}

	// Clear any RunClaim so progress screenshots never attach to messages.local_run_id
	// or interfere with run-level reply attribution.
	createCtx := messagecreation.WithRunClaim(ctx, "")
	created, err := messagecreation.Create(createCtx, queries, messagecreation.Draft{
		TenantID:             resolved.tenantID,
		RoomID:               resolved.roomID,
		Author:               resolved.author,
		Content:              content,
		AttachmentVersionIDs: []string{attachment.DocumentVersionID},
		AttachmentRoomID:     resolved.documentRoomID(),
		AttachmentRule:       messagecreation.PreparedAttachments,
		Continues:            true,
	})
	if err != nil {
		if errors.Is(err, messagecreation.ErrInvalid) ||
			errors.Is(err, messagecreation.ErrInvalidReference) ||
			errors.Is(err, messagecreation.ErrInvalidSkill) {
			return ComputerScreenshotResult{}, ErrInvalid
		}
		return ComputerScreenshotResult{}, err
	}

	stored := persistedComputerScreenshotResult{
		Accepted:          true,
		RoomID:            resolved.roomID,
		MessageID:         created.Message.ID,
		DocumentID:        attachment.DocumentID,
		DocumentVersionID: attachment.DocumentVersionID,
	}
	responseBody, err := json.Marshal(stored)
	if err != nil {
		return ComputerScreenshotResult{}, err
	}
	if err := idempotency.Save(ctx, tx, idempotency.AgentKey(resolved.author.ID, computerScreenshotIdempotencyOp, idempotencyKey),
		normalized.canonicalRequestHash[:], idempotency.Record{
			ResourceID:   created.Message.ID,
			Status:       http.StatusOK,
			Body:         responseBody,
			InvocationID: normalized.invocationID,
		}); err != nil {
		var postgresError *pgconn.PgError
		if errors.As(err, &postgresError) && postgresError.Code == "23505" &&
			postgresError.ConstraintName == "command_replays_invocation_idx" {
			return ComputerScreenshotResult{}, ErrIdempotencyConflict
		}
		return ComputerScreenshotResult{}, err
	}

	commitAttempted = true
	if err := tx.Commit(ctx); err != nil {
		return ComputerScreenshotResult{}, err
	}
	return ComputerScreenshotResult{
		Accepted:          stored.Accepted,
		RoomID:            stored.RoomID,
		MessageID:         stored.MessageID,
		DocumentID:        stored.DocumentID,
		DocumentVersionID: stored.DocumentVersionID,
		Replay:            false,
	}, nil
}

func validateComputerScreenshotReplay(
	ctx context.Context,
	queries *store.Queries,
	target resolvedTarget,
	record idempotency.Record,
	invocationID string,
) (ComputerScreenshotResult, error) {
	if record.InvocationID != invocationID {
		return ComputerScreenshotResult{}, ErrUnavailable
	}
	var stored persistedComputerScreenshotResult
	if record.Status != http.StatusOK || decodeStrict(record.Body, &stored) != nil ||
		!stored.Accepted || stored.RoomID != target.roomID || stored.MessageID != record.ResourceID {
		return ComputerScreenshotResult{}, ErrUnavailable
	}
	messageID, err := queries.GetAgentSendMessageReplayMessage(ctx, store.GetAgentSendMessageReplayMessageParams{
		MessageID:    stored.MessageID,
		TenantID:     target.tenantID,
		RoomID:       target.roomID,
		AgentActorID: target.author.ID,
	})
	if err != nil || messageID != stored.MessageID {
		return ComputerScreenshotResult{}, ErrUnavailable
	}
	return ComputerScreenshotResult{
		Accepted:          stored.Accepted,
		RoomID:            stored.RoomID,
		MessageID:         stored.MessageID,
		DocumentID:        stored.DocumentID,
		DocumentVersionID: stored.DocumentVersionID,
		Replay:            true,
	}, nil
}
