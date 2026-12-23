package localmodels

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"
)

// KitClient is scoped to one configured Model Runtime origin. The Kit owns
// engine credentials and paths. Never resolve a URL supplied in a response.
type KitClient struct {
	origin, token string
	chat          bool
	done          <-chan struct{}
	http          *http.Client
}

var kitToken = regexp.MustCompile(`^[A-Za-z0-9._~-]{32,256}$`)

// NewKitClient connects to a supervised Kit or an explicitly configured deployment.
func NewKitClient(origin, token string) (*KitClient, error) {
	u, err := url.Parse(origin)
	if err != nil || u.Hostname() == "" || u.User != nil || strings.ContainsAny(origin, "?#") ||
		(u.Path != "" && u.Path != "/") || u.RawPath != "" ||
		(u.Scheme != "https" && validatedLoopbackURL(origin) == "") || !kitToken.MatchString(token) {
		return nil, errors.New("invalid Kit connection")
	}
	return &KitClient{
		origin: u.Scheme + "://" + u.Host, token: token,
		http: &http.Client{
			Transport:     &http.Transport{IdleConnTimeout: 10 * time.Second, MaxResponseHeaderBytes: 16 << 10},
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
	}, nil
}

// Close releases idle connections without stopping an independent deployment.
func (c *KitClient) Close() { c.http.CloseIdleConnections() }

func (c *KitClient) get(ctx context.Context, path, instance string, limit int64) ([]byte, error) {
	return c.request(ctx, http.MethodGet, path, instance, nil, limit)
}

func (c *KitClient) request(ctx context.Context, method, path, instance string, body []byte, limit int64) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, method, c.origin+path, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	if instance != "" {
		req.Header.Set(kitInstanceHeader, instance)
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("Kit HTTP status %d", resp.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil || int64(len(data)) > limit {
		return nil, errors.New("invalid Kit response")
	}
	return data, nil
}

// Only a supervised process can return private installer metadata.
func (l *Library) libraryStatus(ctx context.Context, tool *Tool, gen uint64) ([]byte, int, error) {
	client, err := l.modelClient(ctx, tool, gen)
	if err != nil {
		return nil, -1, err
	}
	if client == nil {
		return l.runOnceWithTool(ctx, tool, Action{Name: ActionRefresh})
	}
	raw, err := client.get(ctx, "/v1/library/status", "", maxStatusOutputBytes)
	if err != nil {
		return nil, -1, err
	}
	return raw, 0, nil
}

// Runtimes returns only the validated public projection of each loaded model.
func (c *KitClient) Runtimes(ctx context.Context) ([]ModelRuntime, error) {
	data, err := c.get(ctx, "/v1/runtimes", "", maxStatusOutputBytes)
	if err != nil {
		return nil, err
	}
	var doc struct {
		Schema string            `json:"schema"`
		Models []json.RawMessage `json:"models"`
	}
	if json.Unmarshal(data, &doc) != nil || doc.Schema != "localmodels.runtimes/v1" || doc.Models == nil || len(doc.Models) > maxLocalModelsSnapshotModels {
		return nil, errors.New("invalid Kit runtime list")
	}
	models := make([]ModelRuntime, 0, len(doc.Models))
	seen := make(map[string]bool, len(doc.Models))
	for _, raw := range doc.Models {
		r, ok := decodeModelRuntime(raw)
		if !ok || seen[r.ModelID] {
			return nil, errors.New("invalid Kit model runtime")
		}
		seen[r.ModelID] = true
		models = append(models, r)
	}
	return models, nil
}

// Keep the load identity and credentials scoped to one deployment. A lost
// remote binding can never fall through to the on-device Kit.
func (l *Library) clientForLoad(ctx context.Context, selector, model string, tool *Tool, gen uint64) (*KitClient, string, error) {
	if IsRemoteKitModel(selector) {
		load := l.remoteFor(selector)
		if load == nil || load.spec.libraryID != model {
			return nil, "", errors.New("missing remote Kit load")
		}
		return load.spec.kit, load.spec.runtime.instanceID, nil
	}
	l.mu.Lock()
	id := l.runtimeByModel[model].instanceID
	l.mu.Unlock()
	client, err := l.modelClient(ctx, tool, gen)
	return client, id, err
}

func (c *KitClient) readInstance(ctx context.Context, model, instance, action string, limit int64) ([]byte, error) {
	return c.instanceRequest(ctx, model, instance, action, nil, limit)
}

func (c *KitClient) instanceRequest(ctx context.Context, model, instance, action string, body []byte, limit int64) ([]byte, error) {
	if !ValidModelID(model) || instance != "" && !runtimeInstanceID.MatchString(instance) {
		return nil, errors.New("invalid Kit model identity")
	}
	method := http.MethodGet
	if body != nil {
		method = http.MethodPost
	}
	data, err := c.request(ctx, method, "/v1/runtimes/"+model+"/"+action, instance, body, limit)
	if err != nil {
		return nil, err
	}
	var id struct {
		ModelID    string `json:"model_id"`
		InstanceID string `json:"instance_id"`
	}
	if json.Unmarshal(data, &id) != nil || id.ModelID != model || id.InstanceID != instance {
		return nil, errors.New("mismatched Kit load")
	}
	return data, nil
}
