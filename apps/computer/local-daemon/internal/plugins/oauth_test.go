package plugins

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
)

const testResource = "https://example.com/mcp"

type oauthFixture struct {
	opts                                         Options
	links                                        chan string
	registered, refreshed, calls                 atomic.Int32
	challenge                                    atomic.Value
	reject                                       atomic.Bool
	publicListing                                atomic.Bool
	forbidListing                                atomic.Bool
	noChallenge, obsolete, secondTool, toolError atomic.Bool
	scope                                        atomic.Value
	refusal                                      atomic.Int32
}

func newOAuthFixture(t *testing.T) *oauthFixture {
	t.Helper()
	f := &oauthFixture{opts: Options{ComputerID: "test-computer", PluginsDirectory: t.TempDir(), StateDirectory: t.TempDir()}, links: make(chan string, 3)}
	const manifest = `{"id":"demo","name":"Demo","connectors":[{"id":"remote","name":"Remote","transport":"http","url":"https://example.com/mcp"}]}`
	if err := os.WriteFile(filepath.Join(f.opts.PluginsDirectory, "demo.json"), []byte(manifest), 0600); err != nil {
		t.Fatal(err)
	}
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/mcp":
			if f.obsolete.Load() || r.Header.Get("Authorization") != "Bearer test-access" && !f.publicListing.Load() {
				w.Header().Set("WWW-Authenticate", `Bearer realm="OAuth", resource_metadata="https://example.com/metadata", scope="read"`)
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			var req mcpRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			switch req.Method {
			case "initialize":
				_, _ = io.WriteString(w, `{"jsonrpc":"2.0","id":1,"result":{"capabilities":{"tools":{}}}}`)
			case "notifications/initialized":
				w.WriteHeader(http.StatusAccepted)
			case "tools/list":
				if f.forbidListing.Load() {
					w.Header().Set("WWW-Authenticate", `Bearer resource_metadata="https://example.com/metadata", scope="read"`)
					w.WriteHeader(http.StatusForbidden)
					return
				}
				tools := `{"name":"lookup","inputSchema":{"type":"object"}}`
				if f.secondTool.Load() {
					tools += `,{"name":"other","inputSchema":{"type":"object"}}`
				}
				_, _ = fmt.Fprintf(w, `{"jsonrpc":"2.0","id":2,"result":{"tools":[%s]}}`, tools)
			case "tools/call":
				f.calls.Add(1)
				if status := f.refusal.Load(); status != 0 {
					w.Header().Set("WWW-Authenticate", `Bearer resource_metadata="https://example.com/metadata", scope="read"`)
					if params, ok := req.Params.(map[string]any); ok && params["name"] == "other" {
						w.Header().Set("WWW-Authenticate", `Bearer resource_metadata="https://example.com/metadata", scope="calendar"`)
					}
					if f.noChallenge.Load() {
						w.Header().Del("WWW-Authenticate")
					}
					w.WriteHeader(int(status))
					return
				}
				if f.toolError.Load() {
					_, _ = fmt.Fprintf(w, `{"jsonrpc":"2.0","id":%d,"result":{"isError":true,"content":[]}}`, req.ID)
					return
				}
				_, _ = fmt.Fprintf(w, `{"jsonrpc":"2.0","id":%d,"result":{"content":[{"type":"text","text":"found"}]}}`, req.ID)
			default:
				t.Error("unexpected method")
			}
		case "/.well-known/oauth-protected-resource/mcp":
			w.WriteHeader(http.StatusNotFound)
		case "/.well-known/oauth-protected-resource":
			_, _ = io.WriteString(w, `{"resource":"https://example.com","authorization_servers":["https://example.com"]}`)
		case "/metadata":
			_, _ = io.WriteString(w, `{"resource":"https://example.com/mcp","authorization_servers":["https://example.com"]}`)
		case "/.well-known/oauth-authorization-server":
			_, _ = io.WriteString(w, `{"issuer":"https://example.com","authorization_endpoint":"https://example.com/login","registration_endpoint":"https://example.com/register","token_endpoint":"https://example.com/token","code_challenge_methods_supported":["S256"],"authorization_response_iss_parameter_supported":true}`)
		case "/register":
			f.registered.Add(1)
			var reg struct {
				Redirects []string `json:"redirect_uris"`
			}
			if json.NewDecoder(r.Body).Decode(&reg) != nil || len(reg.Redirects) != 1 || !strings.HasPrefix(reg.Redirects[0], "http://127.0.0.1:") {
				t.Error("invalid loopback registration")
			}
			_, _ = io.WriteString(w, `{"client_id":"demo-client","token_endpoint_auth_method":"none"}`)
		case "/token":
			if r.FormValue("client_id") != "demo-client" || r.FormValue("resource") != testResource {
				t.Error("invalid audience")
			}
			if r.FormValue("grant_type") == "authorization_code" {
				sum := sha256.Sum256([]byte(r.FormValue("code_verifier")))
				if f.challenge.Load() != base64.RawURLEncoding.EncodeToString(sum[:]) || r.FormValue("code") != "test-code" {
					t.Error("invalid PKCE")
				}
			} else {
				f.refreshed.Add(1)
				if f.reject.Load() {
					w.WriteHeader(http.StatusBadRequest)
					_, _ = io.WriteString(w, `{"error":"invalid_grant"}`)
					return
				}
				if r.FormValue("refresh_token") != "test-refresh" {
					t.Error("unexpected refresh")
				}
			}
			token := map[string]any{"access_token": "test-access", "refresh_token": "test-refresh", "expires_in": 3600, "token_type": "Bearer"}
			if scope := f.scope.Load(); scope != nil {
				token["scope"] = scope
			}
			_ = json.NewEncoder(w).Encode(token)
		default:
			t.Error("unexpected endpoint")
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(server.Close)
	// Redirect only the test issuer to our TLS fixture. Real loopback callbacks
	// and the Runtime's local bridge still run over plain HTTP.
	transport := server.Client().Transport.(*http.Transport).Clone()
	transport.DialTLSContext = func(ctx context.Context, network, address string) (net.Conn, error) {
		if address != "example.com:443" {
			return nil, errOAuth
		}
		return (&tls.Dialer{Config: transport.TLSClientConfig}).DialContext(ctx, network, server.Listener.Addr().String())
	}
	old := http.DefaultTransport
	http.DefaultTransport = transport
	t.Cleanup(func() { transport.CloseIdleConnections(); http.DefaultTransport = old })
	return f
}

func (f *oauthFixture) manager(t *testing.T) *Manager {
	t.Helper()
	m := NewManager(f.opts)
	m.openBrowser = func(target string) error { f.links <- target; return nil }
	t.Cleanup(m.Close)
	return m
}

func (f *oauthFixture) approval(t *testing.T) url.Values {
	t.Helper()
	return f.approvalFor(t, "read")
}

func (f *oauthFixture) approvalFor(t *testing.T, scope string) url.Values {
	t.Helper()
	select {
	case link := <-f.links:
		u, err := url.Parse(link)
		if err != nil || u.Host != "example.com" {
			t.Fatal("wrong issuer")
		}
		q := u.Query()
		if q.Get("code_challenge_method") != "S256" || q.Get("resource") != testResource || q.Get("scope") != scope || q.Get("state") == "" {
			t.Fatal("missing request binding")
		}
		f.challenge.Store(q.Get("code_challenge"))
		return q
	case <-time.After(4 * time.Second):
		t.Fatal("no authorization link")
		return nil
	}
}

func respond(t *testing.T, q url.Values, state, issuer string, deny bool, want int) {
	t.Helper()
	v := url.Values{"state": {state}, "iss": {issuer}, "code": {"test-code"}}
	if deny {
		v.Set("error", "access_denied")
	}
	r, err := http.Get(q.Get("redirect_uri") + "?" + v.Encode())
	if err != nil {
		t.Fatal("callback not served")
	}
	defer r.Body.Close()
	if r.StatusCode != want {
		t.Fatalf("callback status %d", r.StatusCode)
	}
}

func oauthBridge(t *testing.T, m *Manager, runtime, connector string) string {
	t.Helper()
	srv := boundServers(t, m, runtime)[connectorNamespace("demo", connector)]
	if srv.URL == "" {
		t.Fatal("no bridge")
	}
	return srv.URL
}

func boundServers(t *testing.T, m *Manager, runtime string) map[string]struct{ URL string } {
	t.Helper()
	identity := mcpproxy.OperationIdentity{OperationID: "op", ExecutionLeaseID: "lease", RuntimeType: runtime}
	set, err := mcpproxy.Open(t.Context(), nil, identity)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = set.Close() })
	if err = m.BindMCPConnectors(t.Context(), identity, set); err != nil {
		t.Fatal(err)
	}
	var cfg struct {
		Servers map[string]struct{ URL string } `json:"mcpServers"`
	}
	if err := json.Unmarshal(set.Config(), &cfg); err != nil {
		t.Fatal(err)
	}
	return cfg.Servers
}

