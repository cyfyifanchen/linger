// Package netguard enforces SSRF, cloud-IMDS, and plain-HTTP network policies
// for outbound HTTP requests initiated by the Local Computer Daemon.
package netguard

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"slices"
	"strings"
	"time"
)

var (
	// ErrEmptyHost indicates a URL hostname is missing.
	ErrEmptyHost = errors.New("endpoint hostname is empty")
	// ErrMetadataHost indicates a hostname matches a cloud metadata service.
	ErrMetadataHost = errors.New("metadata endpoints are not allowed")
	// ErrDisallowedIP indicates an IP is link-local, multicast, unspecified, broadcast, or cloud IMDS.
	ErrDisallowedIP = errors.New("link-local, multicast, metadata and unspecified addresses are not allowed")
	// ErrPlainHTTPPublic indicates a plain HTTP request targeted a non-private address.
	ErrPlainHTTPPublic = errors.New("plain HTTP is allowed only for localhost and private network endpoints")

	tailscalePrefix      = netip.MustParsePrefix("100.64.0.0/10")
	thisNetworkPrefix    = netip.MustParsePrefix("0.0.0.0/8")
	limitedBroadcastAddr = netip.MustParseAddr("255.255.255.255")
	alibabaIMDSAddr      = netip.MustParseAddr("100.100.100.200")
	awsIPv6IMDSAddr      = netip.MustParseAddr("fd00:ec2::254")
)

// IsDisallowedIP reports whether addr must never be dialed by outbound Daemon
// probes or proxies (link-local, multicast, unspecified, 0.0.0.0/8, broadcast,
// Alibaba IMDS, or AWS IPv6 IMDS).
func IsDisallowedIP(addr netip.Addr) bool {
	ip := addr.Unmap()
	return ip.IsLinkLocalUnicast() ||
		ip.IsLinkLocalMulticast() ||
		ip.IsMulticast() ||
		ip.IsUnspecified() ||
		thisNetworkPrefix.Contains(ip) ||
		ip == limitedBroadcastAddr ||
		ip == alibabaIMDSAddr ||
		ip == awsIPv6IMDSAddr
}

// IsPrivateIP reports whether addr is an allowed loopback, RFC1918/ULA private,
// or Tailscale/CGNAT address (excluding disallowed IMDS/link-local addresses).
func IsPrivateIP(addr netip.Addr) bool {
	ip := addr.Unmap()
	if IsDisallowedIP(ip) {
		return false
	}
	return ip.IsLoopback() || ip.IsPrivate() || tailscalePrefix.Contains(ip)
}

// ClassifyHost validates hostname against metadata/disallowed-IP rules and
// reports whether the hostname targets localhost or a private network.
func ClassifyHost(hostname string) (private bool, err error) {
	lowered := strings.TrimRight(strings.ToLower(strings.TrimSpace(hostname)), ".")
	if lowered == "" {
		return false, ErrEmptyHost
	}
	if addr, parseErr := netip.ParseAddr(lowered); parseErr == nil {
		if IsDisallowedIP(addr) {
			return false, ErrDisallowedIP
		}
		return IsPrivateIP(addr), nil
	}
	switch lowered {
	case "metadata.google.internal", "metadata.goog", "instance-data.ec2.internal":
		return false, ErrMetadataHost
	}
	return lowered == "localhost" || strings.HasSuffix(lowered, ".local") || !strings.Contains(lowered, "."), nil
}

// ValidateDialAddr checks whether a single resolved IP address may be dialed.
func ValidateDialAddr(addr netip.Addr, requirePrivate bool) error {
	if IsDisallowedIP(addr) {
		return ErrDisallowedIP
	}
	if requirePrivate && !IsPrivateIP(addr) {
		return ErrPlainHTTPPublic
	}
	return nil
}

