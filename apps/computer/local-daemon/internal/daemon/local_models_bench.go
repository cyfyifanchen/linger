package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// serviceFeatureLocalModelsBenchmark in runner.welcome's service_features says
// the Agent Service accepts LocalModelsSnapshot.benchmark_supported and
// runner.local_models_bench.event frames. Older services enforce
// additionalProperties: false and close the connection on unknown fields/types.
const serviceFeatureLocalModelsBenchmark = "local_models_benchmark"

// LocalModelBenchmarkLibrary is an optional capability implemented by
// localmodels.Library for post-deploy local model benchmarking.
type LocalModelBenchmarkLibrary interface {
	SupportsBenchmark() bool
	StartBenchmark(ctx context.Context, req localmodels.BenchStartRequest) localmodels.BenchStartResult
	CancelBenchmark(modelID, runID string) localmodels.BenchCancelResult
	CancelAllBenchmarks()
	BenchmarkStatus(modelID string, afterSeq uint64) (wire.LocalModelBenchStatus, error)
	BenchmarkHistory(modelID string) (wire.LocalModelBenchHistory, error)
}

// setLocalModelsBenchStream atomically updates the live stream and epoch pair
// used to publish runner.local_models_bench.event frames and authorize
// execute:local_models_bench commands on the welcomed connection.
func (d *Daemon) setLocalModelsBenchStream(stream transport.Stream, epoch uint64, enabled bool) {
	d.connectionMu.Lock()
	d.localModelsBenchmark.Store(enabled)
	if enabled && stream != nil && epoch != 0 {
		d.localModelsBenchStream = stream
		d.localModelsBenchEpoch = epoch
	} else {
		d.localModelsBenchStream = nil
		d.localModelsBenchEpoch = 0
	}
	d.connectionMu.Unlock()
}

func (d *Daemon) localModelsBenchEnabledForStream(stream transport.Stream) bool {
	d.connectionMu.Lock()
	defer d.connectionMu.Unlock()
	return d.localModelsBenchStream != nil && d.localModelsBenchStream == stream
}

// PublishLocalModelsBenchEvent sends one sequenced runner.local_models_bench.event
// frame on the active Runner Gateway connection when the Agent Service declared
// local_models_benchmark in runner.welcome.
func (d *Daemon) PublishLocalModelsBenchEvent(record wire.LocalModelBenchEventRecord) {
	d.connectionMu.Lock()
	stream := d.localModelsBenchStream
	epoch := d.localModelsBenchEpoch
	d.connectionMu.Unlock()
	if stream == nil || epoch == 0 {
		return
	}
	sentAt := time.Now().UTC()
	frame := wire.RunnerLocalModelsBenchEvent{
		Type:            wire.TypeRunnerLocalModelsBenchEvent,
		ProtocolVersion: d.protocolVersion,
		RunnerID:        d.computerID,
		ConnectionEpoch: epoch,
		SentAt:          sentAt.Format(time.RFC3339Nano),
		ModelID:         record.ModelID,
		RunID:           record.RunID,
		Seq:             record.Seq,
		EventType:       record.EventType,
		Event:           record.Event,
	}
	payload, err := json.Marshal(frame)
	if err != nil {
		slog.Warn("local_models.bench_event_marshal_failed", "model", record.ModelID, "seq", record.Seq, "error", err)
		return
	}
	if err := stream.Send(context.Background(), protocol.Event{
		Type:            protocol.EventLocalModelsBenchEvent,
		ProtocolVersion: d.protocolVersion,
		RunnerID:        d.computerID,
		ConnectionEpoch: epoch,
		Sequence:        record.Seq,
		SentAt:          sentAt,
		Payload:         payload,
	}); err != nil {
		slog.Warn("local_models.bench_event_not_sent", "model", record.ModelID, "seq", record.Seq, "error", err)
	}
}