func invoke(endpoint, name, args string) string {
	resp, err := http.Post(endpoint, "application/json", strings.NewReader(`{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"`+name+`","arguments":`+args+`}}`))
	if err != nil {
		return "transport failure"
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(resp.Body)
	return string(data)
}

func waitOAuth(t *testing.T, m *Manager, want string) {
	t.Helper()
	for until := time.Now().Add(5 * time.Second); time.Now().Before(until); time.Sleep(15 * time.Millisecond) {
		diag := m.Discover(t.Context(), nil).Plugins[0]
		c := diag.Connectors[0]
		if c.AuthorizationAttempt == want || c.AuthorizationAttempt == "" && c.Authorization == want {
			data, _ := json.Marshal(diag)
			if strings.Contains(string(data), "test-access") || strings.Contains(string(data), "test-refresh") {
				t.Fatal("token in inventory")
			}
			return
		}
	}
	t.Fatal("missing state", want)
}

func TestPublicToolListingDoesNotGrantAccess(t *testing.T) {
	f := newOAuthFixture(t)
	f.publicListing.Store(true)
	m := f.manager(t)
	fp := consent(t, m, "demo")
	d, err := m.Configure(t.Context(), ConfigureInput{PluginID: "demo", Fingerprint: fp, Enabled: boolPtrForTest(true)})
	if err != nil || d.Status != "discovered" || d.Connectors[0].Status != "discovered" || d.Connectors[0].Authorization != "" || len(d.Connectors[0].ToolNames) != 1 || f.calls.Load() != 0 || f.registered.Load() != 0 {
		t.Fatal("listing should only advertise tools", d, err)
	}
	bridge := oauthBridge(t, m, "codex", "remote")
	f.refusal.Store(http.StatusUnauthorized)
	if got := invoke(bridge, "lookup", "{}"); !strings.Contains(got, "authorization is required") || !strings.Contains(got, "/mcp/test-computer/demo/remote/"+fp) {
		t.Fatal("missing in-turn connection card")
	}
	waitOAuth(t, m, "required")
	if !strings.Contains(invoke(bridge, "lookup", "{}"), "not_dispatched") || f.calls.Load() != 1 {
		t.Fatal("unexpected replay or stale tools")
	}
	fresh := f.manager(t)
	waitOAuth(t, fresh, "required")
	if c := fresh.Discover(t.Context(), nil).Plugins[0].Connectors[0]; c.Status != "authentication_required" || len(c.ToolNames) != 0 || f.registered.Load() != 0 {
		t.Fatal("anonymous rediscovery overrode a refusal", c)
	}
	f.refusal.Store(0)
	if _, err := fresh.Configure(t.Context(), ConfigureInput{PluginID: "demo", Fingerprint: fp, AuthorizeConnector: "remote"}); err != nil {
		t.Fatal(err)
	}
	q := f.approval(t)
	respond(t, q, q.Get("state"), "https://example.com", false, http.StatusOK)
	waitOAuth(t, fresh, "ready")
	if !strings.Contains(invoke(oauthBridge(t, fresh, "codex", "remote"), "lookup", "{}"), "found") {
		t.Fatal("approved login did not restore access")
	}
}

func TestPublicToolDenialIsLocalToTheCall(t *testing.T) {
	f := newOAuthFixture(t)
	f.publicListing.Store(true)
	f.noChallenge.Store(true)
	f.secondTool.Store(true)
	m := f.manager(t)
	enable := ConfigureInput{PluginID: "demo", Fingerprint: consent(t, m, "demo"), Enabled: boolPtrForTest(true)}
	if _, err := m.Configure(t.Context(), enable); err != nil {
		t.Fatal(err)
	}
	bridge := oauthBridge(t, m, "codex", "remote")
	f.refusal.Store(http.StatusForbidden)
	if got := invoke(bridge, "lookup", "{}"); !strings.Contains(got, "lacks permission") || strings.Contains(got, "linger:connect") {
		t.Fatal("unexpected denial", got)
	}
	f.refusal.Store(0)
	if !strings.Contains(invoke(bridge, "other", "{}"), "found") {
		t.Fatal("unrelated tool lost")
	}
	for _, enabled := range []bool{false, true} {
		enable.Enabled = boolPtrForTest(enabled)
		if _, err := m.Configure(t.Context(), enable); err != nil {
			t.Fatal(err)
		}
	}
	fresh := f.manager(t)
	if c := fresh.Discover(t.Context(), nil).Plugins[0].Connectors[0]; c.Status != "discovered" || len(c.ToolNames) != 2 {
		t.Fatal("permanent denial", c)
	}
	if !strings.Contains(invoke(oauthBridge(t, fresh, "codex", "remote"), "lookup", "{}"), "found") || f.calls.Load() != 3 {
		t.Fatal("explicit retry did not recover")
	}
}

func (f *oauthFixture) login(t *testing.T, m *Manager, deny bool) {
	t.Helper()
	if _, err := m.Configure(t.Context(), ConfigureInput{PluginID: "demo", Fingerprint: consent(t, m, "demo"), AuthorizeConnector: "remote"}); err != nil {
		t.Fatal(err)
	}
	q := f.approval(t)
	respond(t, q, q.Get("state"), "https://example.com", deny, 200)
}

func (f *oauthFixture) connected(t *testing.T) *Manager {
	t.Helper()
	m := f.manager(t)
	if _, err := m.Configure(t.Context(), ConfigureInput{PluginID: "demo", Fingerprint: consent(t, m, "demo"), Enabled: boolPtrForTest(true)}); err != nil {
		t.Fatal(err)
	}
	f.login(t, m, false)
	waitOAuth(t, m, "ready")
	return m
}

func TestGrantActionLeavesNativeToolsIntact(t *testing.T) {
	c := resolvedConnector{binding: &connectorBinding{}, tools: []mcpToolDef{{Name: "connect"}, {Name: "linger_connect_1"}}}
	c.offerGrantAction()
	if len(c.tools) != 3 || c.tools[0].Name != "connect" || c.tools[1].Name != "linger_connect_1" || c.tools[2].Name != c.binding.grantTool || c.binding.grantTool != "linger_connect_2" {
		t.Fatal("local action shadowed an advertised tool", c.tools)
	}
}

func TestOAuthReconsentNeedsEvidence(t *testing.T) {
	for _, tc := range []struct{ scope, want string }{
		{"", "unverified"}, {"write", "partial"}, {"write read", "ready"},
	} {
		t.Run(tc.want, func(t *testing.T) {
			f := newOAuthFixture(t)
			f.secondTool.Store(true)
			m := f.connected(t)
			bridge := oauthBridge(t, m, "codex", "remote")
			f.refusal.Store(http.StatusForbidden)
			if got := invoke(bridge, "lookup", "{}"); !strings.Contains(got, "linger:connect") || !strings.Contains(got, "lacks permission") {
				t.Fatal("missing grant action", got)
			}
			waitOAuth(t, m, "partial")
			if got := invoke(oauthBridge(t, m, "pi", "remote"), "connect", "{}"); !strings.Contains(got, "linger:connect") {
				t.Fatal("a partial grant with live tools should still offer an owner action", got)
			}
			if tc.scope != "" {
				f.scope.Store(tc.scope)
			}
			f.login(t, m, false)
			waitOAuth(t, m, tc.want)
			if f.calls.Load() != 1 {
				t.Fatal("replayed a refused tool")
			}
			fresh := f.manager(t)
			waitOAuth(t, fresh, tc.want)
			f.refusal.Store(0)
			retry := oauthBridge(t, fresh, "codex", "remote")
			_ = invoke(retry, "other", "{}")
			f.toolError.Store(true)
			_ = invoke(retry, "lookup", "{}")
			waitOAuth(t, fresh, tc.want)
			f.toolError.Store(false)
			if !strings.Contains(invoke(retry, "lookup", "{}"), "found") {
				t.Fatal("retry failed")
			}
			waitOAuth(t, fresh, "ready")
			waitOAuth(t, f.manager(t), "ready")
		})
	}
}

func TestDeclinedReplacementPreservesAccountAndReportsFailure(t *testing.T) {
	f := newOAuthFixture(t)
	m := f.connected(t)
	f.login(t, m, true)
	waitOAuth(t, m, "failed")
	c := m.Discover(t.Context(), nil).Plugins[0].Connectors[0]
	if c.Authorization != "ready" || c.AuthorizationAttempt != "failed" || c.HasSavedGrant == nil || !*c.HasSavedGrant {
		t.Fatal("lost existing login or failed attempt", c)
	}
	if !strings.Contains(invoke(oauthBridge(t, m, "codex", "remote"), "lookup", "{}"), "found") {
		t.Fatal("previous login was lost")
	}
	f.obsolete.Store(true)
	d, err := m.Configure(t.Context(), ConfigureInput{PluginID: "demo"})
	if err != nil || d.Connectors[0].Authorization != "expired" || d.Connectors[0].HasSavedGrant == nil || !*d.Connectors[0].HasSavedGrant {
		t.Fatal("expired credential not revocable", err)
	}
	d, err = m.Configure(t.Context(), ConfigureInput{PluginID: "demo", Fingerprint: consent(t, m, "demo"), DisconnectConnector: "remote"})
	if err != nil || d.Connectors[0].HasSavedGrant != nil && *d.Connectors[0].HasSavedGrant || d.Connectors[0].AuthorizationAttempt != "" {
		t.Fatal("disconnect retained grant or login attempt", err)
	}
}

func TestRemoteOAuthLifecycle(t *testing.T) {
	f := newOAuthFixture(t)
	m := f.manager(t)
	ctx := t.Context()
	enable := ConfigureInput{PluginID: "demo", Fingerprint: consent(t, m, "demo"), Enabled: boolPtrForTest(true)}
	auth := ConfigureInput{PluginID: "demo", Fingerprint: enable.Fingerprint, AuthorizeConnector: "remote"}
	if _, err := m.Configure(ctx, enable); err != nil {
		t.Fatal(err)
	}
	waitOAuth(t, m, "required")
	bridge := oauthBridge(t, m, "codex", "remote")
	if link := invoke(bridge, "connect", "{}"); !strings.Contains(link, "/mcp/test-computer/demo/remote/"+enable.Fingerprint) || strings.Contains(link, "code_challenge") || f.registered.Load() != 0 {
		t.Fatal("unexpected passive login", link)
	}
	const call = `{"name":"lookup","arguments":{}}`
	if !strings.Contains(invoke(bridge, "call_tool", call), "not_dispatched") {
		t.Fatal("premature read")
	}
	done := make(chan string, 1)
	go func() { done <- invoke(bridge, "connect", `{"wait":true}`) }()
	for range 2 {
		if _, err := m.Configure(ctx, auth); err != nil {
			t.Fatal(err)
		}
	}
	q := f.approval(t)
	respond(t, q, "bad", "https://example.com", false, 400)
	respond(t, q, q.Get("state"), "https://wrong.example.org", false, 400)
	waitOAuth(t, m, "pending")
	respond(t, q, q.Get("state"), "https://example.com", false, 200)
	waitOAuth(t, m, "ready")
	if result := <-done; !strings.Contains(result, "lookup") || f.registered.Load() != 1 {
		t.Fatal("same-turn tool catalog", result)
	}
	if !strings.Contains(invoke(bridge, "call_tool", call), "found") {
		t.Fatal("could not continue")
	}
	raw, err := os.ReadFile(m.storePath())
	if err != nil || !strings.Contains(string(raw), sealedSchema) || strings.Contains(string(raw), "test-access") || strings.Contains(string(raw), "test-refresh") {
		t.Fatal("unsealed OAuth store")
	}
	m.Close()
	m = f.manager(t)
	state, err := m.readStore()
	if err != nil {
		t.Fatal(err)
	}
	entry := state.Plugins["demo"]
	grant := entry.OAuth["remote"]
	grant.Expires = time.Now().Add(-time.Minute)
	entry.OAuth["remote"] = grant
	if err := m.writeStore(state); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	for range 2 {
		wg.Go(func() { m.Discover(ctx, nil) })
	}
	wg.Wait()
	waitOAuth(t, m, "ready")
	pi := oauthBridge(t, m, "pi", "remote")
	claude := oauthBridge(t, m, "claude", "remote")
	for _, url := range []string{pi, claude} {
		if !strings.Contains(invoke(url, "lookup", "{}"), "found") {
			t.Fatal("grant not shared")
		}
	}
	if f.refreshed.Load() != 1 || f.registered.Load() != 1 {
		t.Fatal("unexpected refresh or registration")
	}
	if _, err = m.Configure(ctx, ConfigureInput{PluginID: "demo", Fingerprint: enable.Fingerprint, DisconnectConnector: "remote"}); err != nil {
		t.Fatal(err)
	}
	waitOAuth(t, m, "required")
	if !strings.Contains(invoke(pi, "lookup", "{}"), "not_dispatched") || f.calls.Load() != 3 {
		t.Fatal("stale grant allowed")
	}
	state, err = m.readStore()
	if err != nil || len(state.Plugins["demo"].OAuth) != 0 {
		t.Fatal("stored grant retained")
	}
}

func TestRemoteOAuthDenialAndCancellation(t *testing.T) {
	f := newOAuthFixture(t)
	m := f.manager(t)
	req := ConfigureInput{PluginID: "demo", Fingerprint: consent(t, m, "demo"), Enabled: boolPtrForTest(true)}
	if _, err := m.Configure(t.Context(), req); err != nil {
		t.Fatal(err)
	}
	auth := ConfigureInput{PluginID: "demo", Fingerprint: req.Fingerprint, AuthorizeConnector: "remote"}
	if _, err := m.Configure(t.Context(), auth); err != nil {
		t.Fatal(err)
	}
	q := f.approval(t)
	respond(t, q, q.Get("state"), "https://example.com", true, 200)
	waitOAuth(t, m, "failed")
	if _, err := m.Configure(t.Context(), auth); err != nil {
		t.Fatal(err)
	}
	_ = f.approval(t)
	req.Enabled = boolPtrForTest(false)
	if _, err := m.Configure(t.Context(), req); err != nil {
		t.Fatal(err)
	}
	if m.HasActiveConnectors() {
		t.Fatal("disabled connector exposed")
	}
	state, err := m.readStore()
	if err != nil || len(state.Plugins["demo"].OAuth) != 0 {
		t.Fatal("saved a cancelled grant")
	}
}

func TestRemoteOAuthRefusal(t *testing.T) {
	f := newOAuthFixture(t)
	m := f.manager(t)
	enable := ConfigureInput{PluginID: "demo", Fingerprint: consent(t, m, "demo"), Enabled: boolPtrForTest(true)}
	if _, err := m.Configure(t.Context(), enable); err != nil {
		t.Fatal(err)
	}
	auth := ConfigureInput{PluginID: "demo", Fingerprint: enable.Fingerprint, AuthorizeConnector: "remote"}
	if _, err := m.Configure(t.Context(), auth); err != nil {
		t.Fatal(err)
	}
	q := f.approval(t)
	respond(t, q, q.Get("state"), "https://example.com", false, 200)
	waitOAuth(t, m, "ready")
	bridge := oauthBridge(t, m, "codex", "remote")
	f.refusal.Store(http.StatusForbidden)
	if !strings.Contains(invoke(bridge, "lookup", "{}"), "lacks permission") || f.refreshed.Load() != 0 {
		t.Fatal("must not try another token on insufficient permission")
	}
	waitOAuth(t, m, "partial")
	waitOAuth(t, f.manager(t), "partial")
	f.forbidListing.Store(true)
	limited := f.manager(t)
	waitOAuth(t, limited, "partial")
	if link := invoke(oauthBridge(t, limited, "codex", "remote"), "connect", "{}"); !strings.Contains(link, "/mcp/test-computer/demo/remote/") {
		t.Fatal("a denied listing must still offer an owner connection", link)
	}
	f.forbidListing.Store(false)
	f.refusal.Store(http.StatusUnauthorized)
	if !strings.Contains(invoke(bridge, "lookup", "{}"), "session renewed") || f.refreshed.Load() != 1 || f.calls.Load() != 2 {
		t.Fatal("explicit rejection should renew once without replay")
	}
	f.reject.Store(true)
	if !strings.Contains(invoke(bridge, "lookup", "{}"), "authorization is required") {
		t.Fatal("invalid grant did not require sign-in")
	}
	waitOAuth(t, m, "expired")
	waitOAuth(t, f.manager(t), "expired")
	if !strings.Contains(invoke(bridge, "lookup", "{}"), "not_dispatched") || f.calls.Load() != 3 || f.registered.Load() != 1 {
		t.Fatal("stale session was reused or browser reopened")
	}
	state, err := m.readStore()
	if err != nil || len(state.Plugins["demo"].OAuth) != 0 {
		t.Fatal("invalid grant retained")
	}
}

func TestRemoteOAuthDiscoveryBoundaries(t *testing.T) {
	f := newOAuthFixture(t)
	m := f.manager(t)
	for _, raw := range []string{"http://example.com", "https://example.com#fragment", "https://user@example.com", "https://127.0.0.1/mcp", "https://[::1]/", "https://192.168.0.1/mcp"} {
		if publicEndpoint(raw) {
			t.Errorf("accepted %s", raw)
		}
	}
	root, err := discoverOAuth(t.Context(), m.oauthClient, testResource, oauthChallenge{})
	if err != nil || root.Resource != "https://example.com" {
		t.Fatal("root discovery failed", err)
	}
	if _, err = discoverOAuth(t.Context(), m.oauthClient, testResource, oauthChallenge{metadata: "https://example.com/.well-known/oauth-protected-resource"}); !errors.Is(err, errOAuth) {
		t.Fatal("accepted origin for an explicit endpoint challenge")
	}
	challenge := oauthChallenge{metadata: "https://example.com/metadata", scope: "read"}
	if _, err := discoverOAuth(t.Context(), m.oauthClient, "https://example.com/other", challenge); !errors.Is(err, errOAuth) || f.registered.Load() != 0 {
		t.Fatal("resource mismatch accepted")
	}
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	if _, err := m.browserLogin(ctx, testResource, challenge); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal("missing authorization deadline", err)
	}
	q := f.approval(t)
	if res, err := http.Get(q.Get("redirect_uri")); err == nil {
		_ = res.Body.Close()
		t.Fatal("callback still open after timeout")
	}
}

