package app

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// modelSourceRunStopLifetime bounds the best-effort requests that stop the
// live processes of Runs a switch ended.
const modelSourceRunStopLifetime = 10 * time.Second

// modelSourceApplyLifetime bounds an in-flight model-source switch and the
// Agent registration reconciliation that follows it. Detached from the client
// request so navigating away mid-switch cannot leave the Computer switched
// while TeamHub Agents remain stuck on the old Runtime model.
const modelSourceApplyLifetime = 190 * time.Second

const (
	byokUnconfiguredConfigRevision = "unconfigured"
	byokAppliedRevisionPrefix      = "applied:"
)

func byokAppliedRevision(configRevision string, supportsVision bool) string {
	if configRevision == "" || configRevision == byokUnconfiguredConfigRevision {
		return ""
	}
	sum := sha256.Sum256([]byte(configRevision + "\x00vision=" + strconv.FormatBool(supportsVision)))
	return byokAppliedRevisionPrefix + hex.EncodeToString(sum[:])
}

func expectedByokRevisionMatches(expected string, status nodeservicesinternal.ModelSourceStatus) bool {
	liveRevision := ""
	if status.Byok.ConfigRevision != nil {
		liveRevision = *status.Byok.ConfigRevision
	}
	if expected == byokUnconfiguredConfigRevision {
		return !status.Byok.Configured && liveRevision == byokUnconfiguredConfigRevision
	}
	if strings.HasPrefix(expected, byokAppliedRevisionPrefix) {
		if !status.Byok.Configured || liveRevision == "" || liveRevision == byokUnconfiguredConfigRevision || status.Byok.SupportsVision == nil {
			return false
		}
		applied := byokAppliedRevision(liveRevision, *status.Byok.SupportsVision)
		return applied != "" && subtle.ConstantTimeCompare([]byte(expected), []byte(applied)) == 1
	}
	return liveRevision != "" && liveRevision != byokUnconfiguredConfigRevision &&
		subtle.ConstantTimeCompare([]byte(expected), []byte(liveRevision)) == 1
}

// modelSourceRefusalCodes maps the Computer's and Agent Service's refusals a
// Human can act on to their public code; any other is MODEL_SOURCE_FAILED.
var modelSourceRefusalCodes = map[string]httpapi.ModelSourceErrorCode{
	"TOOL_NOT_INSTALLED":       httpapi.ModelSourceErrorCodeModelSourceUnavailable,
	"MODEL_SOURCE_UNAVAILABLE": httpapi.ModelSourceErrorCodeModelSourceUnavailable,
	"MODEL_SOURCE_UNSUPPORTED": httpapi.ModelSourceErrorCodeModelSourceUnavailable,
	"MODEL_SOURCE_STALE":       httpapi.ModelSourceErrorCodeModelSourceStale,
	"RUNTIME_NOT_ENABLED":      httpapi.ModelSourceErrorCodeRuntimeNotEnabled,
	"LOAD_NO_ROOM":             httpapi.ModelSourceErrorCodeLocalModelNoRoom,
	"MEMORY_INSUFFICIENT":      httpapi.ModelSourceErrorCodeLocalModelNoRoom,
	"MODEL_UNKNOWN":            httpapi.ModelSourceErrorCodeLocalModelUnknown,
	"BYOK_INVALID_CONFIG":      httpapi.ModelSourceErrorCodeByokInvalidConfig,
	"BYOK_AUTH_FAILED":         httpapi.ModelSourceErrorCodeByokAuthFailed,
	"BYOK_NOT_FOUND":           httpapi.ModelSourceErrorCodeByokNotFound,
	"BYOK_UNREACHABLE":         httpapi.ModelSourceErrorCodeByokUnreachable,
	"BYOK_UPSTREAM_REJECTED":   httpapi.ModelSourceErrorCodeByokUpstreamRejected,
	"BYOK_GATEWAY_FAILED":      httpapi.ModelSourceErrorCodeByokGatewayFailed,
	"MODEL_SOURCE_TIMEOUT":     httpapi.ModelSourceErrorCodeModelSourceUnconfirmed,
	"MODEL_SOURCE_EXPIRED":     httpapi.ModelSourceErrorCodeModelSourceUnconfirmed,
	"BYOK_CHECK_TIMEOUT":       httpapi.ModelSourceErrorCodeModelSourceUnconfirmed,
}

