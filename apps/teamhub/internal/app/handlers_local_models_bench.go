package app

import (
	"bufio"
	"context"
	"errors"
	"io"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const benchStreamWriteDeadline = 10 * time.Second

var localModelBenchRefusalCodes = map[string]httpapi.LocalModelBenchErrorCode{
	"BENCH_UNSUPPORTED":     httpapi.LocalModelBenchErrorCodeLOCALMODELBENCHUNSUPPORTED,
	"MODEL_IDLE":            httpapi.LocalModelBenchErrorCodeLOCALMODELIDLE,
	"SLOTS_BUSY":            httpapi.LocalModelBenchErrorCodeLOCALMODELSLOTSBUSY,
	"JOB_RUNNING":           httpapi.LocalModelBenchErrorCodeLOCALMODELJOBRUNNING,
	"BENCH_ALREADY_RUNNING": httpapi.LocalModelBenchErrorCodeLOCALMODELJOBRUNNING,
	"MODEL_UNKNOWN":         httpapi.LocalModelBenchErrorCodeLOCALMODELUNKNOWN,
	"INVALID_STATE":         httpapi.LocalModelBenchErrorCodeLOCALMODELINVALIDSTATE,
	"TOOL_NOT_INSTALLED":    httpapi.LocalModelBenchErrorCodeLOCALMODELSUNAVAILABLE,
	"BENCH_TIMEOUT":         httpapi.LocalModelBenchErrorCodeLOCALMODELACTIONUNCONFIRMED,
}

var localModelBenchErrorMessages = map[httpapi.LocalModelBenchErrorCode]string{
	httpapi.LocalModelBenchErrorCodeLOCALMODELBENCHUNSUPPORTED:    "This Computer does not support post-deploy benchmarks yet",
	httpapi.LocalModelBenchErrorCodeLOCALMODELIDLE:                "Start this model first to run a deployment health check",
	httpapi.LocalModelBenchErrorCodeLOCALMODELSLOTSBUSY:           "An active chat is currently using this model",
	httpapi.LocalModelBenchErrorCodeLOCALMODELJOBRUNNING:          "A benchmark or model job is already running on this Computer",
	httpapi.LocalModelBenchErrorCodeLOCALCOMPUTEROFFLINE:          "Local Computer is offline",
	httpapi.LocalModelBenchErrorCodeLOCALMODELACTIONFORBIDDEN:     "Only the Computer's owner can run local model benchmarks",
	httpapi.LocalModelBenchErrorCodeLOCALMODELUNKNOWN:             "The Computer does not know this model",
	httpapi.LocalModelBenchErrorCodeLOCALMODELINVALIDSTATE:        "The model cannot run a benchmark in its current state",
	httpapi.LocalModelBenchErrorCodeLOCALMODELSUNAVAILABLE:        "The Computer has no usable model library",
	httpapi.LocalModelBenchErrorCodeLOCALMODELACTIONFAILED:        "The Computer could not start this benchmark",
	httpapi.LocalModelBenchErrorCodeLOCALMODELACTIONUNCONFIRMED:   "The Computer did not confirm the benchmark action in time",
	httpapi.LocalModelBenchErrorCodeLOCALMODELSSERVICEUNAVAILABLE: "Local model benchmarks are unavailable",
}

var localModelBenchErrorStatuses = map[httpapi.LocalModelBenchErrorCode]int{
	httpapi.LocalModelBenchErrorCodeLOCALMODELBENCHUNSUPPORTED:    http.StatusUnprocessableEntity,
	httpapi.LocalModelBenchErrorCodeLOCALCOMPUTEROFFLINE:          http.StatusServiceUnavailable,
	httpapi.LocalModelBenchErrorCodeLOCALMODELACTIONFORBIDDEN:     http.StatusForbidden,
	httpapi.LocalModelBenchErrorCodeLOCALMODELACTIONFAILED:        http.StatusBadGateway,
	httpapi.LocalModelBenchErrorCodeLOCALMODELACTIONUNCONFIRMED:   http.StatusGatewayTimeout,
	httpapi.LocalModelBenchErrorCodeLOCALMODELSSERVICEUNAVAILABLE: http.StatusServiceUnavailable,
}

func (a *App) writeLocalModelBenchError(c *gin.Context, code httpapi.LocalModelBenchErrorCode) {
	a.writeLocalModelBenchErrorDetails(c, code, nil)
}

func (a *App) writeLocalModelBenchErrorDetails(c *gin.Context, code httpapi.LocalModelBenchErrorCode, details []httpapi.ErrorDetail) {
	status, found := localModelBenchErrorStatuses[code]
	if !found {
		status = http.StatusConflict
	}
	a.writeErrorWithDetails(c, status, string(code), localModelBenchErrorMessages[code], details)
}

type ownedBenchContext struct {
	tenantID   string
	viewerID   string
	computerID string
	modelID    string
	management roomagent.LocalModelBenchManagement
}

func (a *App) requireOwnedLocalModelBenchComputer(c *gin.Context) (ownedBenchContext, bool) {
	tenantID, computerID, modelID := c.Param("tenantId"), c.Param("computerId"), c.Param("modelId")
	if !localModelIDPattern.MatchString(modelID) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Local model id is invalid")
		return ownedBenchContext{}, false
	}
	viewerID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return ownedBenchContext{}, false
	}
	reader := a.localModelsReader()
	if reader == nil || a.localComputers == nil {
		a.writeLocalModelBenchError(c, httpapi.LocalModelBenchErrorCodeLOCALMODELSSERVICEUNAVAILABLE)
		return ownedBenchContext{}, false
	}
	management, ok := a.localComputers.(roomagent.LocalModelBenchManagement)
	if !ok || management == nil {
		a.writeLocalModelBenchError(c, httpapi.LocalModelBenchErrorCodeLOCALMODELSSERVICEUNAVAILABLE)
		return ownedBenchContext{}, false
	}
	computer, err := reader.GetLocalComputer(c.Request.Context(), computerID)
	switch {
	case errors.Is(err, agentruntimestate.ErrNotFound), errors.Is(err, agentruntimestate.ErrInvalid),
		err == nil && computer.Owner.TenantID != tenantID:
		a.writeError(c, http.StatusNotFound, "LOCAL_COMPUTER_NOT_FOUND", "Local Computer was not found")
		return ownedBenchContext{}, false
	case err != nil:
		a.internalError(c, "read Local Computer for model benchmark", err)
		return ownedBenchContext{}, false
	}
	if computer.Owner.OwnerActorID != viewerID {
		a.writeLocalModelBenchError(c, httpapi.LocalModelBenchErrorCodeLOCALMODELACTIONFORBIDDEN)
		return ownedBenchContext{}, false
	}
	if !localComputerOnline(computer.Status, computer.LastSeenAt, time.Now()) {
		a.writeLocalModelBenchError(c, httpapi.LocalModelBenchErrorCodeLOCALCOMPUTEROFFLINE)
		return ownedBenchContext{}, false
	}
	return ownedBenchContext{
		tenantID:   tenantID,
		viewerID:   viewerID,
		computerID: computerID,
		modelID:    modelID,
		management: management,
	}, true
}