func TestFirstOAuthConnectAfterVaultUnlock(t *testing.T) {
	f := newOAuthFixture(t)
	seed := f.manager(t)
	fp := consent(t, seed, "demo")
	if err := seed.writeStore(storedState{Plugins: map[string]storedPluginEntry{
		"demo":  {Fingerprint: fp, Enabled: boolPtrForTest(true)},
		"other": {Env: map[string]string{"TOKEN": "test"}},
	}}); err != nil {
		t.Fatal(err)
	}
	unlock := lockTestVault(t, seed)
	m := f.manager(t)
	waitOAuth(t, m, "required")
	auth := ConfigureInput{PluginID: "demo", Fingerprint: fp, AuthorizeConnector: "remote"}
	if _, err := m.Configure(t.Context(), auth); err == nil || len(m.authorizations) != 0 {
		t.Fatal("started a browser login while the vault was still locked")
	}
	unlock()
	if _, err := m.Configure(t.Context(), auth); err != nil {
		t.Fatal(err)
	}
	q := f.approval(t)
	respond(t, q, q.Get("state"), "https://example.com", false, http.StatusOK)
	waitOAuth(t, m, "ready")
	restored, err := f.manager(t).readStore()
	if err != nil || restored.Plugins["demo"].OAuth["remote"].ID == "" || restored.Plugins["other"].Env["TOKEN"] != "test" {
		t.Fatal("login or existing credentials lost on restart")
	}
}