var modelSourceErrorMessages = map[httpapi.ModelSourceErrorCode]string{
	httpapi.ModelSourceErrorCodeLocalComputerOffline:          "Local Computer is offline",
	httpapi.ModelSourceErrorCodeModelSourceForbidden:          "Only the Computer's owner can change its model source",
	httpapi.ModelSourceErrorCodeModelSourceUnavailable:        "This Computer cannot switch model sources",
	httpapi.ModelSourceErrorCodeModelSourceStale:              "The Computer's model source changed; refresh and try again",
	httpapi.ModelSourceErrorCodeAgentHasActiveRuns:            "Agents on this Computer are working on tasks",
	httpapi.ModelSourceErrorCodeRuntimeNotEnabled:             "The selected AI runtime is not enabled on this Computer",
	httpapi.ModelSourceErrorCodeLocalModelNoRoom:              "There is not enough free memory on the Computer to load this model",
	httpapi.ModelSourceErrorCodeLocalModelUnknown:             "The Computer does not know this model",
	httpapi.ModelSourceErrorCodeByokInvalidConfig:             "The Computer rejected this endpoint configuration",
	httpapi.ModelSourceErrorCodeByokAuthFailed:                "The endpoint rejected the API key",
	httpapi.ModelSourceErrorCodeByokNotFound:                  "Nothing answered at the endpoint address, or it does not serve this model",
	httpapi.ModelSourceErrorCodeByokUnreachable:               "The Computer could not reach the endpoint",
	httpapi.ModelSourceErrorCodeByokUpstreamRejected:          "The endpoint rejected the test request",
	httpapi.ModelSourceErrorCodeByokGatewayFailed:             "The Computer could not configure its local BYOK gateway",
	httpapi.ModelSourceErrorCodeModelSourceFailed:             "The Computer could not change its model source",
	httpapi.ModelSourceErrorCodeModelSourceServiceUnavailable: "Model sources are unavailable",
	httpapi.ModelSourceErrorCodeModelSourceUnconfirmed:        "The Computer did not answer in time",
}

// For these refusals the Computer's own message carries actionable detail
// (the address and HTTP status for endpoint refusals, or the local gateway
// failure reason for BYOK_GATEWAY_FAILED). It never holds the key, and only
// the Computer's owner can send a BYOK request.
var modelSourceComputerMessageCodes = map[httpapi.ModelSourceErrorCode]bool{
	httpapi.ModelSourceErrorCodeByokAuthFailed:       true,
	httpapi.ModelSourceErrorCodeByokNotFound:         true,
	httpapi.ModelSourceErrorCodeByokUnreachable:      true,
	httpapi.ModelSourceErrorCodeByokUpstreamRejected: true,
	httpapi.ModelSourceErrorCodeByokGatewayFailed:    true,
}

const maxComputerMessageLength = 1024

var modelSourceErrorStatuses = map[httpapi.ModelSourceErrorCode]int{
	httpapi.ModelSourceErrorCodeLocalComputerOffline:          http.StatusServiceUnavailable,
	httpapi.ModelSourceErrorCodeModelSourceForbidden:          http.StatusForbidden,
	httpapi.ModelSourceErrorCodeByokGatewayFailed:             http.StatusBadGateway,
	httpapi.ModelSourceErrorCodeModelSourceFailed:             http.StatusBadGateway,
	httpapi.ModelSourceErrorCodeModelSourceServiceUnavailable: http.StatusServiceUnavailable,
	httpapi.ModelSourceErrorCodeModelSourceUnconfirmed:        http.StatusGatewayTimeout,
}

// getLocalComputerModelSource shows any member of the Tenant whether the
// Computer is online; only its owner sees the model source, because the BYOK
// endpoint is theirs.
func (a *App) getLocalComputerModelSource(c *gin.Context) {
	computer, viewerID, ok := a.modelSourceComputer(c)
	if !ok {
		return
	}
	view := httpapi.ModelSourceView{
		ComputerId: computer.ComputerID, ViewerIsOwner: computer.Owner.OwnerActorID == viewerID,
		Online: localComputerOnline(computer.Status, computer.LastSeenAt, time.Now()),
	}
	if !view.ViewerIsOwner || !view.Online {
		c.Header("Cache-Control", "no-store")
		c.JSON(http.StatusOK, view)
		return
	}
	management, ok := a.modelSourceManagement(c)
	if !ok {
		return
	}
	status, err := management.LocalComputerModelSource(c.Request.Context(), modelSourceTarget(computer))
	var refusal *roomagent.ModelSourceError
	switch {
	case errors.Is(err, roomagent.ErrLocalComputerOffline):
		view.Online = false
	case errors.As(err, &refusal) && modelSourceRefusalCodes[refusal.Code] == httpapi.ModelSourceErrorCodeModelSourceUnavailable:
		// A Computer without model sources still shows as online.
	case err != nil:
		a.writeModelSourceFailure(c, computer.ComputerID, "status", err)
		return
	default:
		public, err := publicModelSourceStatus(status)
		if err != nil {
			a.internalError(c, "project Local Computer model source", err)
			return
		}
		view.Status = &public
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, view)
}