func validLocalModelBenchStartRequest(req httpapi.LocalModelBenchStartRequest) bool {
	if !req.Preset.Valid() || len(req.Tests) == 0 || len(req.Tests) > 3 {
		return false
	}
	for i, pillar := range req.Tests {
		if !pillar.Valid() || slices.Contains(req.Tests[:i], pillar) {
			return false
		}
	}
	return true
}

func (a *App) writeLocalModelBenchGatewayError(c *gin.Context, computerID, op string, err error) {
	switch {
	case errors.Is(err, roomagent.ErrLocalComputerNotFound):
		a.writeError(c, http.StatusNotFound, "LOCAL_COMPUTER_NOT_FOUND", "Local Computer was not found")
	case errors.Is(err, roomagent.ErrLocalComputerOffline):
		a.writeLocalModelBenchError(c, httpapi.LocalModelBenchErrorCodeLOCALCOMPUTEROFFLINE)
	case errors.Is(err, roomagent.ErrLocalModelBenchUnsupported):
		a.writeLocalModelBenchError(c, httpapi.LocalModelBenchErrorCodeLOCALMODELBENCHUNSUPPORTED)
	case errors.Is(err, roomagent.ErrLocalModelBenchTimeout):
		a.writeLocalModelBenchError(c, httpapi.LocalModelBenchErrorCodeLOCALMODELACTIONUNCONFIRMED)
	case errors.Is(err, roomagent.ErrLocalModelBenchFailed):
		a.writeLocalModelBenchError(c, httpapi.LocalModelBenchErrorCodeLOCALMODELACTIONFAILED)
	default:
		a.logger.Error("local_models.bench_gateway_failed", "computer_id", computerID, "operation", op, "error", err)
		a.writeLocalModelBenchError(c, httpapi.LocalModelBenchErrorCodeLOCALMODELSSERVICEUNAVAILABLE)
	}
}