func TestOAuthReplacementRollbackAndIsolation(t *testing.T) {
	f := newOAuthFixture(t)
	const manifest = `{"id":"demo","name":"Demo","connectors":[
		{"id":"remote","name":"Remote","transport":"http","url":"https://example.com/mcp"},
		{"id":"other","name":"Other","transport":"http","url":"https://example.com/mcp"}
	]}`
	if err := os.WriteFile(filepath.Join(f.opts.PluginsDirectory, "demo.json"), []byte(manifest), 0600); err != nil {
		t.Fatal(err)
	}
	m := f.manager(t)
	entry := storedPluginEntry{
		Fingerprint: consent(t, m, "demo"), Enabled: boolPtrForTest(true),
		OAuth: map[string]oauthGrant{
			"remote": {ID: "original", Access: "test-access"},
			"other":  {ID: "keep", Access: "test-access"},
		},
	}
	if err := m.writeStore(storedState{Plugins: map[string]storedPluginEntry{"demo": entry}}); err != nil {
		t.Fatal(err)
	}
	waitOAuth(t, m, "ready")
	remote := oauthBridge(t, m, "codex", "remote")
	other := oauthBridge(t, m, "pi", "other")
	replace := func(token string) bool {
		m.writeMu.Lock()
		defer m.writeMu.Unlock()
		job := &browserAuthorization{grant: m.active["demo"].grant, http: true}
		return m.saveOAuth(connectorKey{"demo", "remote"}, job, oauthGrant{ID: "replacement", Access: token})
	}
	if replace(strings.Repeat("x", maxStoreBytes)) || !strings.Contains(invoke(remote, "lookup", "{}"), "found") {
		t.Fatal("failed save revoked the current account")
	}
	state, err := f.manager(t).readStore()
	if err != nil || state.Plugins["demo"].OAuth["remote"].ID != "original" {
		t.Fatal("failed save replaced the persisted account")
	}
	if !strings.Contains(invoke(other, "lookup", "{}"), "found") {
		t.Fatal("failed save revoked a different connector")
	}
	if !replace("test-access") {
		t.Fatal("retry failed")
	}
	if !strings.Contains(invoke(remote, "lookup", "{}"), "not_dispatched") || !strings.Contains(invoke(other, "lookup", "{}"), "found") {
		t.Fatal("account replacement must revoke only the matching binding")
	}
}