// switchLocalComputerModelSource switches the owner's Computer to another
// model source, then updates the affected Agents on it to the model it now
// serves. BYOK and local model switches apply only to Pi Agents so external
// subscription Runtimes (Codex, Claude, Antigravity) stay untouched. Running
// work on targeted Agents blocks the switch unless the owner chose to end it;
// work that starts while the Computer switches keeps its Agent where it is,
// and the owner is asked about it again.
func (a *App) switchLocalComputerModelSource(c *gin.Context) {
	var request httpapi.ModelSourceSwitchRequest
	if !decodeModelSourceRequest(c, &request) || !validModelSourceSwitch(request) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Model source switch is invalid")
		return
	}
	computer, viewerID, ok := a.ownedOnlineModelSourceComputer(c)
	if !ok {
		return
	}
	management, ok := a.modelSourceManagement(c)
	if !ok {
		return
	}
	terminate := request.ForceTerminate != nil && *request.ForceTerminate
	capabilityOnlyRequested := request.CapabilityOnly != nil && *request.CapabilityOnly
	capabilityOnlyExplicitFalse := request.CapabilityOnly != nil && !*request.CapabilityOnly
	if capabilityOnlyRequested && (request.Mode != httpapi.ModelSourceModeByok || terminate) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "capability_only is only valid for a non-forced BYOK capability edit")
		return
	}
	if request.ExpectedConfigRevision != nil && (request.Mode != httpapi.ModelSourceModeByok || strings.TrimSpace(*request.ExpectedConfigRevision) == "") {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "expected_config_revision requires BYOK mode and a non-empty revision")
		return
	}
	directPi := false
	visionOnlyEdit := false
	liveRevision := ""
	var currentStatus nodeservicesinternal.ModelSourceStatus
	if request.Mode == httpapi.ModelSourceModeByok || request.Mode == httpapi.ModelSourceModeLocal {
		var err error
		currentStatus, err = management.LocalComputerModelSource(c.Request.Context(), modelSourceTarget(computer))
		if err != nil {
			a.writeModelSourceFailure(c, computer.ComputerID, "status", err)
			return
		}
		// A Computer may have reconnected to an older service since Settings opened.
		if request.Byok != nil && request.Byok.SupportsVision != nil && currentStatus.Byok.SupportsVision == nil {
			a.writeModelSourceError(c, httpapi.ModelSourceErrorCodeModelSourceUnavailable)
			return
		}
		directPi = currentStatus.DirectPi != nil && *currentStatus.DirectPi
		if currentStatus.Byok.ConfigRevision != nil {
			liveRevision = *currentStatus.Byok.ConfigRevision
		}
		// Infer legacy capability-only intent only when capability_only is absent;
		// explicit capability_only: false always requests a full switch.
		if !capabilityOnlyExplicitFalse {
			visionOnlyEdit = isByokVisionOnlyEdit(currentStatus, request)
		}
		if capabilityOnlyRequested {
			revisionMismatch := (request.ExpectedConfigRevision != nil && (*request.ExpectedConfigRevision == byokUnconfiguredConfigRevision || *request.ExpectedConfigRevision != liveRevision)) ||
				(liveRevision != "" && request.ExpectedConfigRevision == nil)
			if !visionOnlyEdit || revisionMismatch {
				a.writeModelSourceError(c, httpapi.ModelSourceErrorCodeModelSourceStale)
				return
			}
		} else if request.ExpectedConfigRevision != nil && !expectedByokRevisionMatches(*request.ExpectedConfigRevision, currentStatus) {
			a.writeModelSourceError(c, httpapi.ModelSourceErrorCodeModelSourceStale)
			return
		}
	}
	onlyRuntime := modelSourceSwitchOnlyRuntime(request.Mode, directPi)
	tenantID := computer.Owner.TenantID
	if !terminate && !visionOnlyEdit && !capabilityOnlyRequested {
		busy, err := a.agents.BusyComputerAgents(c.Request.Context(), tenantID, viewerID, computer.ComputerID, onlyRuntime)
		if err != nil {
			a.internalError(c, "read busy Agents on a Local Computer", err)
			return
		}
		if len(busy) > 0 {
			a.writeAgentsBusy(c, busy, "")
			return
		}
	}
	commandRuntime := modelSourceCommandRuntime(request, directPi)
	applyPayload := httpapi.ModelSourceSwitchRequest{
		Mode: request.Mode, Runtime: commandRuntime, LocalModelId: request.LocalModelId, Byok: request.Byok,
	}
	// Never drop an explicit caller-supplied expected_config_revision. Forward
	// atomic capability_only and the live revision only when the Computer and
	// Agent Service advertise config_revision, keeping older parsers compatible.
	if request.ExpectedConfigRevision != nil {
		applyPayload.ExpectedConfigRevision = request.ExpectedConfigRevision
	}
	if liveRevision != "" && (capabilityOnlyRequested || visionOnlyEdit) {
		applyPayload.CapabilityOnly = new(true)
		if applyPayload.ExpectedConfigRevision == nil {
			applyPayload.ExpectedConfigRevision = currentStatus.Byok.ConfigRevision
		}
	}
	command, err := reencodeJSON[nodeservicesinternal.ModelSourceApplyCommand](applyPayload)
	if err != nil {
		a.internalError(c, "encode model source switch", err)
		return
	}
	applyCtx, cancelApply := context.WithTimeout(context.WithoutCancel(c.Request.Context()), modelSourceApplyLifetime)
	defer cancelApply()
	status, err := management.ApplyLocalComputerModelSource(applyCtx, modelSourceTarget(computer), command)
	if err != nil {
		a.writeModelSourceFailure(c, computer.ComputerID, "apply", err)
		return
	}
	public, err := publicModelSourceStatus(status)
	if err != nil || status.RuntimeModel == "" || public.Mode != request.Mode {
		a.logger.Warn("model_source.status_invalid", "computer_id", computer.ComputerID, "requested_mode", request.Mode, "returned_mode", public.Mode, "runtime", status.Runtime)
		a.writeModelSourceError(c, httpapi.ModelSourceErrorCodeModelSourceFailed)
		return
	}
	// A capability-only save must never switch Agents or terminate Runs.
	if capabilityOnlyRequested {
		if status.Runtime != currentStatus.Runtime || status.RuntimeModel != currentStatus.RuntimeModel {
			a.writeModelSourceError(c, httpapi.ModelSourceErrorCodeModelSourceStale)
			return
		}
		updated, terminated := 0, 0
		c.JSON(http.StatusOK, httpapi.ModelSourceView{
			ComputerId: computer.ComputerID, ViewerIsOwner: true, Online: true, Status: &public,
			UpdatedAgentCount: &updated, TerminatedRunCount: &terminated,
		})
		return
	}
	// Saving only the BYOK image-input capability from an older client that
	// omits capability_only updates Pi's BYOK profile without switching Agents
	// assigned to local library models back to BYOK.
	if visionOnlyEdit && status.Runtime == currentStatus.Runtime && status.RuntimeModel == currentStatus.RuntimeModel {
		updated, terminated := 0, 0
		c.JSON(http.StatusOK, httpapi.ModelSourceView{
			ComputerId: computer.ComputerID, ViewerIsOwner: true, Online: true, Status: &public,
			UpdatedAgentCount: &updated, TerminatedRunCount: &terminated,
		})
		return
	}
	effort := ""
	if status.ReasoningEffort != nil {
		effort = *status.ReasoningEffort
	}
	effectiveDirectPi := directPi || (status.DirectPi != nil && *status.DirectPi)
	result, err := a.agents.SwitchComputerRuntime(applyCtx, agentregistry.ComputerRuntimeSwitch{
		TenantID: tenantID, OwnerActorID: viewerID, ComputerID: computer.ComputerID,
		OnlyRuntimeType: modelSourceSwitchOnlyRuntime(request.Mode, effectiveDirectPi),
		RuntimeType:     string(status.Runtime), Model: status.RuntimeModel, ReasoningEffort: effort,
		TerminateWork: terminate,
	})
	if err != nil {
		a.internalError(c, "switch Agents to a Local Computer's model source", err)
		return
	}
	a.stopTerminatedRuns(c.Request.Context(), result.TerminatedRuns)
	if len(result.BusyAgents) > 0 {
		// Work started after the first check. The Computer has switched and
		// the idle Agents moved; a retry that ends that work moves the rest.
		appliedRevision := ""
		if request.Mode == httpapi.ModelSourceModeByok && status.Byok.ConfigRevision != nil && *status.Byok.ConfigRevision != "" {
			if status.Byok.SupportsVision != nil {
				appliedRevision = byokAppliedRevision(*status.Byok.ConfigRevision, *status.Byok.SupportsVision)
			} else {
				appliedRevision = *status.Byok.ConfigRevision
			}
		}
		a.writeAgentsBusy(c, result.BusyAgents, appliedRevision)
		return
	}
	updated, terminated := result.UpdatedAgents, len(result.TerminatedRuns)
	c.JSON(http.StatusOK, httpapi.ModelSourceView{
		ComputerId: computer.ComputerID, ViewerIsOwner: true, Online: true, Status: &public,
		UpdatedAgentCount: &updated, TerminatedRunCount: &terminated,
	})
}

