package app

import (
	"context"
	"errors"
	"net/http"
	"regexp"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

var (
	publicPluginIDPattern     = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,31}$`)
	publicPluginEnvKeyPattern = regexp.MustCompile(`^[A-Z][A-Z0-9_]{0,63}$`)
)

var localPluginRefusalCodes = map[string]httpapi.PluginErrorCode{
	"LOCAL_PLUGIN_FORBIDDEN":      httpapi.PluginErrorCodeForbidden,
	"LOCAL_PLUGIN_NOT_FOUND":      httpapi.PluginErrorCodeNotFound,
	"LOCAL_PLUGIN_UNAVAILABLE":    httpapi.PluginErrorCodeUnavailable,
	"RUNTIME_NOT_ENABLED":         httpapi.PluginErrorCodeUnavailable,
	"LOCAL_PLUGIN_INVALID_CONFIG": httpapi.PluginErrorCodeInvalidConfig,
	"LOCAL_PLUGIN_AUTH_FAILED":    httpapi.PluginErrorCodeAuthFailed,
	"LOCAL_PLUGIN_PROBE_FAILED":   httpapi.PluginErrorCodeProbeFailed,
	"LOCAL_PLUGIN_TIMEOUT":        httpapi.PluginErrorCodeUnconfirmed,
	"LOCAL_PLUGIN_EXPIRED":        httpapi.PluginErrorCodeUnconfirmed,
}

var localPluginErrorMessages = map[httpapi.PluginErrorCode]string{
	httpapi.PluginErrorCodeLocalComputerOffline: "Local Computer is offline",
	httpapi.PluginErrorCodeForbidden:            "Only the Computer's owner can configure its local plugins",
	httpapi.PluginErrorCodeNotFound:             "The requested local plugin is not registered on this Computer",
	httpapi.PluginErrorCodeUnavailable:          "This Computer does not support external local plugin configuration",
	httpapi.PluginErrorCodeInvalidConfig:        "The Computer rejected this local plugin configuration",
	httpapi.PluginErrorCodeAuthFailed:           "The local plugin rejected the configured credentials",
	httpapi.PluginErrorCodeProbeFailed:          "The Computer could not probe the local plugin",
	httpapi.PluginErrorCodeServiceUnavailable:   "local plugin management is unavailable",
	httpapi.PluginErrorCodeUnconfirmed:          "The Computer did not answer in time",
}

var localPluginComputerMessageCodes = map[httpapi.PluginErrorCode]bool{
	httpapi.PluginErrorCodeInvalidConfig: true,
	httpapi.PluginErrorCodeAuthFailed:    true,
	httpapi.PluginErrorCodeProbeFailed:   true,
}

var localPluginErrorStatuses = map[httpapi.PluginErrorCode]int{
	httpapi.PluginErrorCodeLocalComputerOffline: http.StatusServiceUnavailable,
	httpapi.PluginErrorCodeForbidden:            http.StatusForbidden,
	httpapi.PluginErrorCodeNotFound:             http.StatusNotFound,
	httpapi.PluginErrorCodeUnavailable:          http.StatusConflict,
	httpapi.PluginErrorCodeInvalidConfig:        http.StatusConflict,
	httpapi.PluginErrorCodeAuthFailed:           http.StatusBadGateway,
	httpapi.PluginErrorCodeProbeFailed:          http.StatusBadGateway,
	httpapi.PluginErrorCodeServiceUnavailable:   http.StatusServiceUnavailable,
	httpapi.PluginErrorCodeUnconfirmed:          http.StatusGatewayTimeout,
}

func (a *App) configureLocalComputerPlugin(c *gin.Context) {
	pluginID := c.Param("pluginId")
	if !publicPluginIDPattern.MatchString(pluginID) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "local plugin identifier is invalid")
		return
	}
	var request httpapi.PluginConfigureRequest
	if err := decodeJSON(c, &request); err != nil || !validPluginConfigureRequest(request) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "local plugin configuration request is invalid")
		return
	}
	computer, ok := a.ownedOnlinePluginComputer(c)
	if !ok {
		return
	}
	management, ok := a.localComputers.(roomagent.PluginManagement)
	if !ok {
		a.writePluginError(c, httpapi.PluginErrorCodeServiceUnavailable)
		return
	}
	internalReq, err := reencodeJSON[nodeservicesinternal.PluginConfigureRequest](request)
	if err != nil {
		a.internalError(c, "encode local plugin configuration", err)
		return
	}
	updated, err := management.ConfigureLocalComputerPlugin(
		c.Request.Context(),
		modelSourceTarget(computer),
		pluginID,
		internalReq,
	)
	if err != nil {
		a.writePluginFailure(c, computer.ComputerID, pluginID, err)
		return
	}
	publicPlugin, err := reencodeJSON[httpapi.LocalComputerPlugin](updated)
	if err != nil {
		a.internalError(c, "project Local Computer local plugin", err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, httpapi.PluginConfigureView{
		ComputerId:      computer.ComputerID,
		ViewerIsOwner:   true,
		Online:          true,
		AllowUnverified: publicPlugin.AllowUnverified,
		Plugin:          publicPlugin,
	})
}

func validPluginConfigureRequest(request httpapi.PluginConfigureRequest) bool {
	if request.AuthorizeConnector != nil && request.DisconnectConnector != nil {
		return false
	}
	connector := request.AuthorizeConnector
	if connector == nil {
		connector = request.DisconnectConnector
	}
	if connector != nil {
		return publicPluginIDPattern.MatchString(*connector) &&
			request.Fingerprint != nil && len(*request.Fingerprint) == 64 && request.Enabled == nil &&
			request.Uninstall == nil && request.AllowUnverified == nil && request.Env == nil && request.ClearEnvKeys == nil
	}
	if request.Env != nil {
		if len(*request.Env) > 16 {
			return false
		}
		for k, v := range *request.Env {
			if !publicPluginEnvKeyPattern.MatchString(k) || len(v) > 4096 {
				return false
			}
		}
	}
	if request.ClearEnvKeys != nil {
		if len(*request.ClearEnvKeys) > 16 {
			return false
		}
		for _, k := range *request.ClearEnvKeys {
			if !publicPluginEnvKeyPattern.MatchString(k) {
				return false
			}
		}
	}
	return true
}

func (a *App) ownedOnlinePluginComputer(c *gin.Context) (agentruntimestate.LocalComputer, bool) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	viewerID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return agentruntimestate.LocalComputer{}, false
	}
	if a.agentRuntimeState == nil {
		a.writePluginError(c, httpapi.PluginErrorCodeServiceUnavailable)
		return agentruntimestate.LocalComputer{}, false
	}
	computer, err := a.agentRuntimeState.GetLocalComputer(c.Request.Context(), computerID)
	switch {
	case errors.Is(err, agentruntimestate.ErrNotFound), errors.Is(err, agentruntimestate.ErrInvalid),
		err == nil && (computer.Owner.TenantID != tenantID || computer.Status == "removed"):
		a.writeError(c, http.StatusNotFound, "LOCAL_COMPUTER_NOT_FOUND", "Local Computer was not found")
		return agentruntimestate.LocalComputer{}, false
	case err != nil:
		a.internalError(c, "read Local Computer for local plugin configuration", err)
		return agentruntimestate.LocalComputer{}, false
	case computer.Owner.OwnerActorID != viewerID:
		a.writePluginError(c, httpapi.PluginErrorCodeForbidden)
		return agentruntimestate.LocalComputer{}, false
	case !localComputerOnline(computer.Status, computer.LastSeenAt, time.Now()):
		a.writePluginError(c, httpapi.PluginErrorCodeLocalComputerOffline)
		return agentruntimestate.LocalComputer{}, false
	}
	return computer, true
}

func (a *App) writePluginFailure(c *gin.Context, computerID, pluginID string, err error) {
	var refusal *roomagent.PluginError
	switch {
	case errors.Is(err, roomagent.ErrLocalComputerNotFound):
		a.writeError(c, http.StatusNotFound, "LOCAL_COMPUTER_NOT_FOUND", "Local Computer was not found")
	case errors.Is(err, roomagent.ErrLocalComputerOffline):
		a.writePluginError(c, httpapi.PluginErrorCodeLocalComputerOffline)
	case errors.Is(err, context.DeadlineExceeded):
		a.logger.Warn("local_plugin.timeout", "computer_id", computerID, "plugin_id", pluginID)
		a.writePluginError(c, httpapi.PluginErrorCodeUnconfirmed)
	case errors.Is(err, context.Canceled) && c.Request != nil && c.Request.Context().Err() != nil:
		a.logger.Info("local_plugin.canceled", "computer_id", computerID, "plugin_id", pluginID)
		a.writePluginError(c, httpapi.PluginErrorCodeUnconfirmed)
	case errors.As(err, &refusal):
		code, known := localPluginRefusalCodes[refusal.Code]
		if !known {
			a.logger.Warn("local_plugin.refused", "computer_id", computerID, "plugin_id", pluginID, "refusal_code", refusal.Code)
			code = httpapi.PluginErrorCodeProbeFailed
		}
		message := localPluginErrorMessages[code]
		if localPluginComputerMessageCodes[code] {
			if safe := safeComputerMessage(refusal.Message); safe != "" {
				message = safe
			}
		}
		status := localPluginErrorStatuses[code]
		if status == 0 {
			status = http.StatusConflict
		}
		a.writeError(c, status, string(code), message)
	default:
		a.logger.Error("local_plugin.failed", "computer_id", computerID, "plugin_id", pluginID, "error", err)
		a.writePluginError(c, httpapi.PluginErrorCodeServiceUnavailable)
	}
}

func (a *App) writePluginError(c *gin.Context, code httpapi.PluginErrorCode) {
	status := localPluginErrorStatuses[code]
	if status == 0 {
		status = http.StatusConflict
	}
	a.writeError(c, status, string(code), localPluginErrorMessages[code])
}
