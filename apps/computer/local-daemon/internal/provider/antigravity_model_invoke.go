package provider

import (
	"bytes"
	"cmp"
	"context"
	"errors"
	"path/filepath"
	"slices"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

const antigravityDefaultModelID = "antigravity-default"

var antigravityPrintAllowedEfforts = []string{"low", "medium", "high", "xhigh", "max"}

func antigravityRequestedModel(model string) string {
	trimmed := strings.TrimSpace(model)
	if trimmed == "" || trimmed == antigravityDefaultModelID {
		return ""
	}
	return trimmed
}

// antigravityModelInvokeEffort clamps requested against the catalog model's
// advertised efforts and the levels accepted by `agy --effort`.
func antigravityModelInvokeEffort(models []RuntimeModel, modelID, requested string) string {
	requested = strings.TrimSpace(requested)
	if requested == "" {
		return ""
	}
	if len(models) > 0 {
		if selected, ok := catalogModelForEffort(models, strings.TrimSpace(modelID)); ok {
			if len(selected.AllowedReasoningEffort) == 0 {
				return ""
			}
			requested = clampModelInvokeEffort("antigravity", models, modelID, requested)
		}
	}
	lower := strings.ToLower(strings.TrimSpace(requested))
	if lower == "none" || lower == "minimal" {
		if len(models) > 0 {
			if selected, ok := catalogModelForEffort(models, strings.TrimSpace(modelID)); ok {
				for _, level := range antigravityPrintAllowedEfforts {
					if slices.Contains(selected.AllowedReasoningEffort, level) {
						return level
					}
				}
			}
		}
		return "low"
	}
	if slices.Contains(antigravityPrintAllowedEfforts, lower) {
		return lower
	}
	return ""
}

const antigravityNoToolsNotice = "All external, CLI, IDE, and file tools are disabled for this call. Do not invoke any native tools; reply directly in a single message with only the required JSON object."

// antigravityModelInstructions prepares instructions for Antigravity
// model_invoke calls. Structured calls embed the JSON schema and no-tools
// directive in prompt-guided instructions instead of passing `agy
// --json-schema`, avoiding internal finish-tool round trips and PreToolUse
// hook subprocesses while preserving request.Instructions at byte 0 for prefix
// caching.
func antigravityModelInstructions(request ModelInvokeRequest) string {
	if request.Mode != ModelInvokeStructured || len(bytes.TrimSpace(request.OutputSchema)) == 0 {
		return request.Instructions
	}
	return structuredModelInvokeInstructions(request.Instructions, request.OutputSchema) + "\n\n" + antigravityNoToolsNotice
}

func invokeAntigravityModel(
	ctx context.Context,
	request ModelInvokeRequest,
	installed ModelInvokeRuntime,
	work, scratch string,
	retainTemp func() (func() error, error),
) ModelInvokeResult {
	if request.Mode == ModelInvokeWorkspace {
		return ModelInvokeResult{
			Outcome: ModelInvokeUnsupported,
			Reason:  "Antigravity background calls do not run file tools",
		}
	}
	environment := modelInvokeEnvironment(installed.Environment, scratch)
	requestedModel := antigravityRequestedModel(request.Model)
	effectiveModel := cmp.Or(requestedModel, installed.DefaultModel)
	effort := antigravityModelInvokeEffort(installed.Models, effectiveModel, request.ReasoningEffort)
	instructions := antigravityModelInstructions(request)
	invokeCtx, cancel := context.WithTimeout(ctx, modelInvokeTimeout(request.Timeout))
	defer cancel()
	answer, model, err := native.InvokeAntigravityModel(
		invokeCtx,
		native.Profile{Program: installed.ExecutablePath, Env: environment, RetainProcessTemp: retainTemp},
		native.AntigravityModelInvokeOptions{
			WorkDir:        work,
			ScratchDir:     scratch,
			Instructions:   instructions,
			Input:          request.Input,
			Model:          requestedModel,
			Effort:         effort,
			MaxOutputChars: request.MaxOutputChars,
			OnDelta:        request.OnDelta,
		},
	)
	reportedModel := cmp.Or(model, requestedModel, installed.DefaultModel)
	var result ModelInvokeResult
	switch {
	case invokeCtx.Err() != nil:
		result = classifyModelInvokeFailure(ctx, invokeCtx, err, "", "")
		if result.Outcome == ModelInvokeTimedOut || result.Outcome == ModelInvokeCanceled {
			result.Text = answer.Output
		}
	case err == nil && answer.FailureCode == "output_limited":
		result = ModelInvokeResult{
			Outcome: ModelInvokeOutputLimited,
			Reason:  "Antigravity background reply exceeds output limit",
			Text:    answer.Output,
		}
	case err != nil || answer.Status != "completed" || !answer.ExitConfirmed:
		result = classifyAntigravityModelInvokeFailure(err, answer)
	case len(answer.Output) > ModelInvokeMaxTextBytes:
		result = ModelInvokeResult{Outcome: ModelInvokeOutputLimited, Reason: "Antigravity background reply exceeds 1 MiB"}
	case strings.TrimSpace(answer.Output) == "":
		result = ModelInvokeResult{Outcome: ModelInvokeFailed, Reason: "Runtime exited without a reply"}
	default:
		result = ModelInvokeResult{Outcome: ModelInvokeCompleted, Text: answer.Output}
	}
	return attachNativeModelInvokeOutcome(result, reportedModel, answer.Usage)
}

func (m ModelInvoker) antigravitySessionInvoke(
	ctx context.Context,
	request ModelInvokeRequest,
	installed ModelInvokeRuntime,
) (ModelInvokeResult, bool) {
	sessions := m.AntigravitySessions
	if sessions == nil || sessions.Root == "" || request.SessionKey == "" || !wantsPersistentNodeSession(request) ||
		request.RuntimeType != "antigravity" ||
		(request.Mode != ModelInvokeStructured && request.Mode != ModelInvokeText) || request.Instructions == "" {
		return ModelInvokeResult{}, false
	}
	scratch := filepath.Join(sessions.Root, "tmp")
	for _, directory := range []string{sessions.Root, scratch} {
		if err := privatefs.EnsureDir(directory); err != nil {
			return ModelInvokeResult{Outcome: ModelInvokeFailed, Reason: "Prepare model session directory: " + err.Error()}, true
		}
	}
	work, err := m.prepareSharedWorkDir(filepath.Join(sessions.Root, "work"))
	if err != nil {
		return ModelInvokeResult{Outcome: ModelInvokeFailed, Reason: "Prepare model session directory: " + err.Error()}, true
	}
	environment := modelInvokeEnvironment(installed.Environment, scratch)
	requestedModel := antigravityRequestedModel(request.Model)
	effectiveModel := cmp.Or(requestedModel, installed.DefaultModel)
	effort := antigravityModelInvokeEffort(installed.Models, effectiveModel, request.ReasoningEffort)
	instructions := antigravityModelInstructions(request)
	invokeCtx, cancel := context.WithTimeout(ctx, modelInvokeTimeout(request.Timeout))
	defer cancel()
	answer, err := sessions.Run(invokeCtx, native.AntigravityModelRuntime{
		Executable:      installed.ExecutablePath,
		Version:         installed.Version,
		Model:           requestedModel,
		Environment:     environment,
		Dir:             work,
		Root:            sessions.Root,
		AuthFingerprint: localworkspace.AntigravityAuthFingerprint(environment),
	}, native.AntigravityModelCall{
		Session:                   request.SessionKey,
		ExpectedSessionInstanceID: request.ExpectedSessionInstanceID,
		Instructions:              instructions,
		Input:                     request.Input,
		Effort:                    effort,
		MaxOutputChars:            request.MaxOutputChars,
		OnDelta:                   request.OnDelta,
	})
	model := cmp.Or(answer.Model, requestedModel, installed.DefaultModel)
	answerOut := max(answer.Output, 0)
	answerUsage := &ModelInvokeUsage{
		InputTokens:           max(answer.Input, 0),
		CachedInputTokens:     max(answer.CachedInput, 0),
		CacheWriteInputTokens: max(answer.CacheWrite, 0),
		OutputTokens:          answerOut,
		ReasoningTokens:       min(max(answer.Reasoning, 0), answerOut),
	}
	switch {
	case errors.Is(err, native.ErrModelSessionMismatch):
		return ModelInvokeResult{
			Outcome:         ModelInvokeFailed,
			Reason:          "Resident model session is no longer active",
			SessionMismatch: true,
		}, true
	case errors.Is(err, native.ErrAntigravityModelSessionBusy):
		return ModelInvokeResult{}, false
	case errors.Is(err, native.ErrAntigravityModelOutputLimit):
		return ModelInvokeResult{
			Outcome: ModelInvokeOutputLimited,
			Reason:  "Model reply exceeded its output limit",
			Text:    answer.Text,
			Model:   model,
			Usage:   nonZeroModelInvokeUsage(answerUsage),
		}, true
	case err != nil:
		result := classifyAntigravityModelSessionFailure(ctx, invokeCtx, err)
		if result.Outcome == ModelInvokeTimedOut || result.Outcome == ModelInvokeCanceled {
			result.Text = answer.Text
		}
		result.Model = model
		result.Usage = nonZeroModelInvokeUsage(answerUsage)
		return result, true
	case len(answer.Text) > ModelInvokeMaxTextBytes:
		return ModelInvokeResult{
			Outcome: ModelInvokeOutputLimited,
			Reason:  "Antigravity background reply exceeds 1 MiB",
			Model:   model,
			Usage:   nonZeroModelInvokeUsage(answerUsage),
		}, true
	case strings.TrimSpace(answer.Text) == "":
		return ModelInvokeResult{
			Outcome: ModelInvokeFailed,
			Reason:  "Runtime exited without a reply",
			Model:   model,
			Usage:   nonZeroModelInvokeUsage(answerUsage),
		}, true
	}
	return ModelInvokeResult{
		Outcome:           ModelInvokeCompleted,
		Text:              answer.Text,
		Model:             model,
		Usage:             nonZeroModelInvokeUsage(answerUsage),
		StatefulSession:   answer.SessionRetained,
		SessionInstanceID: answer.SessionInstanceID,
	}, true
}

func classifyAntigravityModelSessionFailure(ctx, invokeCtx context.Context, err error) ModelInvokeResult {
	if ctx.Err() != nil {
		return ModelInvokeResult{Outcome: ModelInvokeCanceled, Reason: "Model invocation was canceled"}
	}
	if errors.Is(invokeCtx.Err(), context.DeadlineExceeded) {
		return ModelInvokeResult{Outcome: ModelInvokeTimedOut, Reason: "Model invocation timed out"}
	}
	var sessionErr *native.AntigravityModelFailureError
	if errors.As(err, &sessionErr) {
		return classifyAntigravityModelInvokeFailure(nil, native.Outcome{
			Status:        "failed",
			FailureCode:   sessionErr.FailureCode,
			Error:         sessionErr.Message,
			Diagnostics:   sessionErr.Diagnostics,
			ExitConfirmed: true,
		})
	}
	return classifyAntigravityModelInvokeFailure(err, native.Outcome{})
}

func classifyAntigravityModelInvokeFailure(err error, answer native.Outcome) ModelInvokeResult {
	if err == nil {
		switch answer.FailureCode {
		case "authentication_required":
			return ModelInvokeResult{Outcome: ModelInvokeAuthRequired, Reason: "Antigravity sign-in is required"}
		case "model_not_offered", "protocol_incompatible":
			reason := truncateRunes(redact.Text(strings.TrimSpace(answer.Error)), 300)
			if reason == "" {
				reason = "Antigravity background model is not available"
			}
			return ModelInvokeResult{Outcome: ModelInvokeRuntimeIncompatible, Reason: reason}
		case "context_too_long":
			return ModelInvokeResult{Outcome: ModelInvokeContextTooLong, Reason: "Model invocation prompt exceeds the model context window"}
		case "output_limited":
			return ModelInvokeResult{Outcome: ModelInvokeOutputLimited, Reason: "Antigravity background reply exceeds output limit", Text: answer.Output}
		case "tool_loop":
			return ModelInvokeResult{
				Outcome: ModelInvokeFailed,
				Reason:  cmp.Or(truncateRunes(redact.Text(strings.TrimSpace(answer.Error)), 300), "Antigravity background call exceeded internal step limit"),
			}
		}
	}
	return classifyNativeModelInvokeFailure("Antigravity", err, answer, true)
}