// testLocalComputerModelSource probes a BYOK endpoint from the owner's
// Computer without saving it anywhere.
func (a *App) testLocalComputerModelSource(c *gin.Context) {
	var request httpapi.ByokTestRequest
	if !decodeModelSourceRequest(c, &request) || !validByokInput(request.Byok) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "BYOK configuration is invalid")
		return
	}
	computer, _, ok := a.ownedOnlineModelSourceComputer(c)
	if !ok {
		return
	}
	management, ok := a.modelSourceManagement(c)
	if !ok {
		return
	}
	// The text probe checks connectivity even when the Computer has downgraded.
	request.Byok.SupportsVision = nil
	input, err := reencodeJSON[nodeservicesinternal.ByokTestRequest](request)
	if err != nil {
		a.internalError(c, "encode BYOK test", err)
		return
	}
	result, err := management.TestLocalComputerByok(c.Request.Context(), modelSourceTarget(computer), input)
	if err != nil {
		a.writeModelSourceFailure(c, computer.ComputerID, "test", err)
		return
	}
	public, err := reencodeJSON[httpapi.ByokTestResult](result)
	if err != nil {
		a.internalError(c, "project BYOK test", err)
		return
	}
	c.JSON(http.StatusOK, public)
}

// listLocalComputerByokModels lists the models a BYOK endpoint serves, asked
// from the owner's Computer.
func (a *App) listLocalComputerByokModels(c *gin.Context) {
	var endpoint httpapi.ByokEndpointInput
	if err := decodeJSON(c, &endpoint); err != nil ||
		!validByokAddress(endpoint.BaseUrl, endpoint.Path, endpoint.Endpoint, endpoint.Protocol) ||
		(endpoint.ApiKey != nil && len(*endpoint.ApiKey) > 4096) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "BYOK endpoint is invalid")
		return
	}
	computer, _, ok := a.ownedOnlineModelSourceComputer(c)
	if !ok {
		return
	}
	management, ok := a.modelSourceManagement(c)
	if !ok {
		return
	}
	input, err := reencodeJSON[nodeservicesinternal.ByokEndpointInput](endpoint)
	if err != nil {
		a.internalError(c, "encode BYOK endpoint", err)
		return
	}
	list, err := management.ListLocalComputerByokModels(c.Request.Context(), modelSourceTarget(computer), input)
	if err != nil {
		a.writeModelSourceFailure(c, computer.ComputerID, "models", err)
		return
	}
	public, err := reencodeJSON[httpapi.ByokModelList](list)
	if err != nil {
		a.internalError(c, "project BYOK models", err)
		return
	}
	c.JSON(http.StatusOK, public)
}

