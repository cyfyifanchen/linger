package daemon

import (
	"cmp"
	"context"
	"encoding/base64"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"time"

	"golang.org/x/net/http/httpproxy"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

// modelNetworkProbeTimeout bounds each connection the reachability check
// opens after a failed model call.
const modelNetworkProbeTimeout = 3 * time.Second

// modelNetworkUnavailableReason is the receipt reason of a model call this
// Computer could not complete because it cannot reach the network.
const modelNetworkUnavailableReason = "The Local Computer cannot reach the network its model needs"

// modelEndpointResolver is implemented by an invoker that can name the
// endpoints a model call on a Runtime connects to, read from that Runtime's
// own configuration.
type modelEndpointResolver interface {
	ModelEndpoints(ctx context.Context, runtimeType, model string) []*url.URL
}

// routeProbeAddresses are documentation addresses (RFC 5737 and RFC 3849).
// Connecting a UDP socket to one needs a route out of the machine and sends
// no packet.
var routeProbeAddresses = []string{"192.0.2.1:9", "[2001:db8::1]:9"}

// networkUnavailableModelInvoke reports a failed or timed-out model call as
// unavailable when this Computer cannot reach the network the call needed,
// so the caller waits for the Computer as it does for a disconnected one
// instead of spending attempts. Any other result is returned unchanged.
func (d *Daemon) networkUnavailableModelInvoke(ctx context.Context, invokeID, runtimeType, model string, result provider.ModelInvokeResult) provider.ModelInvokeResult {
	if ctx.Err() != nil ||
		(result.Outcome != provider.ModelInvokeFailed && result.Outcome != provider.ModelInvokeTimedOut) ||
		!d.modelNetworkUnavailable(ctx, runtimeType, model) {
		return result
	}
	slog.Warn("runner.model.invoke", "phase", "network_unavailable", "invoke_id", invokeID,
		"runtime_type", runtimeType, "outcome", result.Outcome)
	result.Outcome = provider.ModelInvokeUnavailable
	result.Reason = modelNetworkUnavailableReason
	return result
}

// modelNetworkUnavailable reports whether runtimeType's model is out of this
// Computer's reach. Local models never are. A Runtime on the BYOK gateway,
// whose endpoint the tool probes when it mounts, is when no route leaves the
// machine. Any other Runtime is when none of the endpoints its own
// configuration names (a custom provider's or gateway's base URL, else the
// vendor's hosts), nor the proxy the environment chooses for each, accepts a
// connection; a Runtime whose endpoints are unknown falls back to the route.
func (d *Daemon) modelNetworkUnavailable(ctx context.Context, runtimeType, model string) bool {
	if runtimeType == "pi" && model != "" {
		if localmodels.IsLocalRuntimeModel(model) && !localmodels.IsRemoteKitModel(model) {
			return false
		}
		if localmodels.IsByokRuntimeModel(model) {
			return !d.routeAvailable(ctx)
		}
	}
	if model == "" && d.modelSource != nil {
		switch d.modelSource.GatewayMode(runtimeType) {
		case "local":
			return false
		case "byok":
			return !d.routeAvailable(ctx)
		}
	}
	var endpoints []*url.URL
	if resolver, ok := d.modelInvoker.(modelEndpointResolver); ok {
		endpoints = resolver.ModelEndpoints(ctx, runtimeType, model)
	}
	if len(endpoints) == 0 {
		return !d.routeAvailable(ctx)
	}
	for _, endpoint := range endpoints {
		if d.modelEndpointReachable(ctx, endpoint) {
			return false
		}
	}
	return true
}

// routeAvailable reports whether a route leaves the machine over IPv4 or IPv6.
func (d *Daemon) routeAvailable(ctx context.Context) bool {
	for _, address := range routeProbeAddresses {
		if d.dial(ctx, "udp", address) == nil {
			return true
		}
	}
	return false
}

func (d *Daemon) modelEndpointReachable(ctx context.Context, endpoint *url.URL) bool {
	overrides := computerconfig.RuntimeProxyEnvironment()
	cfg := httpproxy.FromEnvironment()
	cfg.HTTPSProxy = cmp.Or(overrides["HTTPS_PROXY"], cfg.HTTPSProxy)
	cfg.HTTPProxy = cmp.Or(overrides["HTTP_PROXY"], cfg.HTTPProxy)
	proxy, _ := cfg.ProxyFunc()(endpoint)
	if proxy == nil || proxy.Hostname() == "" {
		return d.dial(ctx, "tcp", endpointAddress(endpoint)) == nil
	}
	// Desktop's per-daemon listener accepts TCP even when the selected
	// upstream is offline. Probe the tunnel without sending a model request.
	if proxy.String() != overrides["HTTPS_PROXY"] && proxy.String() != overrides["HTTP_PROXY"] {
		return d.dial(ctx, "tcp", endpointAddress(proxy)) == nil
	}
	ctx, cancel := context.WithTimeout(ctx, modelNetworkProbeTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodConnect, "http://"+proxy.Host, nil)
	if err != nil {
		return false
	}
	req.Host = endpointAddress(endpoint)
	password, _ := proxy.User.Password()
	req.Header.Set("Proxy-Authorization", "Basic "+base64.StdEncoding.EncodeToString([]byte(proxy.User.Username()+":"+password)))
	transport := &http.Transport{DisableKeepAlives: true}
	resp, err := transport.RoundTrip(req)
	if err != nil {
		return false
	}
	_ = resp.Body.Close()
	return resp.StatusCode == http.StatusOK
}

func endpointAddress(address *url.URL) string {
	port := address.Port()
	if port == "" {
		switch address.Scheme {
		case "https":
			port = "443"
		case "socks5", "socks5h":
			port = "1080"
		default:
			port = "80"
		}
	}
	return net.JoinHostPort(address.Hostname(), port)
}

func (d *Daemon) dial(ctx context.Context, network, address string) error {
	if d.dialNetwork != nil {
		return d.dialNetwork(ctx, network, address)
	}
	dialer := net.Dialer{Timeout: modelNetworkProbeTimeout}
	conn, err := dialer.DialContext(ctx, network, address)
	if err != nil {
		return err
	}
	return conn.Close()
}
