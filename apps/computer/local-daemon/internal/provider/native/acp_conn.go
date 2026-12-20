package native

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"
	"sync"
)

// ACP (Agent Client Protocol) frames travel as newline-delimited JSON-RPC 2.0
// messages over the child process's stdio pipes.
const (
	acpProtocolVersion = 1
	// acpAuthRequired is the error code ACP reserves for a request that needs
	// the client to authenticate first.
	acpAuthRequired = -32000
)

var errACPClosed = errors.New("ACP stream closed")

// acpError is a JSON-RPC error object.
type acpError struct {
	Code    int             `json:"code"`
	Message string          `json:"message"`
	Data    json.RawMessage `json:"data,omitempty"`
}

func (e *acpError) Error() string {
	return fmt.Sprintf("ACP error %d: %s", e.Code, e.Message)
}

// acpErrorFailure maps a JSON-RPC error returned by an ACP server to a
// structured failure code and diagnostics without inspecting prose messages.
func acpErrorFailure(err error) (string, RuntimeFailureDiagnostics) {
	if acpNeedsAuth(err) {
		return "authentication_required", RuntimeFailureDiagnostics{}
	}
	var rpc *acpError
	if !errors.As(err, &rpc) {
		return "", RuntimeFailureDiagnostics{}
	}
	apiErr, ok := decodeAPIErrorData(rpc.Data)
	if !ok {
		return "", RuntimeFailureDiagnostics{}
	}
	return ClassifyStructuredAPIError(apiErr)
}

func acpNeedsAuth(err error) bool {
	var rpc *acpError
	return errors.As(err, &rpc) && rpc.Code == acpAuthRequired
}

// acpOptionFailure classifies a refused model or reasoning level when the ACP
// server answers an unknown option value with JSON-RPC invalid params (-32602).
func acpOptionFailure(err error) string {
	var rpc *acpError
	if errors.As(err, &rpc) && rpc.Code == -32602 {
		return "model_not_offered"
	}
	return ""
}

// acpFrame is the union of the request, response and notification fields.
type acpFrame struct {
	ID     json.RawMessage `json:"id,omitempty"`
	Method string          `json:"method,omitempty"`
	Params json.RawMessage `json:"params,omitempty"`
	Result json.RawMessage `json:"result,omitempty"`
	Error  *acpError       `json:"error,omitempty"`
}

// acpConn is one ACP client connection. Responses go to the call that sent
// the request; notifications and agent requests go to handle, in stream
// order, on the reader goroutine.
type acpConn struct {
	writer io.Writer
	handle func(acpFrame)

	writeMu sync.Mutex
	mu      sync.Mutex
	nextID  int64
	pending map[string]func(acpFrame)
	closed  chan struct{}
	readErr error
}

func newACPConn(writer io.Writer, handle func(acpFrame)) *acpConn {
	return &acpConn{writer: writer, handle: handle, pending: map[string]func(acpFrame){}, closed: make(chan struct{})}
}

// serve reads frames until the stream ends. It returns after closed is
// closed, so a pending call never waits on a dead stream.
func (c *acpConn) serve(reader io.Reader) {
	defer close(c.closed)
	scanner := newFrameScanner(reader)
	for scanner.Scan() {
		var frame acpFrame
		if json.Unmarshal(scanner.Bytes(), &frame) != nil {
			continue
		}
		if frame.Method == "" && len(frame.ID) > 0 {
			c.mu.Lock()
			deliver := c.pending[string(frame.ID)]
			delete(c.pending, string(frame.ID))
			c.mu.Unlock()
			if deliver != nil {
				deliver(frame)
			}
			continue
		}
		if frame.Method != "" && c.handle != nil {
			c.handle(frame)
		}
	}
	c.readErr = scanner.Err()
}

func (c *acpConn) write(value any) error {
	var encoded bytes.Buffer
	encoder := json.NewEncoder(&encoded)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(value); err != nil {
		return err
	}
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	_, err := c.writer.Write(encoded.Bytes())
	return err
}

// call sends one request and waits for its response. A JSON-RPC error is
// returned as *acpError.
func (c *acpConn) call(ctx context.Context, method string, params any) (json.RawMessage, error) {
	reply, release, err := c.sendRequest(method, params)
	if err != nil {
		return nil, err
	}
	return c.awaitReply(ctx, reply, release)
}

// sendRequestCallback writes one request synchronously and invokes deliver on
// the reader goroutine in strict wire order before c.closed closes. deliver
// must never block.
func (c *acpConn) sendRequestCallback(method string, params any, deliver func(acpFrame)) (func(), error) {
	c.mu.Lock()
	c.nextID++
	id := strconv.FormatInt(c.nextID, 10)
	c.pending[id] = deliver
	c.mu.Unlock()
	release := func() {
		c.mu.Lock()
		delete(c.pending, id)
		c.mu.Unlock()
	}
	if err := c.write(map[string]any{"jsonrpc": "2.0", "id": json.RawMessage(id), "method": method, "params": params}); err != nil {
		release()
		return func() {}, err
	}
	return release, nil
}

