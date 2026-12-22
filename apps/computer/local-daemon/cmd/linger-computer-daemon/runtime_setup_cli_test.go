package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/runtimesetup"
)

func parseJSONLEvents(t *testing.T, raw string) []runtimeSetupCLIEvent {
	t.Helper()
	var events []runtimeSetupCLIEvent
	for _, line := range strings.Split(strings.TrimSpace(raw), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		var ev runtimeSetupCLIEvent
		if err := json.Unmarshal([]byte(line), &ev); err != nil {
			t.Fatalf("unmarshal event %q: %v", line, err)
		}
		if ev.Schema != runtimeSetupCLISchema {
			t.Fatalf("event schema = %q, want %q", ev.Schema, runtimeSetupCLISchema)
		}
		events = append(events, ev)
	}
	return events
}

func TestRuntimeSetupCLIInstallStreamsProgressAndResult(t *testing.T) {
	dir := t.TempDir()
	exePath := filepath.Join(dir, "agy")
	var installed atomic.Bool

	var out bytes.Buffer
	code := runRuntimeSetupCLIWithDeps(
		context.Background(),
		[]string{"install", "--runtime", "antigravity", "--harness-root", filepath.Join(dir, "harness"), "--python", filepath.Join(dir, "missing-python"), "--module-dir", dir, "--jsonl"},
		map[string]string{"HOME": dir},
		nil,
		&out,
		runtimeSetupCLIDeps{
			discover: func(_ context.Context, _ provider.DiscoveryOptions) (provider.DiscoveryResult, error) {
				if installed.Load() {
					return provider.DiscoveryResult{
						Diagnostics: []provider.RuntimeDiagnostic{{
							Type:           "antigravity",
							Status:         "authentication_required",
							Version:        "1.5.20",
							EntryPath:      exePath,
							ExecutablePath: exePath,
						}},
					}, nil
				}
				return provider.DiscoveryResult{
					Diagnostics: []provider.RuntimeDiagnostic{{
						Type:   "antigravity",
						Status: "not_installed",
					}},
				}, nil
			},
			installRunner: func(_ context.Context, runtimeKind string, _ map[string]string, onProgress func(completed, total int64)) error {
				if runtimeKind != "antigravity" {
					t.Fatalf("runtimeKind = %q, want antigravity", runtimeKind)
				}
				onProgress(1024, 4096)
				onProgress(4096, 4096)
				installed.Store(true)
				return nil
			},
		},
	)
	if code != 0 {
		t.Fatalf("exit code = %d, output:\n%s", code, out.String())
	}
	events := parseJSONLEvents(t, out.String())
	sawProgress := false
	sawResult := false
	for _, ev := range events {
		if ev.Event == "status" && ev.Status != nil && ev.Status.Progress != nil && ev.Status.Progress.Completed == 1024 {
			sawProgress = true
		}
		if ev.Event == "result" {
			sawResult = true
			if ev.Executable != exePath || ev.Version != "1.5.20" || ev.Installed == nil || !*ev.Installed || ev.Authenticated == nil || *ev.Authenticated {
				t.Fatalf("unexpected result event: %+v", ev)
			}
		}
	}
	if !sawProgress || !sawResult {
		t.Fatalf("sawProgress=%v sawResult=%v events=%+v", sawProgress, sawResult, events)
	}
}

