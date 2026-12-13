package roomagent

import (
	"context"
	"fmt"
	"net/http"
	"regexp"

	"github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
)

var localPluginIDPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,31}$`)

// PluginError is a structured refusal reported by the Computer or Agent
// Service for an owner-scoped local plugin configuration command.
type PluginError struct {
	Code    string
	Message string
}

func (e *PluginError) Error() string { return "local plugin refused: " + e.Code }

// PluginManagement configures and probes a local plugin on the owner's connected Computer. Secret values stay inside the
// transient request body and are never logged or persisted in TeamHub.
type PluginManagement interface {
	ConfigureLocalComputerPlugin(
		ctx context.Context,
		target ModelSourceTarget,
		pluginID string,
		request nodeservicesinternal.PluginConfigureRequest,
	) (nodeservicesinternal.LocalComputerPlugin, error)
}

// ConfigureLocalComputerPlugin forwards an owner-scoped local plugin
// configuration update to the Computer through Agent Management and returns its
// redacted diagnostic view.
func (g *HTTPGateway) ConfigureLocalComputerPlugin(
	ctx context.Context,
	target ModelSourceTarget,
	pluginID string,
	request nodeservicesinternal.PluginConfigureRequest,
) (nodeservicesinternal.LocalComputerPlugin, error) {
	if !validModelSourceTarget(target) || !localPluginIDPattern.MatchString(pluginID) {
		return nodeservicesinternal.LocalComputerPlugin{}, ErrLocalComputerNotFound
	}
	probeCtx, cancel := context.WithTimeout(ctx, localModelSourceProbeTimeout)
	defer cancel()
	response, err := g.modelSourceClient.ConfigureLocalComputerPluginWithResponse(
		probeCtx,
		target.TenantID,
		target.OwnerActorID,
		target.ComputerID,
		pluginID,
		request,
	)
	if err != nil {
		return nodeservicesinternal.LocalComputerPlugin{}, fmt.Errorf("local plugin configure: %w", err)
	}
	if response.StatusCode() == http.StatusOK && response.JSON200 != nil {
		return *response.JSON200, nil
	}
	return nodeservicesinternal.LocalComputerPlugin{}, localPluginGatewayError(
		response.StatusCode(),
		firstError(response.JSON400, response.JSON404, response.JSON409, response.JSON502, response.JSON503),
	)
}

func localPluginGatewayError(status int, body *nodeservicesinternal.ErrorResponse) error {
	switch {
	case status == http.StatusNotFound && (body == nil || body.Error.Code == "" || body.Error.Code == "LOCAL_COMPUTER_NOT_FOUND"):
		return ErrLocalComputerNotFound
	case body != nil && body.Error.Code == "LOCAL_COMPUTER_OFFLINE":
		return ErrLocalComputerOffline
	case body != nil && body.Error.Code != "":
		return &PluginError{Code: body.Error.Code, Message: body.Error.Message}
	}
	return fmt.Errorf("AgentManagement returned status %d for a local plugin command", status)
}