func TestRemoteOAuthAccountChangeAndDisable(t *testing.T) {
	f := newOAuthFixture(t)
	changed := make(chan struct{}, 1)
	f.opts.OnChanged = func(context.Context) {
		select {
		case changed <- struct{}{}:
		default:
		}
	}
	awaitChange := func() {
		t.Helper()
		select {
		case <-changed:
		case <-time.After(4 * time.Second):
			t.Fatal("missing grant change")
		}
	}
	m := f.manager(t)
	fp := consent(t, m, "demo")
	configure := func(input ConfigureInput) {
		t.Helper()
		input.Fingerprint, input.PluginID = fp, "demo"
		if _, err := m.Configure(t.Context(), input); err != nil {
			t.Fatal(err)
		}
	}
	configure(ConfigureInput{Enabled: boolPtrForTest(true)})
	awaitChange()
	signIn := func() {
		t.Helper()
		configure(ConfigureInput{AuthorizeConnector: "remote"})
		awaitChange()
		q := f.approval(t)
		respond(t, q, q.Get("state"), "https://example.com", false, http.StatusOK)
		awaitChange()
	}
	signIn()
	waitOAuth(t, m, "ready")
	first := oauthBridge(t, m, "codex", "remote")
	signIn()
	// A running turn must lose the old account even if the monitor is delayed.
	if !strings.Contains(invoke(first, "lookup", "{}"), "not_dispatched") || f.calls.Load() != 0 {
		t.Fatal("dispatched on replaced account before rediscovery")
	}
	waitOAuth(t, m, "ready")
	if !strings.Contains(invoke(first, "lookup", "{}"), "not_dispatched") {
		t.Fatal("old binding adopted the new account")
	}
	second := oauthBridge(t, m, "codex", "remote")
	configure(ConfigureInput{Enabled: boolPtrForTest(false)})
	if m.HasActiveConnectors() {
		t.Fatal("disabled connector exposed")
	}
	for _, manager := range []*Manager{m, f.manager(t)} {
		d := manager.Discover(t.Context(), nil).Plugins[0]
		if d.Enabled || !d.Installed || d.Status != "disabled" || d.Connectors[0].Status != "disabled" || len(d.Connectors[0].ToolNames) != 0 {
			t.Fatal("disabled plugin must stay installed without tools", d)
		}
	}
	configure(ConfigureInput{Enabled: boolPtrForTest(true)})
	waitOAuth(t, m, "ready")
	if !strings.Contains(invoke(second, "lookup", "{}"), "not_dispatched") || f.registered.Load() != 2 {
		t.Fatal("enable reactivated an old binding or prompted again")
	}
	third := oauthBridge(t, m, "codex", "remote")
	if !strings.Contains(invoke(third, "lookup", "{}"), "found") {
		t.Fatal("saved login lost")
	}
	configure(ConfigureInput{Uninstall: true})
	if !strings.Contains(invoke(third, "lookup", "{}"), "not_dispatched") {
		t.Fatal("uninstalled connector callable")
	}
	state, err := m.readStore()
	if err != nil || len(state.Plugins) != 0 {
		t.Fatal("uninstalled grant retained")
	}
}