func (a *App) startLocalComputerModelBenchmark(c *gin.Context) {
	target, ok := a.requireOwnedLocalModelBenchComputer(c)
	if !ok {
		return
	}
	var request httpapi.LocalModelBenchStartRequest
	if err := decodeJSON(c, &request); err != nil || !validLocalModelBenchStartRequest(request) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Local model benchmark start request is invalid")
		return
	}
	tests := make([]string, len(request.Tests))
	for i, pillar := range request.Tests {
		tests[i] = string(pillar)
	}
	result, err := target.management.StartLocalModelBenchmark(c.Request.Context(), roomagent.LocalModelBenchStartCommand{
		TenantID:     target.tenantID,
		OwnerActorID: target.viewerID,
		ComputerID:   target.computerID,
		ModelID:      target.modelID,
		RequestID:    ids.New("local_model_bench"),
		Tests:        tests,
		Preset:       string(request.Preset),
		NoHistory:    request.NoHistory,
		ExpiresAt:    time.Now().UTC().Add(localModelActionLifetime),
	})
	if err != nil {
		a.writeLocalModelBenchGatewayError(c, target.computerID, "start", err)
		return
	}
	if result.Accepted {
		c.Header("Cache-Control", "no-store")
		c.JSON(http.StatusOK, httpapi.LocalModelBenchStartResponse{
			Outcome:    httpapi.LocalModelBenchStartResponseAccepted,
			ComputerId: target.computerID,
			ModelId:    target.modelID,
			RunId:      result.RunID,
		})
		return
	}
	code := httpapi.LocalModelBenchErrorCodeLOCALMODELACTIONFAILED
	var details []httpapi.ErrorDetail
	if result.Refusal != nil {
		if mapped, known := localModelBenchRefusalCodes[result.Refusal.Code]; known {
			code = mapped
		} else {
			a.logger.Warn("local_models.bench_refused", "computer_id", target.computerID, "model_id", target.modelID, "refusal_code", result.Refusal.Code)
		}
		if detail := clipLocalModelString(scrubComputerMessage(strings.TrimSpace(result.Refusal.Detail)), 500); detail != "" {
			details = append(details, httpapi.ErrorDetail{Field: "detail", Reason: detail})
		}
	}
	a.writeLocalModelBenchErrorDetails(c, code, details)
}

