package plugins

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/netguard"
)

// Discovery never registers a client or opens a browser. Only an owner's
// explicit request can turn this challenge into a local OAuth session.
type oauthChallenge struct {
	metadata string
	scope    string
}

var challengeParam = regexp.MustCompile(`(?i)(?:^|[, ])(resource_metadata|scope)="([^"\x00-\x1f]*)"`)

func bearerChallenge(header string) oauthChallenge {
	var challenge oauthChallenge
	for _, m := range challengeParam.FindAllStringSubmatch(header, -1) {
		if strings.EqualFold(m[1], "scope") {
			challenge.scope = m[2]
		} else {
			challenge.metadata = m[2]
		}
	}
	return challenge
}

type oauthServer struct {
	Resource         string   `json:"-"`
	Issuer           string   `json:"issuer"`
	Authorize        string   `json:"authorization_endpoint"`
	Register         string   `json:"registration_endpoint"`
	Token            string   `json:"token_endpoint"`
	Methods          []string `json:"code_challenge_methods_supported"`
	IssuerInResponse bool     `json:"authorization_response_iss_parameter_supported"`
}

// Never project these fields into diagnostics, environment variables or tool results.
type oauthGrant struct {
	Scope    string    `json:"scope,omitempty"`
	Resource string    `json:"resource,omitempty"`
	ID       string    `json:"id"`
	ClientID string    `json:"client_id"`
	TokenURL string    `json:"token_url"`
	Access   string    `json:"access_token"`
	Refresh  string    `json:"refresh_token,omitempty"`
	Expires  time.Time `json:"expires_at"`
}

var errOAuth = errors.New("MCP authorization failed")
var errLoginRequired = errors.New("MCP authorization is required")

func publicEndpoint(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.User != nil || u.Hostname() == "" || u.Fragment != "" || len(raw) > 4096 {
		return false
	}
	private, err := netguard.ClassifyHost(u.Hostname())
	return err == nil && !private
}

// Only structured errors cross this boundary. HTTP errors may include the
// authorization code, access token or a provider's response body.
func oauthJSON(ctx context.Context, client *http.Client, endpoint, contentType string, body io.Reader, output any) error {
	if !publicEndpoint(endpoint) {
		return errOAuth
	}
	method := http.MethodGet
	if body != nil {
		method = http.MethodPost
	}
	req, err := http.NewRequestWithContext(ctx, method, endpoint, body)
	if err != nil {
		return errOAuth
	}
	req.Header.Set("Accept", "application/json")
	if body != nil {
		req.Header.Set("Content-Type", contentType)
	}
	resp, err := client.Do(req)
	if err != nil {
		return errOAuth
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, 256*1024))
	if err != nil {
		return errOAuth
	}
	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusCreated {
		var problem struct {
			Error string `json:"error"`
		}
		if resp.StatusCode == http.StatusBadRequest && json.Unmarshal(data, &problem) == nil && problem.Error == "invalid_grant" {
			return errLoginRequired
		}
		return errOAuth
	}
	if json.Unmarshal(data, output) != nil {
		return errOAuth
	}
	return nil
}

func discoverOAuth(ctx context.Context, client *http.Client, resource string, challenge oauthChallenge) (oauthServer, error) {
	if !publicEndpoint(resource) {
		return oauthServer{}, errOAuth
	}
	u, _ := url.Parse(resource)
	origin := "https://" + u.Host
	root := origin + "/.well-known/oauth-protected-resource"
	urls := []string{challenge.metadata}
	if challenge.metadata == "" {
		urls = slices.Compact([]string{root + u.EscapedPath(), root})
	}
	for _, endpoint := range urls {
		var doc struct {
			Resource string   `json:"resource"`
			Servers  []string `json:"authorization_servers"`
		}
		if oauthJSON(ctx, client, endpoint, "", nil, &doc) != nil {
			continue
		}
		// RFC 9728 section 3.3 binds an explicit challenge to the request URL.
		// Only a root well-known lookup without a challenge identifies the origin.
		expected := resource
		if challenge.metadata == "" && endpoint == root {
			expected = origin
		}
		if doc.Resource != expected || len(doc.Servers) == 0 {
			return oauthServer{}, errOAuth
		}
		issuer := doc.Servers[0]
		if !publicEndpoint(issuer) {
			return oauthServer{}, errOAuth
		}
		a, _ := url.Parse(issuer)
		if a.RawQuery != "" {
			return oauthServer{}, errOAuth
		}
		base := "https://" + a.Host
		path := strings.TrimSuffix(a.EscapedPath(), "/")
		// RFC 8414 inserts the suffix before the path. OIDC also supports appending it.
		for _, metadata := range slices.Compact([]string{
			base + "/.well-known/oauth-authorization-server" + path,
			base + "/.well-known/openid-configuration" + path,
			base + path + "/.well-known/openid-configuration",
		}) {
			var server oauthServer
			if oauthJSON(ctx, client, metadata, "", nil, &server) != nil {
				continue
			}
			if server.Issuer != issuer || !publicEndpoint(server.Register) || !publicEndpoint(server.Token) || !publicEndpoint(server.Authorize) || !slices.Contains(server.Methods, "S256") {
				return oauthServer{}, errOAuth
			}
			server.Resource = doc.Resource
			return server, nil
		}
	}
	return oauthServer{}, errOAuth
}