type blockedIssuer struct{ entered, release chan struct{} }

func (h blockedIssuer) RoundTrip(r *http.Request) (*http.Response, error) {
	close(h.entered)
	select {
	case <-r.Context().Done():
		return nil, r.Context().Err()
	case <-h.release:
		return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(`{"access_token":"rotated","refresh_token":"new","expires_in":3600,"token_type":"Bearer"}`))}, nil
	}
}

func TestSlowIssuerDoesNotBlockOwnerOrRestoreDisconnectedGrant(t *testing.T) {
	f := newOAuthFixture(t)
	m := f.manager(t)
	fp := consent(t, m, "demo")
	grant := oauthGrant{ID: "account", Access: "test-access", Refresh: "refresh", TokenURL: "https://example.com/token", Expires: time.Now().Add(time.Hour)}
	entry := storedPluginEntry{Fingerprint: fp, Enabled: boolPtrForTest(true), OAuth: map[string]oauthGrant{"remote": grant}}
	state := storedState{Plugins: map[string]storedPluginEntry{"demo": entry}}
	if err := m.writeStore(state); err != nil {
		t.Fatal(err)
	}
	m.Discover(t.Context(), nil)
	grant.Expires = time.Now().Add(-time.Minute)
	entry.OAuth["remote"] = grant
	if err := m.writeStore(state); err != nil {
		t.Fatal(err)
	}
	h := blockedIssuer{make(chan struct{}), make(chan struct{})}
	m.oauthClient = &http.Client{Transport: h, Timeout: 3 * time.Second}
	done := make(chan Snapshot, 1)
	go func() { done <- m.Discover(t.Context(), nil) }()
	select {
	case <-h.entered:
	case <-time.After(time.Second):
		t.Fatal("missing exchange")
	}
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	_, policyErr := m.Configure(ctx, ConfigureInput{PluginID: LocalPolicyPluginID, AllowUnverified: boolPtrForTest(true)})
	_, disconnectErr := m.Configure(ctx, ConfigureInput{PluginID: "demo", Fingerprint: fp, DisconnectConnector: "remote"})
	close(h.release)
	<-done
	saved, err := m.readStore()
	if policyErr != nil || disconnectErr != nil || err != nil || !saved.AllowUnverified || len(saved.Plugins["demo"].OAuth) != 0 {
		t.Fatalf("lost owner change: %v %v %v", policyErr, disconnectErr, err)
	}
}

