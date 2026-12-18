package app

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentsendmessage"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

const (
	computerScreenshotMetadataMaxBytes  = 16 << 10
	computerScreenshotMultipartOverhead = 64 << 10
)

// postAgentComputerProgressScreenshot accepts one throttled Computer Use
// progress screenshot (with optional plain-text summary) from a Meta or
// delegated Task context and publishes it into the Agent's direct chat with
// its owner with continues=true.
func (a *App) postAgentComputerProgressScreenshot(c *gin.Context) {
	token, ok := strictAgentBearer(c)
	if !ok {
		a.writeAgentSendMessageError(c, agentauth.ErrCredentialInvalid)
		return
	}
	if a.agentAuth == nil || a.agentSendMessages == nil || a.artifacts == nil {
		a.writeAgentSendMessageError(c, agentsendmessage.ErrUnavailable)
		return
	}
	reader, err := agentFileToolMultipartReader(c, agentsendmessage.MaxComputerScreenshotBytes+computerScreenshotMultipartOverhead)
	if err != nil {
		a.writeInvalidAgentSendMessage(c)
		return
	}

	part, err := reader.NextPart()
	if err != nil || part.FormName() != "metadata" || part.FileName() != "" {
		if part != nil {
			_ = part.Close()
		}
		if isMaxBytesError(err) {
			a.writeComputerScreenshotTooLarge(c)
			return
		}
		a.writeInvalidAgentSendMessage(c)
		return
	}
	metadata, err := io.ReadAll(io.LimitReader(part, computerScreenshotMetadataMaxBytes+1))
	_ = part.Close()
	if isMaxBytesError(err) {
		a.writeComputerScreenshotTooLarge(c)
		return
	}
	if err != nil || len(metadata) > computerScreenshotMetadataMaxBytes {
		a.writeInvalidAgentSendMessage(c)
		return
	}

	var envelope struct {
		InvocationID string `json:"invocation_id"`
		Filename     string `json:"filename,omitempty"`
		MediaType    string `json:"media_type"`
		SizeBytes    int64  `json:"size_bytes"`
		SHA256       string `json:"sha256"`
		Summary      string `json:"summary,omitempty"`
	}
	var requiredFields map[string]json.RawMessage
	_ = json.Unmarshal(metadata, &requiredFields)
	if key := agentExecutionClaim(requiredFields); key != "" {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Agent commands cannot supply execution authority: "+key)
		return
	}
	if requiredFields["invocation_id"] == nil || requiredFields["media_type"] == nil ||
		requiredFields["size_bytes"] == nil || requiredFields["sha256"] == nil ||
		decodeStrictJSONBytes(metadata, &envelope) != nil {
		a.writeInvalidAgentSendMessage(c)
		return
	}

	input := agentsendmessage.ComputerScreenshotInput{
		InvocationID: envelope.InvocationID,
		Filename:     envelope.Filename,
		MediaType:    envelope.MediaType,
		SizeBytes:    envelope.SizeBytes,
		SHA256:       envelope.SHA256,
		Summary:      envelope.Summary,
	}
	if agentsendmessage.ValidateComputerScreenshotInput(input) != nil {
		a.writeInvalidAgentSendMessage(c)
		return
	}

	// Refuse unauthorized contexts before staging image bytes in object storage.
	if _, err := a.agentAuth.Authorize(c.Request.Context(), token, "post_computer_screenshot"); a.writeAgentSendMessageError(c, err) {
		return
	}

	filePart, err := reader.NextPart()
	if err != nil || filePart.FormName() != "file" || filePart.FileName() != "screenshot" {
		if filePart != nil {
			_ = filePart.Close()
		}
		if isMaxBytesError(err) {
			a.writeComputerScreenshotTooLarge(c)
			return
		}
		a.writeInvalidAgentSendMessage(c)
		return
	}

	header := make([]byte, 512)
	n, readErr := io.ReadFull(io.LimitReader(filePart, input.SizeBytes+1), header)
	if readErr != nil && !errors.Is(readErr, io.EOF) && !errors.Is(readErr, io.ErrUnexpectedEOF) {
		_ = filePart.Close()
		if isMaxBytesError(readErr) {
			a.writeComputerScreenshotTooLarge(c)
			return
		}
		a.writeInvalidAgentSendMessage(c)
		return
	}
	header = header[:n]
	if !matchesImageMagic(header, strings.ToLower(strings.TrimSpace(input.MediaType))) {
		_ = filePart.Close()
		a.writeInvalidAgentSendMessage(c)
		return
	}

	remainingLimit := input.SizeBytes + 1 - int64(n)
	if remainingLimit < 0 {
		remainingLimit = 0
	}
	object, err := a.artifacts.Put(c.Request.Context(), io.MultiReader(bytes.NewReader(header), io.LimitReader(filePart, remainingLimit)))
	_ = filePart.Close()
	if err != nil {
		if isMaxBytesError(err) || errors.Is(err, artifactstore.ErrTooLarge) {
			a.writeComputerScreenshotTooLarge(c)
			return
		}
		a.writeAgentMessageCommitError(c, err)
		return
	}
	transferred := false
	defer func() {
		if !transferred && object.Key != "" {
			_ = artifactstore.DeleteDetached(c.Request.Context(), a.artifacts, object.Key)
		}
	}()

	if object.Size != input.SizeBytes || hex.EncodeToString(object.SHA256[:]) != input.SHA256 {
		a.writeInvalidAgentSendMessage(c)
		return
	}

	extra, err := reader.NextPart()
	if extra != nil {
		_ = extra.Close()
	}
	if !errors.Is(err, io.EOF) {
		if isMaxBytesError(err) {
			a.writeComputerScreenshotTooLarge(c)
			return
		}
		a.writeInvalidAgentSendMessage(c)
		return
	}

	input.ObjectKey = object.Key
	transferred = true
	result, err := a.agentSendMessages.PostComputerScreenshot(c.Request.Context(), token, input)
	if errors.Is(err, agentsendmessage.ErrRateLimited) {
		retryAfter := agentsendmessage.ComputerScreenshotRetryAfterSeconds
		c.Header("Retry-After", strconv.Itoa(retryAfter))
		a.writeAgentAPIErrorWithDetails(
			c,
			http.StatusTooManyRequests,
			teamhubagentapi.AgentApiErrorCodeRateLimited,
			"Computer progress screenshots are rate limited",
			&teamhubagentapi.AgentApiErrorDetails{RetryAfterSeconds: &retryAfter},
		)
		return
	}
	if a.writeAgentMessageCommitError(c, err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, gin.H{
		"accepted":            result.Accepted,
		"room_id":             result.RoomID,
		"message_id":          result.MessageID,
		"document_id":         result.DocumentID,
		"document_version_id": result.DocumentVersionID,
		"replayed":            result.Replay,
	})
}

func (a *App) writeComputerScreenshotTooLarge(c *gin.Context) {
	a.writeAgentAPIError(
		c,
		http.StatusRequestEntityTooLarge,
		teamhubagentapi.AgentApiErrorCodePayloadTooLarge,
		"Computer progress screenshot exceeds maximum size",
	)
}

func matchesImageMagic(header []byte, mediaType string) bool {
	if len(header) < 4 {
		return false
	}
	switch mediaType {
	case "image/jpeg":
		return len(header) >= 3 && header[0] == 0xff && header[1] == 0xd8 && header[2] == 0xff
	case "image/png":
		return len(header) >= 8 &&
			header[0] == 0x89 && header[1] == 0x50 && header[2] == 0x4e && header[3] == 0x47 &&
			header[4] == 0x0d && header[5] == 0x0a && header[6] == 0x1a && header[7] == 0x0a
	case "image/webp":
		return len(header) >= 12 &&
			string(header[0:4]) == "RIFF" && string(header[8:12]) == "WEBP"
	default:
		return false
	}
}