// sendRequest writes one request synchronously and returns its single-reply
// channel plus a cleanup callback to unregister it.
func (c *acpConn) sendRequest(method string, params any) (<-chan acpFrame, func(), error) {
	reply := make(chan acpFrame, 1)
	release, err := c.sendRequestCallback(method, params, func(frame acpFrame) {
		reply <- frame
	})
	if err != nil {
		return nil, func() {}, err
	}
	return reply, release, nil
}

func (c *acpConn) awaitReply(ctx context.Context, reply <-chan acpFrame, release func()) (json.RawMessage, error) {
	defer release()
	select {
	case frame := <-reply:
		if frame.Error != nil {
			return nil, frame.Error
		}
		return frame.Result, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-c.closed:
		select {
		case frame := <-reply:
			if frame.Error != nil {
				return nil, frame.Error
			}
			return frame.Result, nil
		default:
		}
		return nil, errACPClosed
	}
}

func (c *acpConn) notify(method string, params any) error {
	return c.write(map[string]any{"jsonrpc": "2.0", "method": method, "params": params})
}

// respond answers an agent request.
func (c *acpConn) respond(id json.RawMessage, result any) error {
	return c.write(map[string]any{"jsonrpc": "2.0", "id": id, "result": result})
}

func (c *acpConn) respondError(id json.RawMessage, code int, message string) error {
	return c.write(map[string]any{"jsonrpc": "2.0", "id": id, "error": acpError{Code: code, Message: message}})
}

// acpCapabilities records the ACP session methods the server advertises during
// initialize.
type acpCapabilities struct {
	LoadSession   bool
	SessionList   bool
	SessionResume bool
	SessionClose  bool
}

func (c acpCapabilities) supportsResidency() bool {
	return c.SessionList && c.SessionResume
}

func acpCapabilityPresent(raw json.RawMessage) bool {
	trimmed := bytes.TrimSpace(raw)
	return len(trimmed) > 0 && !bytes.Equal(trimmed, []byte("null")) && !bytes.Equal(trimmed, []byte("false"))
}

// acpInitialize performs the ACP handshake, checks the protocol version, and
// returns the server's advertised session capabilities.
func acpInitialize(ctx context.Context, conn *acpConn) (acpCapabilities, error) {
	return acpInitializeNamed(ctx, conn, "Antigravity")
}

func acpInitializeNamed(ctx context.Context, conn *acpConn, displayName string) (acpCapabilities, error) {
	if strings.TrimSpace(displayName) == "" {
		displayName = "ACP"
	}
	raw, err := conn.call(ctx, "initialize", map[string]any{
		"protocolVersion":    acpProtocolVersion,
		"clientCapabilities": map[string]any{"fs": map[string]any{"readTextFile": false, "writeTextFile": false}, "terminal": false},
		"clientInfo":         map[string]any{"name": "linger-computer", "version": "1.0.0"},
	})
	if err != nil {
		return acpCapabilities{}, err
	}
	type sessionCapabilities struct {
		List   json.RawMessage `json:"list"`
		Resume json.RawMessage `json:"resume"`
		Close  json.RawMessage `json:"close"`
	}
	var result struct {
		ProtocolVersion   int `json:"protocolVersion"`
		AgentCapabilities *struct {
			LoadSession              json.RawMessage      `json:"loadSession"`
			LoadSessionSnake         json.RawMessage      `json:"load_session"`
			SessionCapabilities      *sessionCapabilities `json:"sessionCapabilities"`
			SessionCapabilitiesSnake *sessionCapabilities `json:"session_capabilities"`
		} `json:"agentCapabilities"`
	}
	if json.Unmarshal(raw, &result) != nil || result.ProtocolVersion != acpProtocolVersion {
		return acpCapabilities{}, fmt.Errorf("%s ACP protocol version is unsupported", displayName)
	}
	var caps acpCapabilities
	if result.AgentCapabilities != nil {
		caps.LoadSession = acpCapabilityPresent(result.AgentCapabilities.LoadSession) ||
			acpCapabilityPresent(result.AgentCapabilities.LoadSessionSnake)
		sc := result.AgentCapabilities.SessionCapabilities
		if sc == nil {
			sc = result.AgentCapabilities.SessionCapabilitiesSnake
		}
		if sc != nil {
			caps.SessionList = acpCapabilityPresent(sc.List)
			caps.SessionResume = acpCapabilityPresent(sc.Resume)
			caps.SessionClose = acpCapabilityPresent(sc.Close)
		}
	}
	return caps, nil
}

// acpSession is the part of a session/new, session/resume, or session/load
// result the adapter reads.
type acpSession struct {
	SessionID string `json:"sessionId"`
	Models    *struct {
		AvailableModels []struct {
			ModelID string `json:"modelId"`
			Name    string `json:"name"`
		} `json:"availableModels"`
		CurrentModelID string `json:"currentModelId"`
	} `json:"models"`
	ConfigOptions []acpConfigOption `json:"configOptions"`
}