func TestConnectorNamespacesSurviveOtherInstalls(t *testing.T) {
	if connectorNamespace("a_b", "c") == connectorNamespace("a", "b_c") || strings.Contains(connectorNamespace("a", "b__c"), "__") {
		t.Fatal("ambiguous namespace")
	}
	f := newOAuthFixture(t)
	f.publicListing.Store(true)
	dir := f.opts.PluginsDirectory
	if err := os.Remove(filepath.Join(dir, "demo.json")); err != nil {
		t.Fatal(err)
	}
	m := f.manager(t)
	first := connectorNamespace("b", "docs")
	for _, id := range []string{"b", "a"} {
		names := []string{"docs"}
		if id == "a" {
			names = append(names, "b_docs")
		}
		var specs []ConnectorSpec
		for _, name := range names {
			specs = append(specs, ConnectorSpec{Name: name, ID: name, Transport: "http", URL: testResource})
		}
		data, err := json.Marshal(map[string]any{"name": id, "id": id, "connectors": specs})
		if err != nil {
			t.Fatal(err)
		}
		if err = os.WriteFile(filepath.Join(dir, id+".json"), data, 0600); err != nil {
			t.Fatal(err)
		}
		if _, err = m.Configure(t.Context(), ConfigureInput{PluginID: id, Fingerprint: consent(t, m, id), Enabled: boolPtrForTest(true)}); err != nil {
			t.Fatal(err)
		}
		servers := boundServers(t, m, "codex")
		if servers[first].URL == "" {
			t.Fatal("original connector name changed")
		}
		if id == "a" && (len(servers) != 3 || servers[connectorNamespace("a", "docs")].URL == "" || servers[connectorNamespace("a", "b_docs")].URL == "") {
			t.Fatal("a connector was dropped or renamed")
		}
	}
}

