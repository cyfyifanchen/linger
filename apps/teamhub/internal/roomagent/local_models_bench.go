package roomagent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"time"

	"github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
)

// Errors of post-deploy local model benchmark calls besides the Computer's own
// structured refusals.
var (
	// ErrLocalModelBenchUnsupported reports that the connected Computer does
	// not support post-deploy local model benchmarks.
	ErrLocalModelBenchUnsupported = errors.New("Local Computer does not support post-deploy benchmarks")
	// ErrLocalModelBenchTimeout reports that the Computer did not answer the
	// benchmark command before its deadline.
	ErrLocalModelBenchTimeout = errors.New("Local Computer did not answer the benchmark command")
	// ErrLocalModelBenchFailed reports that the Computer failed to execute a
	// benchmark query or action (HTTP 502 from Agent Service).
	ErrLocalModelBenchFailed = errors.New("Local Computer failed the benchmark operation")
)

// LocalModelBenchStartCommand asks Agent Service to start a post-deploy
// benchmark on an owned Local Computer.
type LocalModelBenchStartCommand struct {
	TenantID, OwnerActorID, ComputerID, ModelID string
	RequestID                                   string
	Tests                                       []string
	Preset                                      string
	NoHistory                                   *bool
	ExpiresAt                                   time.Time
}

// LocalModelBenchRefusal carries the Computer's refusal code and optional
// human-readable detail.
type LocalModelBenchRefusal struct {
	Code   string
	Detail string
}

// LocalModelBenchStartResult is the Computer's immediate answer to a benchmark
// start request: either accepted with a RunID or refused.
type LocalModelBenchStartResult struct {
	Accepted bool
	RunID    string
	Refusal  *LocalModelBenchRefusal
}

// LocalModelBenchCancelCommand asks Agent Service to cancel an active
// post-deploy benchmark on an owned Local Computer.
type LocalModelBenchCancelCommand struct {
	TenantID, OwnerActorID, ComputerID, ModelID string
	RequestID                                   string
	RunID                                       string
	ExpiresAt                                   time.Time
}

// LocalModelBenchCancelResult reports whether an active benchmark was signaled
// to stop.
type LocalModelBenchCancelResult struct {
	Cancelled bool
	RunID     string
}

// LocalModelBenchStreamRequest opens the ephemeral SSE stream of live and
// replayed benchmark events from Agent Service.
type LocalModelBenchStreamRequest struct {
	TenantID, OwnerActorID, ComputerID, ModelID string
	AfterSeq                                    *int
	LastEventID                                 string
}

// LocalModelBenchHistoryCommand reads the local rolling empirical history for
// one model from the owner's connected Computer.
type LocalModelBenchHistoryCommand struct {
	TenantID, OwnerActorID, ComputerID, ModelID string
}

// LocalModelBenchManagement is TeamHub's optional gateway interface for
// post-deploy local model benchmarking.
type LocalModelBenchManagement interface {
	StartLocalModelBenchmark(ctx context.Context, command LocalModelBenchStartCommand) (LocalModelBenchStartResult, error)
	CancelLocalModelBenchmark(ctx context.Context, command LocalModelBenchCancelCommand) (LocalModelBenchCancelResult, error)
	OpenLocalModelBenchmarkStream(ctx context.Context, req LocalModelBenchStreamRequest) (*http.Response, error)
	GetLocalModelBenchmarkHistory(ctx context.Context, command LocalModelBenchHistoryCommand) (*nodeservicesinternal.LocalModelBenchHistory, error)
}