func (a *App) modelSourceComputer(c *gin.Context) (agentruntimestate.LocalComputer, string, bool) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	viewerID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return agentruntimestate.LocalComputer{}, "", false
	}
	if a.agentRuntimeState == nil {
		a.writeModelSourceError(c, httpapi.ModelSourceErrorCodeModelSourceServiceUnavailable)
		return agentruntimestate.LocalComputer{}, "", false
	}
	computer, err := a.agentRuntimeState.GetLocalComputer(c.Request.Context(), computerID)
	switch {
	case errors.Is(err, agentruntimestate.ErrNotFound), errors.Is(err, agentruntimestate.ErrInvalid),
		err == nil && (computer.Owner.TenantID != tenantID || computer.Status == "removed"):
		a.writeError(c, http.StatusNotFound, "LOCAL_COMPUTER_NOT_FOUND", "Local Computer was not found")
		return agentruntimestate.LocalComputer{}, "", false
	case err != nil:
		a.internalError(c, "read Local Computer for its model source", err)
		return agentruntimestate.LocalComputer{}, "", false
	}
	return computer, viewerID, true
}

func (a *App) ownedOnlineModelSourceComputer(c *gin.Context) (agentruntimestate.LocalComputer, string, bool) {
	computer, viewerID, ok := a.modelSourceComputer(c)
	switch {
	case !ok:
		return agentruntimestate.LocalComputer{}, "", false
	case computer.Owner.OwnerActorID != viewerID:
		a.writeModelSourceError(c, httpapi.ModelSourceErrorCodeModelSourceForbidden)
		return agentruntimestate.LocalComputer{}, "", false
	case !localComputerOnline(computer.Status, computer.LastSeenAt, time.Now()):
		a.writeModelSourceError(c, httpapi.ModelSourceErrorCodeLocalComputerOffline)
		return agentruntimestate.LocalComputer{}, "", false
	}
	return computer, viewerID, true
}

func (a *App) modelSourceManagement(c *gin.Context) (roomagent.ModelSourceManagement, bool) {
	management, ok := a.localComputers.(roomagent.ModelSourceManagement)
	if !ok || a.agents == nil {
		a.writeModelSourceError(c, httpapi.ModelSourceErrorCodeModelSourceServiceUnavailable)
		return nil, false
	}
	return management, true
}

func modelSourceTarget(computer agentruntimestate.LocalComputer) roomagent.ModelSourceTarget {
	return roomagent.ModelSourceTarget{
		TenantID: computer.Owner.TenantID, OwnerActorID: computer.Owner.OwnerActorID, ComputerID: computer.ComputerID,
	}
}

// stopTerminatedRuns asks Agent Service to stop the live processes of the
// Runs a switch ended. TeamHub already ended them; a failure only leaves a
// process running until its next exchange with TeamHub fences it.
func (a *App) stopTerminatedRuns(ctx context.Context, runs []agentruntimestate.TerminatedLocalRun) {
	gateway, ok := a.agentManagement.(roomagent.RunManagement)
	if !ok || len(runs) == 0 {
		return
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), modelSourceRunStopLifetime)
	defer cancel()
	for _, run := range runs {
		if run.RoomID == "" {
			continue
		}
		if _, err := gateway.CancelRun(ctx, roomagent.RunCancelCommand{
			RequestID: ids.New("model_source_stop"), RunID: run.RunID, AgentID: run.AgentManagementID, RoomID: run.RoomID,
		}); err != nil {
			a.logger.Warn("model_source.run_stop_failed", "run_id", run.RunID, "error", err)
		}
	}
}

func (a *App) writeAgentsBusy(c *gin.Context, agents []agentregistry.BusyComputerAgent, appliedConfigRevision string) {
	code := string(httpapi.ModelSourceErrorCodeAgentHasActiveRuns)
	details := make([]httpapi.ErrorDetail, len(agents))
	for index, agent := range agents {
		details[index] = httpapi.ErrorDetail{Code: &code, Field: "agent", Reason: agent.Name}
	}
	if appliedConfigRevision != "" {
		requestID, _ := c.Get("request_id")
		rev := appliedConfigRevision
		c.JSON(http.StatusConflict, httpapi.ModelSourceErrorResponse{Error: httpapi.ModelSourceError{
			Code:                  httpapi.ModelSourceErrorCodeAgentHasActiveRuns,
			Message:               modelSourceErrorMessages[httpapi.ModelSourceErrorCodeAgentHasActiveRuns],
			RequestId:             requestID.(string),
			Details:               &details,
			AppliedConfigRevision: &rev,
		}})
		return
	}
	a.writeErrorWithDetails(c, http.StatusConflict, code, modelSourceErrorMessages[httpapi.ModelSourceErrorCodeAgentHasActiveRuns], details)
}