// Use the same selector for catalog, fresh sessions and resumed sessions.
func (s acpSession) currentModel() string {
	if opt := acpModelConfigOption(s); opt != nil {
		return strings.TrimSpace(opt.CurrentValue)
	}
	if s.Models != nil {
		return strings.TrimSpace(s.Models.CurrentModelID)
	}
	return ""
}

// acpSelectChoice represents either a leaf option (Value != "") or a provider
// option group (Options non-empty) inside an ACP select config option.
type acpSelectChoice struct {
	Value       string            `json:"value"`
	Name        string            `json:"name"`
	Description string            `json:"description,omitempty"`
	Group       string            `json:"group,omitempty"`
	Options     []acpSelectChoice `json:"options,omitempty"`
}

type acpConfigOption struct {
	ID           string            `json:"id"`
	Category     string            `json:"category"`
	Name         string            `json:"name,omitempty"`
	CurrentValue string            `json:"currentValue"`
	Options      []acpSelectChoice `json:"options"`
}

func (o acpConfigOption) flatChoices() []acpSelectChoice {
	out := make([]acpSelectChoice, 0, len(o.Options))
	for _, entry := range o.Options {
		if entry.Value != "" && len(entry.Options) == 0 {
			out = append(out, entry)
		}
		for _, nested := range entry.Options {
			if nested.Value != "" {
				if nested.Group == "" {
					nested.Group = entry.Group
				}
				out = append(out, nested)
			}
		}
	}
	return out
}

// Catalog and execution use the same category, even if another option
// happens to use the category name as its opaque ID.
func acpFindConfigOption(options []acpConfigOption, id string) *acpConfigOption {
	for i := range options {
		if options[i].Category == id {
			return &options[i]
		}
	}
	for i := range options {
		if options[i].ID == id || (id == "thought_level" && options[i].ID == "reasoning_effort") {
			return &options[i]
		}
	}
	return nil
}

// acpParseModelTuple extracts (providerGroup, modelID) when wireValue is a
// JSON 2-tuple string such as `["deepseek-official","deepseek-flash"]`. Plain
// model values return ("", trimmed).
func acpParseModelTuple(wireValue string) (group, modelID string, isTuple bool) {
	trimmed := strings.TrimSpace(wireValue)
	if !strings.HasPrefix(trimmed, "[") {
		return "", trimmed, false
	}
	var tuple []string
	if json.Unmarshal([]byte(trimmed), &tuple) == nil && len(tuple) == 2 {
		g := strings.TrimSpace(tuple[0])
		m := strings.TrimSpace(tuple[1])
		if m != "" {
			return g, m, true
		}
	}
	return "", trimmed, false
}

// acpCanonicalConfigValue normalizes effort aliases and preserves model routes.
func acpCanonicalConfigValue(category, raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	switch category {
	case "thought_level", "reasoning_effort":
		if strings.EqualFold(trimmed, "off") {
			return "none"
		}
		return trimmed
	default:
		return trimmed
	}
}

// acpConfigValue returns the canonical CurrentValue of the config option
// selected by the catalog.
func acpConfigValue(options []acpConfigOption, id string) string {
	opt := acpFindConfigOption(options, id)
	if opt == nil {
		return ""
	}
	return acpCanonicalConfigValue(id, opt.CurrentValue)
}

// acpResolveConfigMutation maps a canonical model or effort value back to the
// server's advertised configId and exact opaque wire value (such as a grouped
// `["provider","model"]` tuple or `"off"`). When options omits the selector, it
// falls back to (id, wanted) unchanged.
func acpResolveConfigMutation(options []acpConfigOption, id, wanted string) (configID, wireValue string) {
	trimmed := strings.TrimSpace(wanted)
	opt := acpFindConfigOption(options, id)
	if opt == nil {
		return id, trimmed
	}
	configID = opt.ID
	if configID == "" {
		configID = id
	}
	choices := opt.flatChoices()
	if len(choices) == 0 || trimmed == "" {
		return configID, trimmed
	}
	for _, choice := range choices {
		if choice.Value == trimmed {
			return configID, choice.Value
		}
	}
	switch id {
	case "model":
		// Only accept a bare legacy model when it has a single destination.
		var match string
		for _, choice := range choices {
			_, modelID, tuple := acpParseModelTuple(choice.Value)
			if tuple && modelID == trimmed {
				if match != "" && match != choice.Value {
					return configID, ""
				}
				match = choice.Value
			}
		}
		if match != "" {
			return configID, match
		}
		if _, _, tuple := acpParseModelTuple(trimmed); tuple {
			return configID, ""
		}
	case "thought_level", "reasoning_effort":
		wantCanonical := canonicalEffortName(trimmed)
		for _, choice := range choices {
			if choice.Value != "" && canonicalEffortName(choice.Value) == wantCanonical {
				return configID, choice.Value
			}
		}
	}
	return configID, trimmed
}
