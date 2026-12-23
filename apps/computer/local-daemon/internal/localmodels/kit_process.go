package localmodels

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/kitpolicy"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func (t *Tool) hasModule(name string) bool {
	if t == nil || t.ModuleDirectory == "" {
		return false
	}
	info, err := os.Lstat(filepath.Join(t.ModuleDirectory, "localmodels", name))
	return err == nil && info.Mode().IsRegular()
}

// Select the transport from the installed Kit, never from a failed request.
func (t *Tool) hasModelServer() bool { return t.hasModule("model_server.py") }

// Only a pre-HTTP installation returns (nil, nil). A failed handshake or
// request must never reroute a capability check through a different Kit.
func (l *Library) modelClient(ctx context.Context, tool *Tool, gen uint64) (*KitClient, error) {
	if !tool.hasModelServer() {
		return nil, nil
	}
	select {
	case l.kitGate <- struct{}{}:
		defer func() { <-l.kitGate }()
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	child := l.prepareKitProcess(ctx, tool, gen, true)
	if child == nil {
		return nil, errors.New("Kit model server unavailable")
	}
	return child.client, nil
}

// Coalesce changes while a child starts. Read the latest load
// state after acquiring the gate so a stop or swap cannot be dropped.
func (l *Library) syncKitProcessLocked() {
	if l.closed || l.kitSyncPending || l.kitGate == nil {
		return
	}
	l.kitSyncPending = true
	l.wg.Go(func() {
		// Never close a just-started server in the middle of a status read.
		l.refreshMu.Lock()
		defer l.refreshMu.Unlock()
		l.kitGate <- struct{}{}
		defer func() { <-l.kitGate }()
		l.mu.Lock()
		l.kitSyncPending = false
		loaded := !l.closed && len(l.piInstances) > 0
		l.mu.Unlock()
		if loaded {
			tool, gen := l.toolHandle.Snapshot()
			l.prepareKitProcess(l.ctx, tool, gen, tool.hasModelServer())
		} else {
			l.stopKitProcess()
		}
	})
}

// One supervised process serves the Library. Only older Kits use the pipe for queries.
type kitProcess struct {
	client     *KitClient
	generation uint64
	cmd        *exec.Cmd
	input      io.WriteCloser
	output     *bufio.Reader
	pipe       *os.File
	done       chan struct{}
}

func (r *kitProcess) kill() { _ = r.cmd.Process.Kill() }

func (l *Library) stopKitProcess() {
	if r := l.kitProcess; r != nil {
		l.kitProcess = nil
		if r.client != nil {
			r.client.Close()
		}
		r.kill()
		_ = r.pipe.Close()
		<-r.done
	}
}

// Called with kitGate held. A Kit swap invalidates even a reader whose
// interpreter and module paths are unchanged.
func (l *Library) prepareKitProcess(ctx context.Context, tool *Tool, gen uint64, server bool) *kitProcess {
	if ctx.Err() != nil || l.ctx.Err() != nil || gen != l.toolHandle.Generation() {
		return nil
	}
	if r := l.kitProcess; r != nil {
		select {
		case <-r.done:
		default:
			if gen == r.generation && (r.client != nil) == server {
				return r
			}
		}
		l.stopKitProcess()
	}
	if tool == nil || tool.Python == "" || tool.StateDirectory == "" || tool.ModuleDirectory == "" {
		return nil
	}
	args := []string{"-P", "-s", "-S", "-m"}
	if server {
		args = append(args, "localmodels.model_server", "--parent", "--base-dir", tool.BaseDirectory)
	} else {
		if !tool.hasModule("library_cache_reader.py") {
			return nil
		}
		args = append(args, "localmodels.library_cache_reader", tool.BaseDirectory)
	}
	cmd := tool.commandArgs(l.environment, args)
	input, err := cmd.StdinPipe()
	if err != nil {
		return nil
	}
	// Own the read end so Wait can reap a failed reader even while idle.
	pipe, out, err := os.Pipe()
	if err != nil {
		_ = input.Close()
		return nil
	}
	cmd.Stdout = out
	err = cmd.Start()
	_ = out.Close()
	if err != nil {
		_ = pipe.Close()
		return nil
	}
	r := &kitProcess{
		generation: gen, cmd: cmd, input: input, pipe: pipe,
		output: bufio.NewReaderSize(pipe, cacheReplyLimit), done: make(chan struct{}),
	}
	l.kitProcess = r
	go func() {
		_ = cmd.Wait()
		close(r.done)
	}()
	if server {
		ready, cancel := context.WithTimeout(ctx, 10*time.Second)
		defer cancel()
		stop := context.AfterFunc(ready, r.kill)
		line, err := r.output.ReadSlice('\n')
		var info struct {
			Schema, Token string
			Chat          bool
			Port          int
		}
		if !stop() || ready.Err() != nil || err != nil || json.Unmarshal(line, &info) != nil || info.Schema != "localmodels.model-server/v1" || info.Port < 1 || info.Port > 65535 {
			l.stopKitProcess()
			return nil
		}
		r.client, err = NewKitClient(fmt.Sprintf("http://127.0.0.1:%d", info.Port), info.Token)
		if err != nil {
			l.stopKitProcess()
			return nil
		}
		r.client.chat, r.client.done = info.Chat, r.done
	}
	return r
}

// verifyKitCandidate runs the installed transport in isolation. It cannot
// retire the working child or publish transient credentials into Pi.
func verifyKitCandidate(ctx context.Context, tool *Tool, env map[string]string, policy *kitpolicy.Policy, now time.Time) (wire.LocalModelsSnapshot, []DirectPiModelSpec, error) {
	candidate := New(Options{Tool: tool, Environment: env, IdleUnloadTTL: -1})
	defer candidate.Close()
	raw, code, err := candidate.libraryStatus(ctx, tool, candidate.toolHandle.Generation())
	if err != nil {
		return wire.LocalModelsSnapshot{}, nil, err
	}
	if code != 0 {
		return wire.LocalModelsSnapshot{}, nil, fmt.Errorf("post-swap live status exited %d", code)
	}
	snapshot, parsed, err := mapStatusWithPolicy(raw, now, policy)
	if err != nil {
		return snapshot, nil, err
	}
	// Only this goroutine uses the private candidate, with no idle sweeper.
	if child := candidate.kitProcess; child != nil && child.client != nil && child.client.chat {
		specs := specsFromSnapshot(tool.StateDirectory, snapshot, parsed)
		if !child.client.offersChat(ctx, specs...) {
			return snapshot, nil, errors.New("candidate Kit does not serve a loaded model")
		}
		if err := child.client.bindChat(slices.Clone(specs)); err != nil {
			return snapshot, nil, err
		}
	}
	return snapshot, parsed, nil
}