func (a *App) writeModelSourceFailure(c *gin.Context, computerID, action string, err error) {
	var refusal *roomagent.ModelSourceError
	switch {
	case errors.Is(err, roomagent.ErrLocalComputerNotFound):
		a.writeError(c, http.StatusNotFound, "LOCAL_COMPUTER_NOT_FOUND", "Local Computer was not found")
	case errors.Is(err, roomagent.ErrLocalComputerOffline):
		a.writeModelSourceError(c, httpapi.ModelSourceErrorCodeLocalComputerOffline)
	case errors.Is(err, context.DeadlineExceeded):
		a.logger.Warn("model_source.timeout", "computer_id", computerID, "action", action)
		a.writeModelSourceError(c, httpapi.ModelSourceErrorCodeModelSourceUnconfirmed)
	case errors.Is(err, context.Canceled) && c.Request != nil && c.Request.Context().Err() != nil:
		a.logger.Info("model_source.canceled", "computer_id", computerID, "action", action)
		a.writeModelSourceError(c, httpapi.ModelSourceErrorCodeModelSourceUnconfirmed)
	case errors.As(err, &refusal):
		code, known := modelSourceRefusalCodes[refusal.Code]
		if !known {
			a.logger.Warn("model_source.refused", "computer_id", computerID, "action", action, "refusal_code", refusal.Code)
			code = httpapi.ModelSourceErrorCodeModelSourceFailed
		} else if code == httpapi.ModelSourceErrorCodeByokGatewayFailed {
			a.logger.Warn("model_source.gateway_failed", "computer_id", computerID, "action", action, "refusal_code", refusal.Code)
		}
		message := modelSourceErrorMessages[code]
		var details []httpapi.ErrorDetail
		safeMessage := safeComputerMessage(refusal.Message)
		if modelSourceComputerMessageCodes[code] && safeMessage != "" {
			message = safeMessage
			if code == httpapi.ModelSourceErrorCodeByokGatewayFailed {
				details = []httpapi.ErrorDetail{{Field: "gateway", Reason: safeMessage}}
			}
		}
		a.writeModelSourceErrorDetails(c, code, message, details)
	default:
		a.logger.Error("model_source.failed", "computer_id", computerID, "action", action, "error", err)
		a.writeModelSourceError(c, httpapi.ModelSourceErrorCodeModelSourceServiceUnavailable)
	}
}

var (
	computerMessageURLQueryPattern     = regexp.MustCompile(`(?i)(\b[a-z][a-z0-9+.-]*://[^\s?#"'\)\]}]+)\?[^\s"'<>)\]}]*`)
	computerMessageURLUserinfoPattern  = regexp.MustCompile(`(?i)(\b[a-z][a-z0-9+.-]*://)[^\s/@"'<>]+:[^\s/@"'<>]*@`)
	computerMessageBearerPattern       = regexp.MustCompile(`(?i)\b(Bearer|Basic)\s+[^\s,;\"'<>)\]}]+`)
	computerMessageTokenPattern        = regexp.MustCompile(`\b(?:(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}|(?:gh[pousr]|glpat)[-_][A-Za-z0-9_-]{16,}|github_pat_[A-Za-z0-9_-]{20,}|AIza[A-Za-z0-9_-]{35}|AKIA[A-Z0-9]{16})\b`)
	computerMessageSecretAssignPattern = regexp.MustCompile(`(?i)\b(api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|secret|password|passwd|authorization)\b(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;\"'<>)\]}]+)`)
	computerMessageWinHomeSingleQuoted = regexp.MustCompile(`(?i)'(?:\\\\\?\\)?[A-Z]:(?:\\|/)Users(?:\\|/)[^']*'`)
	computerMessageWinHomeDoubleQuoted = regexp.MustCompile(`(?i)"(?:\\\\\?\\)?[A-Z]:(?:\\|/)Users(?:\\|/)[^"]*"`)
	computerMessageWinHomePathPattern  = regexp.MustCompile(`(?i)(^|[\s"'(\[=,:])(?:\\\\\?\\)?[A-Z]:(?:\\|/)Users(?:\\|/)[^\s"'<>)\]}]+`)
	computerMessageUnixHomeSingleQuote = regexp.MustCompile(`'/(?:home|Users|root)/[^']*'`)
	computerMessageUnixHomeDoubleQuote = regexp.MustCompile(`"/(?:home|Users|root)/[^"]*"`)
	computerMessageUnixHomePathPattern = regexp.MustCompile(`(^|[\s"'(\[=,:])/(?:home|Users|root)/[^\s"'<>)\]}]+`)
	computerMessageHomeRelSingleQuoted = regexp.MustCompile(`'~[/\\][^']*'`)
	computerMessageHomeRelDoubleQuoted = regexp.MustCompile(`"~[/\\][^"]*"`)
	computerMessageHomeRelPathPattern  = regexp.MustCompile(`(^|[\s"'(\[=,:])~[/\\][^\s"'<>)\]}]+`)
)

