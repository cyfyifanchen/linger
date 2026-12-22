package localmodels

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

// PiModelInstance identifies one continuous load. Its pointer stays stable
// across status refreshes, even when a disk fast path precedes the first one.
type PiModelInstance struct {
	id, piModel, endpoint string
}

func (l *Library) observePiModelLocked(id, piModel, endpoint string) {
	piModel = NormalizeLocalPiModel(piModel)
	endpoint = validatedLoopbackURL(endpoint)
	if !ValidModelID(id) || !strings.HasPrefix(piModel, localPiProviderPrefix) || endpoint == "" {
		delete(l.piInstances, id)
		return
	}
	next := PiModelInstance{id, piModel, endpoint}
	if current := l.piInstances[id]; current == nil || *current != next {
		l.piInstances[id] = &next
	}
}

// LoadedPiModel returns the library's current load identity, or nil for a
// selector outside the loaded local library or without cache lookup support.
func (l *Library) LoadedPiModel(piModel string) *PiModelInstance {
	piModel = NormalizeLocalPiModel(piModel)
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed || l.stoppingCount > 0 || (l.current != nil && !l.current.Available) {
		return nil
	}
	for id, instance := range l.piInstances {
		if instance.piModel == piModel && !l.runtimeByModel[id].cacheDisabled && !l.isUnloadingLocked(id) && !l.isEngineRestartingLocked(id) {
			return instance
		}
	}
	return nil
}

// HasConversationCache asks the Kit for live model-wide disk evidence. An
// unavailable or invalid answer cannot establish that the cache is cold.
func (l *Library) HasConversationCache(ctx context.Context, instance *PiModelInstance) (present, known bool) {
	if l == nil || l.cacheGate == nil || instance == nil || ctx.Err() != nil || !ValidModelID(instance.id) {
		return false, false
	}
	model := instance.id
	probe, cancel := context.WithTimeout(ctx, 500*time.Millisecond)
	defer cancel()
	select {
	case l.cacheGate <- struct{}{}:
		defer func() { <-l.cacheGate }()
	case <-probe.Done():
		return false, false
	}
	// A queued or in-flight query may outlive the load, even at the same endpoint.
	if l.LoadedPiModel(instance.piModel) != instance {
		return false, false
	}
	tool, gen := l.toolHandle.Snapshot()
	if probe.Err() != nil || l.ctx.Err() != nil || tool == nil || tool.Python == "" || tool.StateDirectory == "" {
		return false, false
	}
	var raw []byte
	if r := l.prepareCacheReader(tool, gen); r != nil {
		stop := context.AfterFunc(probe, r.kill)
		_, err := io.WriteString(r.input, model+"\n")
		if err == nil {
			raw, err = r.output.ReadSlice('\n')
		}
		if !stop() || err != nil || r.output.Buffered() != 0 {
			l.stopCacheReader()
			return false, false
		}
	} else {
		// Kits predating the pipe still own the same live lookup.
		args := []string{"-P", "-s", "-m", "localmodels", "library", "conversation-cache", model, "--base-dir", tool.BaseDirectory, "--json"}
		data, _, code, err := tool.runBuffered(probe, l.environment, l.jobDirectory, "conversation-cache", cacheReplyLimit+1, args, nil)
		if err != nil || code != 0 || len(data) > cacheReplyLimit {
			return false, false
		}
		raw = data
	}
	var answer struct {
		Schema  string `json:"schema"`
		ModelID string `json:"model_id"`
		Present *bool  `json:"present"`
	}
	if json.Unmarshal(raw, &answer) != nil || answer.Schema != "localmodels.conversation-cache/v1" ||
		answer.ModelID != model || answer.Present == nil {
		l.stopCacheReader()
		return false, false
	}
	if probe.Err() != nil || l.ctx.Err() != nil || l.toolHandle.Generation() != gen || l.LoadedPiModel(instance.piModel) != instance {
		return false, false
	}
	return *answer.Present, true
}

const cacheReplyLimit = 4096

// Coalesce changes while a lookup owns the pipe. Read the latest load
// state after acquiring the gate so a stop or swap cannot be dropped.
func (l *Library) syncCacheReaderLocked() {
	if l.closed || l.cacheSyncPending || l.cacheGate == nil {
		return
	}
	l.cacheSyncPending = true
	l.wg.Go(func() {
		l.cacheGate <- struct{}{}
		defer func() { <-l.cacheGate }()
		l.mu.Lock()
		l.cacheSyncPending = false
		loaded := !l.closed && len(l.piInstances) > 0
		l.mu.Unlock()
		if loaded {
			l.prepareCacheReader(l.toolHandle.Snapshot())
		} else {
			l.stopCacheReader()
		}
	})
}

// One reader serves all loaded models in a Library. No answer survives a call.
type cacheReader struct {
	generation uint64
	cmd        *exec.Cmd
	input      io.WriteCloser
	output     *bufio.Reader
	pipe       *os.File
	done       chan struct{}
}

func (r *cacheReader) kill() { _ = r.cmd.Process.Kill() }

func (l *Library) stopCacheReader() {
	if r := l.cacheReader; r != nil {
		l.cacheReader = nil
		r.kill()
		_ = r.pipe.Close()
		<-r.done
	}
}

// Called with cacheGate held. A Kit swap invalidates even a reader whose
// interpreter and module paths are unchanged.
func (l *Library) prepareCacheReader(tool *Tool, gen uint64) *cacheReader {
	if r := l.cacheReader; r != nil {
		select {
		case <-r.done:
		default:
			if gen == r.generation {
				return r
			}
		}
		l.stopCacheReader()
	}
	if tool == nil || tool.Python == "" || tool.StateDirectory == "" || tool.ModuleDirectory == "" {
		return nil
	}
	info, err := os.Lstat(filepath.Join(tool.ModuleDirectory, "localmodels", "library_cache_reader.py"))
	if err != nil || !info.Mode().IsRegular() {
		return nil
	}
	cmd := tool.commandArgs(l.environment, []string{"-P", "-s", "-S", "-m", "localmodels.library_cache_reader", tool.BaseDirectory})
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
	defer out.Close()
	cmd.Stdout = out
	if err := cmd.Start(); err != nil {
		_ = pipe.Close()
		return nil
	}
	r := &cacheReader{
		generation: gen, cmd: cmd, input: input, pipe: pipe,
		output: bufio.NewReaderSize(pipe, cacheReplyLimit), done: make(chan struct{}),
	}
	l.cacheReader = r
	go func() {
		_ = cmd.Wait()
		close(r.done)
	}()
	return r
}