func (g oauthGrant) exchange(ctx context.Context, client *http.Client, resource string, form url.Values) (oauthGrant, error) {
	form.Set("client_id", g.ClientID)
	if g.Resource != "" {
		resource = g.Resource
	}
	form.Set("resource", resource)
	var token struct {
		Scope    *string `json:"scope"`
		Access   string  `json:"access_token"`
		Refresh  string  `json:"refresh_token"`
		Type     string  `json:"token_type"`
		Lifetime int64   `json:"expires_in"`
	}
	if err := oauthJSON(ctx, client, g.TokenURL, "application/x-www-form-urlencoded", strings.NewReader(form.Encode()), &token); err != nil {
		return g, err
	}
	if token.Access == "" || !strings.EqualFold(token.Type, "Bearer") || token.Lifetime < 0 || token.Lifetime > 1<<33 {
		return g, errOAuth
	}
	if token.Scope != nil {
		g.Scope = *token.Scope
	}
	g.Access = token.Access
	if token.Refresh != "" {
		g.Refresh = token.Refresh
	}
	g.Expires = time.Time{}
	if token.Lifetime > 0 {
		g.Expires = time.Now().Add(time.Duration(token.Lifetime) * time.Second)
	}
	return g, nil
}

func (m *Manager) browserLogin(ctx context.Context, resource string, challenge oauthChallenge) (oauthGrant, error) {
	server, err := discoverOAuth(ctx, m.oauthClient, resource, challenge)
	if err != nil {
		return oauthGrant{}, err
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return oauthGrant{}, errOAuth
	}
	defer listener.Close()
	redirect := "http://" + listener.Addr().String() + "/callback"
	registration, _ := json.Marshal(map[string]any{
		"client_name":                "Linger",
		"redirect_uris":              []string{redirect},
		"token_endpoint_auth_method": "none",
		"grant_types":                []string{"authorization_code", "refresh_token"},
		"response_types":             []string{"code"},
		"application_type":           "native",
	})
	var registered struct {
		ID     string `json:"client_id"`
		Method string `json:"token_endpoint_auth_method"`
	}
	if oauthJSON(ctx, m.oauthClient, server.Register, "application/json", bytes.NewReader(registration), &registered) != nil || registered.ID == "" || (registered.Method != "" && registered.Method != "none") {
		return oauthGrant{}, errOAuth
	}
	verifier, state := rand.Text()+rand.Text(), rand.Text()
	hash := sha256.Sum256([]byte(verifier))
	target, _ := url.Parse(server.Authorize)
	query := target.Query()
	query.Set("client_id", registered.ID)
	query.Set("response_type", "code")
	query.Set("redirect_uri", redirect)
	query.Set("state", state)
	query.Set("code_challenge", base64.RawURLEncoding.EncodeToString(hash[:]))
	query.Set("code_challenge_method", "S256")
	query.Set("resource", server.Resource)
	if challenge.scope != "" {
		query.Set("scope", challenge.scope)
	}
	target.RawQuery = query.Encode()

	codes := make(chan string, 1)
	var once sync.Once
	callback := &http.Server{ReadHeaderTimeout: 5 * time.Second, Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Content-Security-Policy", "default-src 'none'")
		if r.Method != http.MethodGet || r.Host != listener.Addr().String() || r.URL.Path != "/callback" || q.Get("state") != state || ((server.IssuerInResponse || q.Has("iss")) && q.Get("iss") != server.Issuer) {
			http.Error(w, "Invalid authorization response.", http.StatusBadRequest)
			return
		}
		code := q.Get("code")
		if q.Has("error") {
			code = ""
		}
		once.Do(func() { codes <- code })
		_, _ = io.WriteString(w, "Return to Linger to check the connection. You can close this tab.")
	})}
	go func() {
		if err := callback.Serve(listener); err != nil {
			once.Do(func() { codes <- "" })
		}
	}()
	defer func() {
		shutdown, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		_ = callback.Shutdown(shutdown)
	}()
	if ctx.Err() != nil || m.openBrowser(target.String()) != nil {
		return oauthGrant{}, errOAuth
	}
	select {
	case <-ctx.Done():
		return oauthGrant{}, ctx.Err()
	case code := <-codes:
		if code == "" {
			return oauthGrant{}, errOAuth
		}
		grant := oauthGrant{ID: rand.Text(), ClientID: registered.ID, TokenURL: server.Token, Resource: server.Resource}
		return grant.exchange(ctx, m.oauthClient, resource, url.Values{
			"grant_type":    {"authorization_code"},
			"code":          {code},
			"redirect_uri":  {redirect},
			"code_verifier": {verifier},
		})
	}
}