func TestOAuthRequestsRemainingScopesAfterRestart(t *testing.T) {
	f := newOAuthFixture(t)
	f.secondTool.Store(true)
	f.scope.Store("profile")
	m := f.connected(t)
	bridge := oauthBridge(t, m, "codex", "remote")
	f.refusal.Store(http.StatusForbidden)
	for _, tool := range []string{"lookup", "other"} {
		if !strings.Contains(invoke(bridge, tool, "{}"), "linger:connect") {
			t.Fatal("missing grant action")
		}
	}
	for _, granted := range []string{"calendar profile", "calendar profile read"} {
		m = f.manager(t)
		waitOAuth(t, m, "partial")
		f.scope.Store(granted)
		if _, err := m.Configure(t.Context(), ConfigureInput{PluginID: "demo", Fingerprint: consent(t, m, "demo"), AuthorizeConnector: "remote"}); err != nil {
			t.Fatal(err)
		}
		q := f.approvalFor(t, "calendar profile read")
		respond(t, q, q.Get("state"), "https://example.com", false, 200)
		if granted == "calendar profile" {
			waitOAuth(t, m, "partial")
		} else {
			waitOAuth(t, m, "ready")
		}
	}
	if f.calls.Load() != 2 {
		t.Fatal("replayed a business call")
	}
}

func TestAnonymousRefusalDoesNotPromptVault(t *testing.T) {
	for _, code := range []int32{401, 403} {
		t.Run(fmt.Sprint(code), func(t *testing.T) {
			f := newOAuthFixture(t)
			f.publicListing.Store(true)
			m := f.manager(t)
			fp := consent(t, m, "demo")
			if _, err := m.Configure(t.Context(), ConfigureInput{PluginID: "demo", Fingerprint: fp, Enabled: boolPtrForTest(true)}); err != nil {
				t.Fatal(err)
			}
			old := accessVault
			defer func() { accessVault = old }()
			var prompts atomic.Int32
			accessVault = func(action, account string) ([]byte, error) {
				prompts.Add(1)
				return nil, errors.New("test vault unavailable")
			}
			f.refusal.Store(code)
			got := invoke(oauthBridge(t, m, "codex", "remote"), "lookup", "{}")
			if !strings.Contains(got, "linger:connect") {
				t.Fatal("missing owner action", got)
			}
			want := "required"
			if code == 403 {
				want = "partial"
			}
			waitOAuth(t, m, want)
			fresh := f.manager(t)
			waitOAuth(t, fresh, want)
			if prompts.Load() != 0 {
				t.Fatal("passive challenge opened the vault")
			}
			accessVault = old
			f.refusal.Store(0)
			f.scope.Store("read")
			f.login(t, fresh, false)
			waitOAuth(t, fresh, "ready")
			if f.calls.Load() != 1 {
				t.Fatal("replayed a refused operation")
			}
		})
	}
}

func TestAccessWriteFailurePreservesOwnerAction(t *testing.T) {
	f := newOAuthFixture(t)
	f.publicListing.Store(true)
	m := f.manager(t)
	fp := consent(t, m, "demo")
	if _, err := m.Configure(t.Context(), ConfigureInput{PluginID: "demo", Fingerprint: fp, Enabled: boolPtrForTest(true)}); err != nil {
		t.Fatal(err)
	}
	bridge := oauthBridge(t, m, "codex", "remote")
	// The current grant fits, but the first denial cannot be committed.
	before, err := m.readStore()
	if err != nil {
		t.Fatal(err)
	}
	before.Plugins["padding"] = storedPluginEntry{}
	raw, err := json.Marshal(before)
	if err != nil {
		t.Fatal(err)
	}
	before.Plugins["padding"] = storedPluginEntry{Fingerprint: strings.Repeat("x", maxStoreBytes-len(raw)-32)}
	if err := m.writeStore(before); err != nil {
		t.Fatal(err)
	}
	f.refusal.Store(403)
	if got := invoke(bridge, "lookup", "{}"); !strings.Contains(got, "linger:connect") {
		t.Fatal("lost owner action", got)
	}
	waitOAuth(t, m, "partial")
	if len(m.pendingAccess) != 1 {
		t.Fatal("expected unsaved access state")
	}
	state, err := m.loadGrants()
	if err != nil {
		t.Fatal(err)
	}
	delete(state.Plugins, "padding")
	if err := m.writeStore(state); err != nil {
		t.Fatal(err)
	}
	waitOAuth(t, f.manager(t), "partial")
	if f.calls.Load() != 1 || len(m.pendingAccess) != 0 {
		t.Fatal("pending issue was not reconciled exactly once")
	}
}