// StartLocalModelBenchmark forwards a benchmark start request to Agent Service
// and returns the Computer's immediate accepted or refused answer.
func (g *HTTPGateway) StartLocalModelBenchmark(ctx context.Context, command LocalModelBenchStartCommand) (LocalModelBenchStartResult, error) {
	if !opaqueIDPattern.MatchString(command.TenantID) || !opaqueIDPattern.MatchString(command.OwnerActorID) || !opaqueIDPattern.MatchString(command.ComputerID) || command.ModelID == "" {
		return LocalModelBenchStartResult{}, ErrLocalComputerNotFound
	}
	pillars := make([]nodeservicesinternal.LocalModelBenchPillar, len(command.Tests))
	for i, pillar := range command.Tests {
		pillars[i] = nodeservicesinternal.LocalModelBenchPillar(pillar)
	}
	request := nodeservicesinternal.LocalModelBenchStartCommand{
		RequestId: command.RequestID,
		Tests:     pillars,
		Preset:    nodeservicesinternal.LocalModelBenchPreset(command.Preset),
		NoHistory: command.NoHistory,
		ExpiresAt: command.ExpiresAt.UTC(),
	}
	response, err := g.localModelsClient.StartLocalComputerModelBenchmarkWithResponse(
		ctx, command.TenantID, command.OwnerActorID, command.ComputerID, command.ModelID, request,
	)
	if err != nil {
		return LocalModelBenchStartResult{}, fmt.Errorf("local-models bench start: %w", err)
	}
	switch code := response.StatusCode(); {
	case code == http.StatusOK && response.JSON200 != nil && response.JSON200.RequestId == command.RequestID:
		ack := response.JSON200
		if ack.Outcome == nodeservicesinternal.LocalModelBenchStartAccepted && ack.RunId != nil && *ack.RunId != "" {
			return LocalModelBenchStartResult{Accepted: true, RunID: *ack.RunId}, nil
		}
		if ack.Outcome == nodeservicesinternal.LocalModelBenchStartRefused && ack.Refusal != nil {
			refusal := &LocalModelBenchRefusal{Code: string(ack.Refusal.Code)}
			if ack.Refusal.Detail != nil {
				refusal.Detail = *ack.Refusal.Detail
			}
			return LocalModelBenchStartResult{Accepted: false, Refusal: refusal}, nil
		}
	case code == http.StatusNotFound:
		return LocalModelBenchStartResult{}, ErrLocalComputerNotFound
	case code == http.StatusConflict:
		return LocalModelBenchStartResult{}, ErrLocalModelBenchUnsupported
	case code == http.StatusBadGateway:
		return LocalModelBenchStartResult{}, ErrLocalModelBenchFailed
	case code == http.StatusServiceUnavailable && response.JSON503 != nil:
		switch response.JSON503.Error.Code {
		case "LOCAL_COMPUTER_OFFLINE":
			return LocalModelBenchStartResult{}, ErrLocalComputerOffline
		case "LOCAL_MODELS_BENCH_TIMEOUT":
			return LocalModelBenchStartResult{}, ErrLocalModelBenchTimeout
		}
	}
	return LocalModelBenchStartResult{}, fmt.Errorf("AgentManagement returned status %d for local-models bench start", response.StatusCode())
}

// CancelLocalModelBenchmark forwards a benchmark cancellation request to Agent Service.
func (g *HTTPGateway) CancelLocalModelBenchmark(ctx context.Context, command LocalModelBenchCancelCommand) (LocalModelBenchCancelResult, error) {
	if !opaqueIDPattern.MatchString(command.TenantID) || !opaqueIDPattern.MatchString(command.OwnerActorID) || !opaqueIDPattern.MatchString(command.ComputerID) || command.ModelID == "" {
		return LocalModelBenchCancelResult{}, ErrLocalComputerNotFound
	}
	request := nodeservicesinternal.LocalModelBenchCancelCommand{
		RequestId: command.RequestID,
		ExpiresAt: command.ExpiresAt.UTC(),
	}
	if command.RunID != "" {
		runID := command.RunID
		request.RunId = &runID
	}
	response, err := g.localModelsClient.CancelLocalComputerModelBenchmarkWithResponse(
		ctx, command.TenantID, command.OwnerActorID, command.ComputerID, command.ModelID, request,
	)
	if err != nil {
		return LocalModelBenchCancelResult{}, fmt.Errorf("local-models bench cancel: %w", err)
	}
	switch code := response.StatusCode(); {
	case code == http.StatusOK && response.JSON200 != nil && response.JSON200.RequestId == command.RequestID:
		res := LocalModelBenchCancelResult{Cancelled: response.JSON200.Cancelled}
		if response.JSON200.RunId != nil {
			res.RunID = *response.JSON200.RunId
		}
		return res, nil
	case code == http.StatusNotFound:
		return LocalModelBenchCancelResult{}, ErrLocalComputerNotFound
	case code == http.StatusConflict:
		return LocalModelBenchCancelResult{}, ErrLocalModelBenchUnsupported
	case code == http.StatusBadGateway:
		return LocalModelBenchCancelResult{}, ErrLocalModelBenchFailed
	case code == http.StatusServiceUnavailable && response.JSON503 != nil:
		switch response.JSON503.Error.Code {
		case "LOCAL_COMPUTER_OFFLINE":
			return LocalModelBenchCancelResult{}, ErrLocalComputerOffline
		case "LOCAL_MODELS_BENCH_TIMEOUT":
			return LocalModelBenchCancelResult{}, ErrLocalModelBenchTimeout
		}
	}
	return LocalModelBenchCancelResult{}, fmt.Errorf("AgentManagement returned status %d for local-models bench cancel", response.StatusCode())
}