// FilterDialAddrs returns the subset of ips permitted under the dial policy.
// Filtering instead of rejecting an entire lookup on a single disallowed record
// keeps dual-stack mDNS .local hosts (private IPv4 + fe80:: link-local IPv6)
// working while never dialing a disallowed address.
func FilterDialAddrs(ips []netip.Addr, requirePrivate bool) ([]netip.Addr, error) {
	allowed := make([]netip.Addr, 0, len(ips))
	var firstErr error
	for _, ip := range ips {
		if err := ValidateDialAddr(ip, requirePrivate); err != nil {
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		allowed = append(allowed, ip.Unmap())
	}
	if len(allowed) == 0 {
		if firstErr != nil {
			return nil, firstErr
		}
		return nil, errors.New("no allowed IP addresses resolved")
	}
	return allowed, nil
}

// PreferIPv4 orders IPv4 addresses ahead of IPv6 addresses while preserving the
// resolver order within each family. On Windows, localhost resolves to ::1
// before 127.0.0.1, so trying IPv4 first avoids the ~2s TCP RST stall against
// IPv4-only local servers (Ollama, LM Studio, local proxies).
func PreferIPv4(addrs []netip.Addr) []netip.Addr {
	ordered := make([]netip.Addr, 0, len(addrs))
	for _, addr := range addrs {
		if addr.Is4() {
			ordered = append(ordered, addr)
		}
	}
	for _, addr := range addrs {
		if !addr.Is4() {
			ordered = append(ordered, addr)
		}
	}
	return ordered
}

// DialContext returns a net.Dialer.DialContext wrapper that resolves hostnames
// and enforces ValidateDialAddr / FilterDialAddrs at connect time to prevent
// DNS rebinding and SSRF.
func DialContext(requirePrivate bool, timeout time.Duration) func(ctx context.Context, network, address string) (net.Conn, error) {
	return guardedDial(requirePrivate, false, timeout)
}

func guardedDial(requirePrivate, publicOnly bool, timeout time.Duration) func(context.Context, string, string) (net.Conn, error) {
	dialer := &net.Dialer{
		Timeout:   timeout,
		KeepAlive: 30 * time.Second,
	}
	return func(ctx context.Context, network, address string) (net.Conn, error) {
		host, port, err := net.SplitHostPort(address)
		if err != nil {
			return nil, err
		}
		if ip, parseErr := netip.ParseAddr(host); parseErr == nil {
			if publicOnly && IsPrivateIP(ip) {
				return nil, ErrDisallowedIP
			}
			if err := ValidateDialAddr(ip, requirePrivate); err != nil {
				return nil, err
			}
			return dialer.DialContext(ctx, network, net.JoinHostPort(ip.Unmap().String(), port))
		}
		ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
		if err != nil {
			return nil, err
		}
		if len(ips) == 0 {
			return nil, fmt.Errorf("no IP addresses resolved for %s", host)
		}
		allowed, err := FilterDialAddrs(ips, requirePrivate)
		if err != nil {
			return nil, err
		}
		if publicOnly {
			allowed = slices.DeleteFunc(allowed, IsPrivateIP)
			if len(allowed) == 0 {
				return nil, ErrDisallowedIP
			}
		}
		var lastErr error
		for _, ip := range PreferIPv4(allowed) {
			conn, dialErr := dialer.DialContext(ctx, network, net.JoinHostPort(ip.String(), port))
			if dialErr == nil {
				return conn, nil
			}
			lastErr = dialErr
		}
		return nil, lastErr
	}
}

// NewHTTPClient builds an outbound HTTP client with redirects disabled,
// private-host proxy bypass, and connect-time SSRF / plain-HTTP validation.
// Callers using ephemeral clients must call client.CloseIdleConnections().
func NewHTTPClient(private, requirePrivate bool, timeout time.Duration) *http.Client {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	if private {
		transport.Proxy = nil
	}
	dialTimeout := timeout
	if dialTimeout <= 0 {
		dialTimeout = 30 * time.Second
	}
	transport.DialContext = DialContext(requirePrivate, dialTimeout)
	return &http.Client{
		Transport: transport,
		Timeout:   timeout,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

// NewPublicHTTPClient disallows private dial targets, redirects and proxy
// resolution for endpoints selected by untrusted OAuth discovery metadata.
func NewPublicHTTPClient(timeout time.Duration) *http.Client {
	client := NewHTTPClient(true, false, timeout)
	client.Transport.(*http.Transport).DialContext = guardedDial(false, true, timeout)
	return client
}