func (d *Daemon) handleLocalModelsBenchCommand(ctx context.Context, stream transport.Stream, command protocol.Command) error {
	var request wire.CapabilityLocalModelsBenchExecute
	if err := json.Unmarshal(command.Payload, &request); err != nil {
		return errors.New("invalid local models bench command")
	}
	expiresAt, err := time.Parse(time.RFC3339Nano, request.ExpiresAt)
	if err != nil {
		return errors.New("invalid local models bench command expiry")
	}
	if !expiresAt.After(time.Now()) {
		slog.Info("local_models.bench_command_expired", "action", request.Action, "model", request.ModelID)
		return nil
	}

	reply := wire.CapabilityLocalModelsBenchExecuted{
		ProtocolVersion: d.protocolVersion,
		CommandID:       request.CommandID,
		RunnerID:        d.computerID,
		TenantID:        request.TenantID,
		OwnerActorID:    request.OwnerActorID,
		ConnectionEpoch: request.ConnectionEpoch,
		ExpiresAt:       request.ExpiresAt,
		Type:            wire.TypeExecuted,
		Kind:            wire.KindLocalModelsBench,
		Action:          request.Action,
		ModelID:         request.ModelID,
	}

	if request.RunnerID != d.computerID || !d.ownedBy(request.TenantID, request.OwnerActorID) {
		slog.Warn("local_models.bench_command_rejected", "reason", "owner", "action", request.Action)
		reply.Outcome = "refused"
		reply.Refusal = &wire.LocalModelBenchRefusal{
			Code:   "INVALID_ARGUMENT",
			Detail: "the command does not name this Computer's owner",
		}
		return d.sendLocalModelsBenchReply(ctx, stream, request, reply)
	}
	if !d.localModelsBenchEnabledForStream(stream) {
		slog.Warn("local_models.bench_command_rejected", "reason", "service_features", "action", request.Action)
		reply.Outcome = "refused"
		reply.Refusal = &wire.LocalModelBenchRefusal{
			Code:   localmodels.CodeBenchUnsupported,
			Detail: "the Agent Service did not announce local models benchmark on this connection",
		}
		return d.sendLocalModelsBenchReply(ctx, stream, request, reply)
	}

	benchLib, ok := d.localModels.(LocalModelBenchmarkLibrary)
	if !ok || benchLib == nil {
		reply.Outcome = "refused"
		reply.Refusal = &wire.LocalModelBenchRefusal{
			Code:   localmodels.CodeToolNotInstalled,
			Detail: "localmodels benchmark runner is unavailable",
		}
		return d.sendLocalModelsBenchReply(ctx, stream, request, reply)
	}

	cmdCtx, cancel := context.WithDeadline(ctx, expiresAt)
	defer cancel()

	switch request.Action {
	case "start":
		result := benchLib.StartBenchmark(cmdCtx, localmodels.BenchStartRequest{
			ModelID:   request.ModelID,
			Tests:     request.Tests,
			Preset:    request.Preset,
			NoHistory: request.NoHistory != nil && *request.NoHistory,
		})
		if result.Refusal != nil {
			reply.Outcome = "refused"
			reply.Refusal = result.Refusal
		} else {
			reply.Outcome = "accepted"
			reply.RunID = result.RunID
		}
	case "cancel":
		res := benchLib.CancelBenchmark(request.ModelID, request.RunID)
		cancelled := res.Cancelled
		reply.Outcome = "succeeded"
		reply.Cancelled = &cancelled
		reply.RunID = res.RunID
	case "status":
		var afterSeq uint64
		if request.AfterSeq != nil {
			afterSeq = *request.AfterSeq
		}
		status, statusErr := benchLib.BenchmarkStatus(request.ModelID, afterSeq)
		if statusErr != nil {
			reply.Outcome = "failed"
			reply.Refusal = &wire.LocalModelBenchRefusal{
				Code:   "INVALID_ARGUMENT",
				Detail: statusErr.Error(),
			}
		} else {
			reply.Outcome = "succeeded"
			reply.Status = &status
		}
	case "history":
		history, historyErr := benchLib.BenchmarkHistory(request.ModelID)
		if historyErr != nil {
			reply.Outcome = "failed"
			reply.Refusal = &wire.LocalModelBenchRefusal{
				Code:   localmodels.CodeBenchFailed,
				Detail: "could not read local benchmark history",
			}
		} else {
			reply.Outcome = "succeeded"
			reply.History = &history
		}
	default:
		reply.Outcome = "refused"
		reply.Refusal = &wire.LocalModelBenchRefusal{
			Code:   "INVALID_ARGUMENT",
			Detail: "unknown benchmark action",
		}
	}

	if !expiresAt.After(time.Now()) {
		slog.Info("local_models.bench_reply_expired", "action", request.Action, "model", request.ModelID)
		return nil
	}
	return d.sendLocalModelsBenchReply(ctx, stream, request, reply)
}

func (d *Daemon) sendLocalModelsBenchReply(
	ctx context.Context,
	stream transport.Stream,
	request wire.CapabilityLocalModelsBenchExecute,
	reply wire.CapabilityLocalModelsBenchExecuted,
) error {
	payload, err := json.Marshal(reply)
	if err != nil {
		return err
	}
	return stream.Send(ctx, protocol.Event{
		Type:            protocol.EventCapabilityLocalModelsBenchExecuted,
		ProtocolVersion: d.protocolVersion,
		CommandID:       request.CommandID,
		RunnerID:        d.computerID,
		TenantID:        request.TenantID,
		OwnerActorID:    request.OwnerActorID,
		ConnectionEpoch: request.ConnectionEpoch,
		SentAt:          time.Now().UTC(),
		Payload:         payload,
	})
}