// GetLocalModelBenchmarkHistory reads local rolling empirical benchmark history
// from the owner's connected Computer via Agent Service.
func (g *HTTPGateway) GetLocalModelBenchmarkHistory(ctx context.Context, command LocalModelBenchHistoryCommand) (*nodeservicesinternal.LocalModelBenchHistory, error) {
	if !opaqueIDPattern.MatchString(command.TenantID) || !opaqueIDPattern.MatchString(command.OwnerActorID) || !opaqueIDPattern.MatchString(command.ComputerID) || command.ModelID == "" {
		return nil, ErrLocalComputerNotFound
	}
	response, err := g.localModelsClient.GetLocalComputerModelBenchmarkHistoryWithResponse(
		ctx, command.TenantID, command.OwnerActorID, command.ComputerID, command.ModelID,
	)
	if err != nil {
		return nil, fmt.Errorf("local-models bench history: %w", err)
	}
	switch code := response.StatusCode(); {
	case code == http.StatusOK && response.JSON200 != nil:
		return response.JSON200, nil
	case code == http.StatusNotFound:
		return nil, ErrLocalComputerNotFound
	case code == http.StatusConflict:
		return nil, ErrLocalModelBenchUnsupported
	case code == http.StatusBadGateway:
		return nil, ErrLocalModelBenchFailed
	case code == http.StatusServiceUnavailable && response.JSON503 != nil:
		switch response.JSON503.Error.Code {
		case "LOCAL_COMPUTER_OFFLINE":
			return nil, ErrLocalComputerOffline
		case "LOCAL_MODELS_BENCH_TIMEOUT":
			return nil, ErrLocalModelBenchTimeout
		}
	}
	return nil, fmt.Errorf("AgentManagement returned status %d for local-models bench history", response.StatusCode())
}

// OpenLocalModelBenchmarkStream opens the upstream SSE stream from Agent
// Service through the generated internal contract client. Callers own closing
// the returned response body when err == nil.
func (g *HTTPGateway) OpenLocalModelBenchmarkStream(ctx context.Context, req LocalModelBenchStreamRequest) (*http.Response, error) {
	if !opaqueIDPattern.MatchString(req.TenantID) || !opaqueIDPattern.MatchString(req.OwnerActorID) || !opaqueIDPattern.MatchString(req.ComputerID) || req.ModelID == "" {
		return nil, ErrLocalComputerNotFound
	}
	params := &nodeservicesinternal.StreamLocalComputerModelBenchmarkParams{}
	if req.AfterSeq != nil && *req.AfterSeq >= 0 {
		after := *req.AfterSeq
		params.AfterSeq = &after
	}
	if req.LastEventID != "" {
		lastID := req.LastEventID
		params.LastEventID = &lastID
	}
	acceptSSE := func(_ context.Context, httpReq *http.Request) error {
		httpReq.Header.Set("Accept", "text/event-stream")
		return nil
	}
	resp, err := g.benchStreamClient.StreamLocalComputerModelBenchmark(
		ctx, req.TenantID, req.OwnerActorID, req.ComputerID, req.ModelID, params, acceptSSE,
	)
	if err != nil {
		return nil, fmt.Errorf("open local-models bench stream: %w", err)
	}
	if resp.StatusCode == http.StatusOK {
		return resp, nil
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	var parsed struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	_ = json.Unmarshal(body, &parsed)
	switch resp.StatusCode {
	case http.StatusNotFound:
		return nil, ErrLocalComputerNotFound
	case http.StatusConflict:
		return nil, ErrLocalModelBenchUnsupported
	case http.StatusBadGateway:
		return nil, ErrLocalModelBenchFailed
	case http.StatusServiceUnavailable:
		switch parsed.Error.Code {
		case "LOCAL_COMPUTER_OFFLINE":
			return nil, ErrLocalComputerOffline
		case "LOCAL_MODELS_BENCH_TIMEOUT":
			return nil, ErrLocalModelBenchTimeout
		}
	}
	return nil, fmt.Errorf("AgentManagement returned status %d for local-models bench stream", resp.StatusCode)
}
