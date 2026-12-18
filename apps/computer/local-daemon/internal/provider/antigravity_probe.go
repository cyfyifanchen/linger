package provider

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
)

// probeAntigravityAuthentication opens an empty ACP session: Antigravity
// answers session/new with ACP's authentication-required error when neither
// a Google sign-in nor a Gemini API key is available.
func probeAntigravityAuthentication(ctx context.Context, executable string, environment map[string]string, timeout time.Duration, options probeOptions) runtimeProbeOutcome {
	started := time.Now()
	ctx, cancel := context.WithTimeout(ctx, boundedAntigravityAuthTimeout(timeout))
	defer cancel()
	probe, err := native.ProbeAntigravityWithOptions(
		ctx,
		native.NewInvocation(executable, nil).WithEnvironment(environment),
		native.AntigravityProbeOptions{
			TempBase:           options.tempBase,
			SkipModelCatalog:   options.skipModelCatalog,
			SkipContextWindows: options.skipAntigravityContextWindows,
		},
	)
	return antigravityProbeOutcome(ctx, started, probe, err, options.skipModelCatalog)
}

func antigravityProbeOutcome(ctx context.Context, started time.Time, probe native.AntigravityProbe, err error, skipModelCatalog bool) runtimeProbeOutcome {
	logFailure := func(event string) {
		deadline, _ := ctx.Deadline()
		fields := []any{"runtime_type", "antigravity", "stage", probe.Stage,
			"duration_ms", time.Since(started).Milliseconds(), "budget_ms", max(0, deadline.Sub(started).Milliseconds())}
		if err != nil {
			fields = append(fields, "error", redact.Text(err.Error()))
		}
		slog.Warn(event, fields...)
	}
	// A failed process cleanup cannot invalidate an explicit ACP sign-out.
	if probe.AuthenticationRequired {
		if err != nil {
			logFailure("runner.runtime_auth.probe_failed")
		}
		return runtimeProbeOutcome{Status: "authentication_required", Code: "RUNTIME_AUTHENTICATION_REQUIRED", Message: "Open agy and sign in with Google, or set GEMINI_API_KEY, as the Computer user"}
	}
	if err != nil {
		if errors.Is(err, native.ErrAntigravityProbePrepare) {
			logFailure("runner.runtime_auth.prepare_failed")
			return runtimeProbeOutcome{
				Status:  "error",
				Code:    "RUNTIME_DIAGNOSTIC_FAILED",
				Message: "Antigravity diagnostic environment could not be prepared",
			}
		}
		logFailure("runner.runtime_auth.probe_failed")
		message := "Antigravity authentication could not be verified"
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
			message = "Antigravity authentication check timed out"
		}
		return runtimeProbeOutcome{Status: "error", Code: "RUNTIME_DIAGNOSTIC_FAILED", Message: message}
	}
	if skipModelCatalog {
		return runtimeProbeOutcome{Status: "ready"}
	}
	if len(probe.Models.Models) == 0 {
		logFailure("runner.runtime_auth.empty_catalog")
		return runtimeProbeOutcome{
			Status:  "error",
			Code:    "RUNTIME_DIAGNOSTIC_FAILED",
			Message: "Antigravity returned no selectable models",
		}
	}
	return runtimeProbeOutcome{Status: "ready", catalog: &probe.Models}
}

// antigravityLiveReply runs the live-check prompt as one ACP turn in HOME.
func antigravityLiveReply(ctx context.Context, executable string, environment map[string]string, timeout time.Duration) (string, error) {
	backend, err := native.Open("antigravity", native.Profile{Program: executable, Env: environment})
	if err != nil {
		return "", err
	}
	run, err := backend.Start(ctx, liveCheckPrompt, native.RunSpec{Dir: environment["HOME"], Budget: timeout})
	if err != nil {
		return "", err
	}
	for range run.Events {
	}
	outcome, ok := <-run.Outcome
	if !ok {
		return "", errors.New("Antigravity live check ended without a result")
	}
	if outcome.Status != "completed" {
		return "", errors.New(outcome.Error)
	}
	return outcome.Output, nil
}