func (a *App) cancelLocalComputerModelBenchmark(c *gin.Context) {
	target, ok := a.requireOwnedLocalModelBenchComputer(c)
	if !ok {
		return
	}
	var request httpapi.LocalModelBenchCancelRequest
	if c.Request.Body != nil && c.Request.ContentLength != 0 {
		if err := decodeJSON(c, &request); err != nil && !errors.Is(err, io.EOF) {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Local model benchmark cancel request is invalid")
			return
		}
	}
	var runID string
	if request.RunId != nil {
		trimmed := strings.TrimSpace(*request.RunId)
		if trimmed == "" || len(trimmed) > 128 {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "run_id is invalid")
			return
		}
		runID = trimmed
	}
	result, err := target.management.CancelLocalModelBenchmark(c.Request.Context(), roomagent.LocalModelBenchCancelCommand{
		TenantID:     target.tenantID,
		OwnerActorID: target.viewerID,
		ComputerID:   target.computerID,
		ModelID:      target.modelID,
		RequestID:    ids.New("local_model_bench_cancel"),
		RunID:        runID,
		ExpiresAt:    time.Now().UTC().Add(localModelActionLifetime),
	})
	if err != nil {
		a.writeLocalModelBenchGatewayError(c, target.computerID, "cancel", err)
		return
	}
	resp := httpapi.LocalModelBenchCancelResponse{
		ComputerId: target.computerID,
		ModelId:    target.modelID,
		Cancelled:  result.Cancelled,
	}
	if result.RunID != "" {
		resp.RunId = &result.RunID
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) streamLocalComputerModelBenchmark(c *gin.Context) {
	params := contractParams[httpapi.StreamLocalComputerModelBenchmarkParams](c)
	target, ok := a.requireOwnedLocalModelBenchComputer(c)
	if !ok {
		return
	}
	if params.AfterSeq != nil && *params.AfterSeq < 0 {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "after_seq must be non-negative")
		return
	}
	lastEventID := ""
	if params.LastEventID != nil {
		if len(*params.LastEventID) > 256 {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Last-Event-ID is too long")
			return
		}
		lastEventID = *params.LastEventID
	}
	streamCtx, cancelStream := context.WithCancel(c.Request.Context())
	defer cancelStream()
	if a.streamsDone != nil {
		stop := context.AfterFunc(a.streamsDone, cancelStream)
		defer stop()
	}

	upstream, err := target.management.OpenLocalModelBenchmarkStream(streamCtx, roomagent.LocalModelBenchStreamRequest{
		TenantID:     target.tenantID,
		OwnerActorID: target.viewerID,
		ComputerID:   target.computerID,
		ModelID:      target.modelID,
		AfterSeq:     params.AfterSeq,
		LastEventID:  lastEventID,
	})
	if err != nil {
		a.writeLocalModelBenchGatewayError(c, target.computerID, "stream", err)
		return
	}
	defer upstream.Body.Close()

	c.Header("Content-Type", "text/event-stream")
	c.Header("Cache-Control", "no-cache, no-transform")
	c.Header("Connection", "keep-alive")
	c.Header("X-Accel-Buffering", "no")
	c.Status(http.StatusOK)

	response := http.NewResponseController(c.Writer)
	defer func() { _ = response.SetWriteDeadline(time.Time{}) }()
	_ = response.SetWriteDeadline(time.Now().Add(benchStreamWriteDeadline))
	c.Writer.Flush()
	_ = response.SetWriteDeadline(time.Time{})

	reader := bufio.NewReader(upstream.Body)
	for {
		line, readErr := reader.ReadBytes('\n')
		if len(line) > 0 {
			_ = response.SetWriteDeadline(time.Now().Add(benchStreamWriteDeadline))
			if _, writeErr := c.Writer.Write(line); writeErr != nil {
				return
			}
			// Flush immediately on SSE frame terminators and keepalive comments.
			if len(line) == 1 || (len(line) == 2 && line[0] == '\r') || line[0] == ':' {
				c.Writer.Flush()
			}
			// Clear write deadline after each write/flush so longer keepalive
			// intervals (15s) do not encounter an expired 10s deadline.
			_ = response.SetWriteDeadline(time.Time{})
		}
		if readErr != nil {
			_ = response.SetWriteDeadline(time.Now().Add(benchStreamWriteDeadline))
			c.Writer.Flush()
			return
		}
		if streamCtx.Err() != nil {
			return
		}
	}
}

func (a *App) getLocalComputerModelBenchmarkHistory(c *gin.Context) {
	target, ok := a.requireOwnedLocalModelBenchComputer(c)
	if !ok {
		return
	}
	history, err := target.management.GetLocalModelBenchmarkHistory(c.Request.Context(), roomagent.LocalModelBenchHistoryCommand{
		TenantID:     target.tenantID,
		OwnerActorID: target.viewerID,
		ComputerID:   target.computerID,
		ModelID:      target.modelID,
	})
	if err != nil {
		a.writeLocalModelBenchGatewayError(c, target.computerID, "history", err)
		return
	}
	entries := make([]httpapi.LocalModelBenchHistoryEntry, 0, len(history.Entries))
	for _, entry := range history.Entries {
		entries = append(entries, publicLocalModelBenchHistoryEntry(entry))
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, httpapi.LocalModelBenchHistoryResponse{
		ComputerId: target.computerID,
		ModelId:    target.modelID,
		UpdatedAt:  history.UpdatedAt,
		Entries:    entries,
	})
}

func publicLocalModelBenchHistoryEntry(entry nodeservicesinternal.LocalModelBenchHistoryEntry) httpapi.LocalModelBenchHistoryEntry {
	return httpapi.LocalModelBenchHistoryEntry{
		PrefillTokS:           entry.PrefillTokS,
		DecodeTokS:            entry.DecodeTokS,
		TtftMs:                entry.TtftMs,
		TtfoMs:                entry.TtfoMs,
		ContextTokens:         entry.ContextTokens,
		DeployedContextTokens: entry.DeployedContextTokens,
		Engine:                entry.Engine,
		EngineVersion:         entry.EngineVersion,
		Timestamp:             entry.Timestamp,
		Validity:              httpapi.LocalModelBenchHistoryEntryValidity(entry.Validity),
		Confidence:            httpapi.LocalModelBenchHistoryEntryConfidence(entry.Confidence),
	}
}
