package plugins

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os/exec"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

type stdioMCPSession struct {
	authorization string
	cmd           *exec.Cmd
	stdin         io.WriteCloser
	nextID        atomic.Int64
	writeMu       sync.Mutex
	pendMu        sync.Mutex
	pending       map[int64]chan stdioRPCResult
	closed        chan struct{}
	reaped        chan struct{}
	clean         bool
	once          sync.Once
}

var errConnectorSignIn = errors.New("connector sign-in required")

type stdioRPCResult struct {
	result json.RawMessage
	err    error
}

func startStdioMCPSession(ctx context.Context, execPath string, args []string, env map[string]string) (*stdioMCPSession, error) {
	inv := native.NewInvocation(execPath, nil).WithEnvironment(env)
	cmd := exec.CommandContext(ctx, inv.Program, inv.Args(args...)...)
	cmd.Env = inv.Env
	cmd.Cancel = func() error { return process.Signal(cmd, syscall.SIGKILL) }

	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		return nil, err
	}
	if err := process.Start(cmd); err != nil {
		_ = stdout.Close()
		_ = stdin.Close()
		return nil, err
	}
	s := &stdioMCPSession{
		cmd:     cmd,
		stdin:   stdin,
		pending: map[int64]chan stdioRPCResult{},
		closed:  make(chan struct{}),
		reaped:  make(chan struct{}),
	}
	go s.readLoop(stdout)

	initCtx, cancel := context.WithTimeout(ctx, defaultConnectorTimeout)
	defer cancel()
	initResult, err := s.call(initCtx, "initialize", map[string]any{
		"protocolVersion": "2025-03-26",
		"capabilities":    map[string]any{},
		"clientInfo":      map[string]string{"name": "linger-plugin-connector", "version": "1.0.0"},
	})
	if err != nil {
		_ = s.close()
		return nil, err
	}
	s.authorization = browserAuthorizationState(initResult)
	_ = s.notify("notifications/initialized", map[string]any{})
	return s, nil
}

func (s *stdioMCPSession) readLoop(stdout io.Reader) {
	defer func() {
		s.stop()
		s.pendMu.Lock()
		for id, ch := range s.pending {
			ch <- stdioRPCResult{err: errors.New("MCP stdio server closed")}
			delete(s.pending, id)
		}
		s.pendMu.Unlock()
		// A server can close stdout before its caller drops the session.
		// The sole reader owns Wait and releases the whole process group.
		_ = s.cmd.Wait()
		s.clean = process.WaitEmpty(s.cmd, 2*time.Second)
		process.Release(s.cmd)
		close(s.reaped)
	}()
	scanner := bufio.NewScanner(stdout)
	scanner.Buffer(make([]byte, 64*1024), maxMCPFrameBytes)
	for scanner.Scan() {
		line := bytes.TrimSpace(scanner.Bytes())
		if len(line) == 0 || line[0] != '{' {
			continue
		}
		var frame struct {
			ID     *int64          `json:"id"`
			Result json.RawMessage `json:"result"`
			Error  *struct {
				Code    int             `json:"code"`
				Message string          `json:"message"`
				Data    json.RawMessage `json:"data"`
			} `json:"error"`
		}
		if json.Unmarshal(line, &frame) != nil || frame.ID == nil {
			continue
		}
		s.pendMu.Lock()
		ch, ok := s.pending[*frame.ID]
		if ok {
			delete(s.pending, *frame.ID)
		}
		s.pendMu.Unlock()
		if !ok {
			continue
		}
		if frame.Error != nil {
			// Stdio has no HTTP 401. Do not infer login state from error prose.
			var detail struct {
				Code string `json:"code"`
			}
			var err error = rpcRefusal(frame.Error.Message)
			if json.Unmarshal(frame.Error.Data, &detail) == nil && detail.Code == "authentication_required" {
				err = errors.Join(errConnectorSignIn, err)
			}
			ch <- stdioRPCResult{err: err}
		} else {
			ch <- stdioRPCResult{result: append(json.RawMessage(nil), frame.Result...)}
		}
	}
}

func (s *stdioMCPSession) notify(method string, params any) error {
	payload, err := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"method":  method,
		"params":  params,
	})
	if err != nil {
		return err
	}
	payload = append(payload, '\n')
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	_, err = s.stdin.Write(payload)
	return err
}

func (s *stdioMCPSession) call(ctx context.Context, method string, params any) (json.RawMessage, error) {
	id := s.nextID.Add(1)
	ch := make(chan stdioRPCResult, 1)
	s.pendMu.Lock()
	select {
	case <-s.closed:
		s.pendMu.Unlock()
		return nil, errors.New("MCP stdio server is closed")
	default:
	}
	s.pending[id] = ch
	s.pendMu.Unlock()

	payload, err := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
		"method":  method,
		"params":  params,
	})
	if err != nil {
		s.pendMu.Lock()
		delete(s.pending, id)
		s.pendMu.Unlock()
		return nil, err
	}
	payload = append(payload, '\n')
	s.writeMu.Lock()
	_, writeErr := s.stdin.Write(payload)
	s.writeMu.Unlock()
	if writeErr != nil {
		s.pendMu.Lock()
		delete(s.pending, id)
		s.pendMu.Unlock()
		return nil, writeErr
	}

	select {
	case res := <-ch:
		return res.result, res.err
	case <-ctx.Done():
		s.pendMu.Lock()
		delete(s.pending, id)
		s.pendMu.Unlock()
		return nil, ctx.Err()
	}
}

func (s *stdioMCPSession) stop() {
	s.once.Do(func() {
		close(s.closed)
		_ = process.Signal(s.cmd, syscall.SIGKILL)
		_ = s.stdin.Close()
	})
}

func (s *stdioMCPSession) close() error {
	s.stop()
	select {
	case <-s.reaped:
		if s.clean {
			return nil
		}
	case <-time.After(2 * time.Second):
	}
	return mcpproxy.ErrCleanupUnconfirmed
}