// scrubComputerMessage removes secrets, URL query strings/userinfo, and
// user-home paths while preserving benign system binary paths such as /bin/ps.
func scrubComputerMessage(message string) string {
	scrubbed := computerMessageURLQueryPattern.ReplaceAllString(message, "${1}?[REDACTED]")
	scrubbed = computerMessageURLUserinfoPattern.ReplaceAllString(scrubbed, "${1}[REDACTED]@")
	scrubbed = computerMessageBearerPattern.ReplaceAllString(scrubbed, "${1} [REDACTED]")
	scrubbed = computerMessageSecretAssignPattern.ReplaceAllString(scrubbed, "${1}${2}[REDACTED]")
	scrubbed = computerMessageTokenPattern.ReplaceAllString(scrubbed, "[REDACTED]")
	scrubbed = computerMessageWinHomeSingleQuoted.ReplaceAllString(scrubbed, "'[REDACTED PATH]'")
	scrubbed = computerMessageWinHomeDoubleQuoted.ReplaceAllString(scrubbed, `"[REDACTED PATH]"`)
	scrubbed = computerMessageWinHomePathPattern.ReplaceAllString(scrubbed, "${1}[REDACTED PATH]")
	scrubbed = computerMessageUnixHomeSingleQuote.ReplaceAllString(scrubbed, "'[REDACTED PATH]'")
	scrubbed = computerMessageUnixHomeDoubleQuote.ReplaceAllString(scrubbed, `"[REDACTED PATH]"`)
	scrubbed = computerMessageUnixHomePathPattern.ReplaceAllString(scrubbed, "${1}[REDACTED PATH]")
	scrubbed = computerMessageHomeRelSingleQuoted.ReplaceAllString(scrubbed, "'[REDACTED PATH]'")
	scrubbed = computerMessageHomeRelDoubleQuoted.ReplaceAllString(scrubbed, `"[REDACTED PATH]"`)
	scrubbed = computerMessageHomeRelPathPattern.ReplaceAllString(scrubbed, "${1}[REDACTED PATH]")
	return strings.Join(strings.Fields(scrubbed), " ")
}

// safeComputerMessage scrubs secrets/paths and drops overlong text.
func safeComputerMessage(message string) string {
	cleaned := scrubComputerMessage(message)
	if cleaned == "" || len(cleaned) > maxComputerMessageLength {
		return ""
	}
	return cleaned
}

func (a *App) writeModelSourceError(c *gin.Context, code httpapi.ModelSourceErrorCode) {
	a.writeModelSourceErrorDetails(c, code, modelSourceErrorMessages[code], nil)
}

func (a *App) writeModelSourceErrorDetails(c *gin.Context, code httpapi.ModelSourceErrorCode, message string, details []httpapi.ErrorDetail) {
	status, found := modelSourceErrorStatuses[code]
	if !found {
		status = http.StatusConflict
	}
	if len(details) > 0 {
		a.writeErrorWithDetails(c, status, string(code), message, details)
		return
	}
	a.writeError(c, status, string(code), message)
}

func modelSourceSwitchOnlyRuntime(mode httpapi.ModelSourceMode, directPi bool) string {
	if !directPi {
		return ""
	}
	switch mode {
	case httpapi.ModelSourceModeByok, httpapi.ModelSourceModeLocal:
		return string(httpapi.ModelSourceRuntimePi)
	default:
		return ""
	}
}

// isByokVisionOnlyEdit reports whether request is a non-forced edit updating
// only the saved BYOK image-input capability (including an idempotent retry of
// the same value) on an already-active direct-Pi Computer without changing
// endpoint, model, key, or context window.
func isByokVisionOnlyEdit(current nodeservicesinternal.ModelSourceStatus, request httpapi.ModelSourceSwitchRequest) bool {
	if request.ForceTerminate != nil && *request.ForceTerminate {
		return false
	}
	if request.Mode != httpapi.ModelSourceModeByok || current.Mode != nodeservicesinternal.ModelSourceModeByok ||
		current.DirectPi == nil || !*current.DirectPi || !current.Byok.Configured ||
		request.Byok == nil || request.Byok.SupportsVision == nil || current.Byok.SupportsVision == nil {
		return false
	}
	if request.Byok.ApiKey != nil {
		return false
	}
	if current.Byok.KeySaved && (request.Byok.ReuseSavedKey == nil || !*request.Byok.ReuseSavedKey) {
		return false
	}
	if request.Byok.ContextWindow != nil && (current.Byok.ContextWindow == nil || *request.Byok.ContextWindow != *current.Byok.ContextWindow) {
		return false
	}
	if current.Byok.BaseUrl == nil || current.Byok.Protocol == nil || current.Byok.ModelId == nil {
		return false
	}
	savedModelID := strings.TrimSpace(*current.Byok.ModelId)
	if current.Runtime != nodeservicesinternal.ModelSourceRuntimePi ||
		current.RuntimeModel != "localmodels-byok/"+savedModelID {
		return false
	}
	savedBase := normalizeByokBaseURL(*current.Byok.BaseUrl)
	reqBase := normalizeByokBaseURL(request.Byok.BaseUrl)
	if savedBase == "" || savedBase != reqBase {
		return false
	}
	savedPath, savedEndpoint := "", ""
	if current.Byok.Path != nil {
		savedPath = *current.Byok.Path
	}
	if current.Byok.Endpoint != nil {
		savedEndpoint = *current.Byok.Endpoint
	}
	return request.Byok.Path == savedPath &&
		request.Byok.Endpoint == savedEndpoint &&
		string(request.Byok.Protocol) == string(*current.Byok.Protocol) &&
		strings.TrimSpace(request.Byok.ModelId) == savedModelID
}