func TestRuntimeSetupCLILoginForwardsSubmittedCodeFromStdin(t *testing.T) {
	dir := t.TempDir()
	claudeBin := filepath.Join(dir, "claude")
	if err := os.WriteFile(claudeBin, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	var ready atomic.Bool
	codeCh := make(chan string, 1)
	stdinReader, stdinWriter := io.Pipe()
	go func() {
		_, _ = io.WriteString(stdinWriter, `{"action":"submit_code","code":"auth_code_42"}`+"\n")
		_ = stdinWriter.Close()
	}()

	var out bytes.Buffer
	exitCode := runRuntimeSetupCLIWithDeps(
		context.Background(),
		[]string{"login", "--runtime", "claude", "--executable", claudeBin, "--jsonl"},
		map[string]string{"HOME": dir},
		stdinReader,
		&out,
		runtimeSetupCLIDeps{
			discover: func(_ context.Context, _ provider.DiscoveryOptions) (provider.DiscoveryResult, error) {
				status := "authentication_required"
				if ready.Load() {
					status = "ready"
				}
				return provider.DiscoveryResult{
					Diagnostics: []provider.RuntimeDiagnostic{{
						Type:           "claude",
						Status:         status,
						Version:        "2.1.100",
						EntryPath:      claudeBin,
						ExecutablePath: claudeBin,
					}},
				}, nil
			},
			loginStarter: func(_ context.Context, runtimeKind, _, _ string, _ map[string]string) (*runtimesetup.OAuthSession, error) {
				if runtimeKind != "claude" {
					t.Fatalf("runtimeKind = %q, want claude", runtimeKind)
				}
				return &runtimesetup.OAuthSession{
					AuthURL:     "https://claude.com/cai/oauth/authorize?client_id=test",
					AcceptsCode: true,
					Method:      "browser",
					SubmitCode: func(code string) error {
						codeCh <- code
						return nil
					},
					Wait: func() error {
						got := <-codeCh
						if got != "auth_code_42" {
							t.Errorf("submitted code = %q, want auth_code_42", got)
						}
						ready.Store(true)
						return nil
					},
					Stop: func() {},
				}, nil
			},
		},
	)
	if exitCode != 0 {
		t.Fatalf("exitCode = %d, output:\n%s", exitCode, out.String())
	}
	events := parseJSONLEvents(t, out.String())
	sawAwaiting := false
	sawResult := false
	for _, ev := range events {
		if ev.Event == "status" && ev.Status != nil && ev.Status.Phase == "awaiting_oauth" {
			sawAwaiting = true
			if ev.Status.AcceptsCode == nil || !*ev.Status.AcceptsCode {
				t.Fatalf("expected accepts_code=true, got %+v", ev.Status)
			}
		}
		if ev.Event == "result" && ev.Authenticated != nil && *ev.Authenticated {
			sawResult = true
		}
	}
	if !sawAwaiting || !sawResult {
		t.Fatalf("sawAwaiting=%v sawResult=%v events=%+v", sawAwaiting, sawResult, events)
	}
}

func TestRuntimeSetupCLIValidatesFlags(t *testing.T) {
	var out bytes.Buffer
	if code := runRuntimeSetupCLIWithDeps(context.Background(), []string{"install", "--harness-root", "relative/path"}, nil, nil, &out, runtimeSetupCLIDeps{}); code != 2 {
		t.Fatalf("exit code = %d, want 2", code)
	}
	events := parseJSONLEvents(t, out.String())
	if len(events) != 1 || events[0].Event != "error" || events[0].Code != "RUNTIME_SETUP_INVALID" {
		t.Fatalf("unexpected error events: %+v", events)
	}
}

func TestRuntimeSetupCLILoginExitsCleanlyOnStdinCancel(t *testing.T) {
	dir := t.TempDir()
	claudeBin := filepath.Join(dir, "claude")
	if err := os.WriteFile(claudeBin, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	stopped := make(chan struct{})
	stdinReader, stdinWriter := io.Pipe()
	go func() {
		_, _ = io.WriteString(stdinWriter, `{"action":"cancel"}`+"\n")
		_ = stdinWriter.Close()
	}()

	var out bytes.Buffer
	done := make(chan int, 1)
	go func() {
		done <- runRuntimeSetupCLIWithDeps(
			context.Background(),
			[]string{"login", "--runtime", "claude", "--executable", claudeBin, "--jsonl"},
			map[string]string{"HOME": dir},
			stdinReader,
			&out,
			runtimeSetupCLIDeps{
				discover: func(_ context.Context, _ provider.DiscoveryOptions) (provider.DiscoveryResult, error) {
					return provider.DiscoveryResult{
						Diagnostics: []provider.RuntimeDiagnostic{{
							Type:           "claude",
							Status:         "authentication_required",
							Version:        "2.1.100",
							EntryPath:      claudeBin,
							ExecutablePath: claudeBin,
						}},
					}, nil
				},
				loginStarter: func(_ context.Context, _, _, _ string, _ map[string]string) (*runtimesetup.OAuthSession, error) {
					return &runtimesetup.OAuthSession{
						AuthURL:     "https://claude.com/cai/oauth/authorize?client_id=test",
						AcceptsCode: true,
						Method:      "browser",
						Wait: func() error {
							<-stopped
							return context.Canceled
						},
						Stop: func() {
							select {
							case <-stopped:
							default:
								close(stopped)
							}
						},
					}, nil
				},
			},
		)
	}()

	select {
	case exitCode := <-done:
		if exitCode != 130 {
			t.Fatalf("exitCode = %d, want 130; output:\n%s", exitCode, out.String())
		}
		events := parseJSONLEvents(t, out.String())
		sawCanceled := false
		for _, ev := range events {
			if ev.Event == "error" && ev.Code == "RUNTIME_SETUP_CANCELED" {
				sawCanceled = true
			}
		}
		if !sawCanceled {
			t.Fatalf("expected RUNTIME_SETUP_CANCELED error event, got %+v", events)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for runtime-setup login CLI to exit on stdin cancel")
	}
}

func TestRuntimeSetupCLILoginCancelsDuringInitialProbe(t *testing.T) {
	dir := t.TempDir()
	claudeBin := filepath.Join(dir, "claude")
	if err := os.WriteFile(claudeBin, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	probeEntered := make(chan struct{})
	stdinReader, stdinWriter := io.Pipe()

	var out bytes.Buffer
	done := make(chan int, 1)
	go func() {
		done <- runRuntimeSetupCLIWithDeps(
			context.Background(),
			[]string{"login", "--runtime", "claude", "--executable", claudeBin, "--jsonl"},
			map[string]string{"HOME": dir},
			stdinReader,
			&out,
			runtimeSetupCLIDeps{
				discover: func(probeCtx context.Context, _ provider.DiscoveryOptions) (provider.DiscoveryResult, error) {
					close(probeEntered)
					<-probeCtx.Done()
					return provider.DiscoveryResult{}, probeCtx.Err()
				},
			},
		)
	}()

	select {
	case <-probeEntered:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for initial probe to start")
	}
	_, _ = io.WriteString(stdinWriter, `{"action":"cancel"}`+"\n")
	_ = stdinWriter.Close()

	select {
	case exitCode := <-done:
		if exitCode != 130 {
			t.Fatalf("exitCode = %d, want 130; output:\n%s", exitCode, out.String())
		}
		events := parseJSONLEvents(t, out.String())
		if len(events) != 1 || events[0].Event != "error" || events[0].Code != "RUNTIME_SETUP_CANCELED" {
			t.Fatalf("expected RUNTIME_SETUP_CANCELED error event, got %+v", events)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for CLI login to cancel during initial probe")
	}
}