func normalizeByokBaseURL(raw string) string {
	trimmed := strings.TrimRight(strings.TrimSpace(raw), "/")
	if trimmed == "" {
		return ""
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Scheme == "" || parsed.Host == "" {
		return trimmed
	}
	parsed.Scheme = strings.ToLower(parsed.Scheme)
	parsed.Host = strings.ToLower(parsed.Host)
	parsed.Path = strings.TrimRight(parsed.Path, "/")
	return parsed.String()
}

func modelSourceCommandRuntime(request httpapi.ModelSourceSwitchRequest, directPi bool) *httpapi.ModelSourceRuntime {
	if directPi && (request.Mode == httpapi.ModelSourceModeByok || request.Mode == httpapi.ModelSourceModeLocal) {
		pi := httpapi.ModelSourceRuntimePi
		return &pi
	}
	if !directPi && request.Mode == httpapi.ModelSourceModeByok && request.Runtime == nil && request.Byok != nil {
		var legacy httpapi.ModelSourceRuntime
		switch request.Byok.Protocol {
		case httpapi.ByokProtocolAnthropic:
			legacy = httpapi.ModelSourceRuntimeClaude
		case httpapi.ByokProtocolOpenaiResponses:
			legacy = httpapi.ModelSourceRuntimeCodex
		default:
			legacy = httpapi.ModelSourceRuntimePi
		}
		return &legacy
	}
	return request.Runtime
}

// The struct decoder folds key case, accepts duplicate keys, and treats
// null as an omitted optional boolean. Check both flat objects before any
// owner declaration can be lost or overwritten during typed decoding.
func decodeModelSourceRequest(c *gin.Context, target any) bool {
	var raw json.RawMessage
	if err := decodeJSON(c, &raw); err != nil {
		return false
	}
	return validModelSourceFields(json.NewDecoder(bytes.NewReader(raw)), true) &&
		decodeStrictJSONBytes(raw, target) == nil
}

var modelSourceFieldName = regexp.MustCompile(`^[a-z_]+$`)

func validModelSourceFields(decoder *json.Decoder, allowByok bool) bool {
	if tok, err := decoder.Token(); err != nil || tok != json.Delim('{') {
		return false
	}
	seen := make(map[string]bool)
	for decoder.More() {
		tok, err := decoder.Token()
		name, ok := tok.(string)
		if err != nil || !ok || !modelSourceFieldName.MatchString(name) || seen[name] {
			return false
		}
		seen[name] = true
		if name == "byok" {
			if !allowByok || !validModelSourceFields(decoder, false) {
				return false
			}
			continue
		}
		value, err := decoder.Token()
		if _, nested := value.(json.Delim); err != nil || nested {
			return false
		}
		switch name {
		case "supports_vision", "reuse_saved_key", "force_terminate", "capability_only":
			if _, ok := value.(bool); !ok {
				return false
			}
		case "expected_config_revision":
			if _, ok := value.(string); !ok {
				return false
			}
		}
	}
	tok, err := decoder.Token()
	return err == nil && tok == json.Delim('}')
}

func validModelSourceSwitch(request httpapi.ModelSourceSwitchRequest) bool {
	if request.Runtime != nil && !request.Runtime.Valid() {
		return false
	}
	switch request.Mode {
	case httpapi.ModelSourceModeByok:
		return request.LocalModelId == nil && request.Byok != nil && validByokInput(*request.Byok)
	case httpapi.ModelSourceModeSubscription:
		return request.Runtime != nil && *request.Runtime != httpapi.ModelSourceRuntimePi &&
			request.LocalModelId == nil && request.Byok == nil
	case httpapi.ModelSourceModeLocal:
		return (request.Runtime == nil || *request.Runtime == httpapi.ModelSourceRuntimePi) && request.Byok == nil &&
			(request.LocalModelId == nil || localModelIDPattern.MatchString(*request.LocalModelId))
	}
	return false
}

// byokURLPathPattern matches a BYOK path or endpoint: empty, or whole
// segments each led by one slash, so it can only extend the base URL's path.
// Keep in sync with BYOK_URL_PATH_PATTERN in packages/service-kit/src/byok-endpoint.ts.
var byokURLPathPattern = regexp.MustCompile(`^(/[^/?#\s\\]+)*$`)

func validByokAddress(baseURL, path, endpoint string, protocol httpapi.ByokProtocol) bool {
	return strings.TrimSpace(baseURL) != "" && len(baseURL) <= 2048 && protocol.Valid() &&
		len(path) <= 256 && byokURLPathPattern.MatchString(path) &&
		len(endpoint) <= 256 && byokURLPathPattern.MatchString(endpoint)
}

func validByokInput(input httpapi.ByokInput) bool {
	return validByokAddress(input.BaseUrl, input.Path, input.Endpoint, input.Protocol) &&
		strings.TrimSpace(input.ModelId) != "" && len(input.ModelId) <= 256 &&
		(input.ApiKey == nil || len(*input.ApiKey) <= 4096) &&
		(input.ContextWindow == nil || *input.ContextWindow >= 1)
}

func publicModelSourceStatus(status nodeservicesinternal.ModelSourceStatus) (httpapi.ModelSourceStatus, error) {
	public, err := reencodeJSON[httpapi.ModelSourceStatus](status)
	if err == nil && (!public.Mode.Valid() || !public.Runtime.Valid()) {
		err = errors.New("model source status has an unknown mode or Runtime")
	}
	return public, err
}

// reencodeJSON converts between generated contract types that share a wire
// shape.
func reencodeJSON[T any](value any) (T, error) {
	var converted T
	encoded, err := json.Marshal(value)
	if err == nil {
		err = json.Unmarshal(encoded, &converted)
	}
	return converted, err
}
