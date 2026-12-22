package mobilegateway

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"math/rand/v2"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/gorilla/websocket"
	"golang.org/x/crypto/curve25519"
)

// relayMaxMessage matches the Relay's per-message limit.
const relayMaxMessage = 70000

// tcpNotSentLowatBytes caps unsent bytes queued in the kernel TCP send buffer
// on Darwin and Linux so control and interactive frames never sit behind
// megabytes of buffered bulk download data, and backpressure surfaces early.
const tcpNotSentLowatBytes = 128 * 1024

var errPongClosed = errors.New("wsWire closed before writing pong")

// wsWire adapts a gorilla WebSocket to wire. WebSocket pings are coalesced and
// answered on a dedicated connection-scoped goroutine so slow Pong writes can
// never block ReadMessage, control handling, or session shutdown.
type wsWire struct {
	conn      *websocket.Conn
	writeMu   sync.Mutex
	closeOnce sync.Once
	closed    chan struct{}

	pongMu      sync.Mutex
	pongPending bool
	pongData    []byte
	pongSignal  chan struct{}
	pongErr     error
	pongFailed  bool
	pongDone    chan struct{}
}

func unwrapTCPConn(conn net.Conn) *net.TCPConn {
	for conn != nil {
		if tcp, ok := conn.(*net.TCPConn); ok {
			return tcp
		}
		unwrapper, ok := conn.(interface{ NetConn() net.Conn })
		if !ok {
			return nil
		}
		next := unwrapper.NetConn()
		if next == conn {
			return nil
		}
		conn = next
	}
	return nil
}

func newWSWire(conn *websocket.Conn) *wsWire {
	conn.SetReadLimit(relayMaxMessage)
	if tcp := unwrapTCPConn(conn.NetConn()); tcp != nil {
		_ = setTCPNotSentLowat(tcp, tcpNotSentLowatBytes)
	}
	w := &wsWire{
		conn:       conn,
		closed:     make(chan struct{}),
		pongSignal: make(chan struct{}, 1),
		pongDone:   make(chan struct{}),
	}
	// Replace gorilla's default synchronous 1-second ping writeWait: enqueue
	// one coalesced Pong without touching the socket on the read goroutine so
	// TCP backpressure cannot stall reads, resets, or shutdown.
	conn.SetPingHandler(func(data string) error {
		w.pongMu.Lock()
		if w.pongErr != nil {
			err := w.pongErr
			w.pongMu.Unlock()
			return err
		}
		w.pongData = append(w.pongData[:0], data...)
		w.pongPending = true
		w.pongMu.Unlock()
		select {
		case w.pongSignal <- struct{}{}:
		default:
		}
		return nil
	})
	go w.pongLoop()
	return w
}

func (w *wsWire) pongLoop() {
	defer close(w.pongDone)
	for {
		select {
		case <-w.closed:
			return
		case <-w.pongSignal:
		}
		w.pongMu.Lock()
		if !w.pongPending {
			w.pongMu.Unlock()
			continue
		}
		data := append([]byte(nil), w.pongData...)
		w.pongPending = false
		w.pongMu.Unlock()
		if err := w.writePong(data); err != nil {
			if errors.Is(err, errPongClosed) {
				return
			}
			w.pongMu.Lock()
			w.pongFailed = true
			select {
			case <-w.closed:
				w.pongMu.Unlock()
				return
			default:
			}
			if w.pongErr == nil {
				w.pongErr = err
			}
			w.pongMu.Unlock()
			// Surface dead-socket Pong write failures to Read/Write instead of
			// silently dropping them.
			_ = w.conn.Close()
			return
		}
	}
}

func (w *wsWire) writePong(data []byte) error {
	select {
	case <-w.closed:
		return errPongClosed
	default:
	}
	netConn := w.conn.NetConn()
	var (
		writeDone chan struct{}
		afterDone chan struct{}
	)
	if netConn != nil {
		writeDone = make(chan struct{})
		afterDone = make(chan struct{})
		go func() {
			defer close(afterDone)
			select {
			case <-writeDone:
				return
			case <-w.closed:
			}
			_ = netConn.SetWriteDeadline(time.Now())
			ticker := time.NewTicker(10 * time.Millisecond)
			defer ticker.Stop()
			for {
				select {
				case <-writeDone:
					return
				case <-ticker.C:
					_ = netConn.SetWriteDeadline(time.Now())
				}
			}
		}()
	}
	err := w.conn.WriteControl(websocket.PongMessage, data, deadline(sessionWriteTimeout))
	if writeDone != nil {
		close(writeDone)
		<-afterDone
	}
	return err
}

func (w *wsWire) pongError() error {
	w.pongMu.Lock()
	defer w.pongMu.Unlock()
	return w.pongErr
}

func (w *wsWire) Read(ctx context.Context) ([]byte, error) {
	if err := w.pongError(); err != nil {
		return nil, err
	}
	if d, ok := ctx.Deadline(); ok {
		_ = w.conn.SetReadDeadline(d)
	} else {
		_ = w.conn.SetReadDeadline(time.Time{})
	}
	stop := context.AfterFunc(ctx, func() { _ = w.conn.SetReadDeadline(time.Now()) })
	defer stop()
	for {
		kind, message, err := w.conn.ReadMessage()
		if err != nil {
			if ctx.Err() != nil {
				return nil, context.Cause(ctx)
			}
			if perr := w.pongError(); perr != nil {
				return nil, perr
			}
			return nil, err
		}
		if kind == websocket.BinaryMessage {
			return message, nil
		}
	}
}

func (w *wsWire) Write(ctx context.Context, message []byte) error {
	w.writeMu.Lock()
	defer w.writeMu.Unlock()
	if err := ctx.Err(); err != nil {
		return context.Cause(ctx)
	}
	if d, ok := ctx.Deadline(); ok {
		_ = w.conn.SetWriteDeadline(d)
	} else {
		_ = w.conn.SetWriteDeadline(time.Time{})
	}
	netConn := w.conn.NetConn()
	var (
		writeDone chan struct{}
		afterDone chan struct{}
		stop      func() bool
	)
	if netConn != nil {
		writeDone = make(chan struct{})
		afterDone = make(chan struct{})
		stop = context.AfterFunc(ctx, func() {
			defer close(afterDone)
			_ = netConn.SetWriteDeadline(time.Now())
			ticker := time.NewTicker(10 * time.Millisecond)
			defer ticker.Stop()
			for {
				select {
				case <-writeDone:
					return
				case <-ticker.C:
					_ = netConn.SetWriteDeadline(time.Now())
				}
			}
		})
	}
	err := w.conn.WriteMessage(websocket.BinaryMessage, message)
	if stop != nil {
		close(writeDone)
		if !stop() {
			<-afterDone
		}
	}
	if err != nil {
		if ctx.Err() != nil {
			return context.Cause(ctx)
		}
		return err
	}
	return nil
}

func (w *wsWire) pongWriteFailed() bool {
	w.pongMu.Lock()
	defer w.pongMu.Unlock()
	return w.pongFailed
}

func (w *wsWire) Close(code int, reason string) {
	w.closeOnce.Do(func() {
		close(w.closed)
		<-w.pongDone
		if !w.pongWriteFailed() {
			w.writeMu.Lock()
			_ = w.conn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(code, reason), deadline(time.Second))
			w.writeMu.Unlock()
		}
		_ = w.conn.Close()
	})
}

var upgrader = websocket.Upgrader{
	ReadBufferSize: 16 * 1024, WriteBufferSize: 16 * 1024,
	// Every byte after the upgrade is a Noise message bound to this
	// computer's key, so a page in a browser gains nothing by connecting.
	CheckOrigin: func(*http.Request) bool { return true },
}

// serveLAN binds the LAN listener and serves it.
func (g *Gateway) serveLAN(ctx context.Context) {
	listener, err := net.Listen("tcp", g.lanAddress)
	if err != nil {
		host, _, splitErr := net.SplitHostPort(g.lanAddress)
		if splitErr != nil {
			g.logger.Error("mobile.lan_listen_failed", "error", err)
			return
		}
		// The preferred port is taken, for example by a second instance;
		// any free port works because pairing codes carry the real one.
		listener, err = net.Listen("tcp", net.JoinHostPort(host, "0"))
		if err != nil {
			g.logger.Error("mobile.lan_listen_failed", "error", err)
			return
		}
	}
	address := listener.Addr().(*net.TCPAddr)
	if address.IP.IsUnspecified() {
		g.setLANPort(address.Port)
	} else {
		// A listener bound to one address is reachable only there.
		g.setLANEndpoints([]string{"ws://" + address.String()})
	}
	port := address.Port
	g.logger.Info("mobile.lan_listening", "port", port)
	g.ServeLAN(ctx, listener)
}

// ServeLAN answers GET /v1/connect/<host_id> on listener until ctx ends.
func (g *Gateway) ServeLAN(ctx context.Context, listener net.Listener) {
	mux := http.NewServeMux()
	limits := newLANLimits()
	mux.HandleFunc("GET /v1/connect/{host}", func(w http.ResponseWriter, r *http.Request) {
		if r.PathValue("host") != g.HostID() {
			http.NotFound(w, r)
			return
		}
		// Limits apply before the upgrade, so a flood of handshakes costs no
		// WebSocket or key agreement.
		release, ok := limits.admit(r.RemoteAddr)
		if !ok {
			http.Error(w, "too many connections", http.StatusTooManyRequests)
			return
		}
		defer release()
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		g.serve(ctx, newWSWire(conn), "lan")
	})
	server := &http.Server{Handler: mux, ReadHeaderTimeout: 10 * time.Second}
	stop := context.AfterFunc(ctx, func() { _ = server.Close() })
	defer stop()
	if err := server.Serve(listener); err != nil && !errors.Is(err, http.ErrServerClosed) {
		g.logger.Error("mobile.lan_serve_failed", "error", err)
	}
}

// lanURLs lists ws:// origins on every direct IPv4 address of this machine:
// RFC 1918 LAN addresses first, then RFC 6598 shared/overlay addresses
// (100.64.0.0/10, such as Tailscale).
func lanURLs(port int) []string {
	interfaces, err := net.Interfaces()
	if err != nil {
		return []string{}
	}
	var addrs []net.Addr
	for _, iface := range interfaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		ifaceAddrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		addrs = append(addrs, ifaceAddrs...)
	}
	return directURLsFromAddrs(addrs, port)
}

func isCGNATIPv4(ip net.IP) bool {
	ip4 := ip.To4()
	return ip4 != nil && ip4[0] == 100 && ip4[1] >= 64 && ip4[1] <= 127
}

func directURLsFromAddrs(addrs []net.Addr, port int) []string {
	lan := []string{}
	overlay := []string{}
	seen := map[string]struct{}{}
	portStr := strconv.Itoa(port)
	for _, address := range addrs {
		ipNet, ok := address.(*net.IPNet)
		if !ok {
			continue
		}
		ip := ipNet.IP.To4()
		if ip == nil {
			continue
		}
		private := ip.IsPrivate()
		cgnat := !private && isCGNATIPv4(ip)
		if !private && !cgnat {
			continue
		}
		host := ip.String()
		if _, dup := seen[host]; dup {
			continue
		}
		seen[host] = struct{}{}
		origin := "ws://" + net.JoinHostPort(host, portStr)
		if private {
			lan = append(lan, origin)
		} else {
			overlay = append(overlay, origin)
		}
	}
	return append(lan, overlay...)
}

// classifyDirectAddresses splits ws://host:port direct endpoints into private
// LAN (RFC 1918) and shared overlay (RFC 6598 100.64.0.0/10, such as Tailscale)
// IPv4 host addresses, preserving order and deduplicating hosts.
func classifyDirectAddresses(endpoints []string) ([]string, []string) {
	lan := []string{}
	tailscale := []string{}
	seen := map[string]struct{}{}
	for _, raw := range endpoints {
		parsed, err := url.Parse(raw)
		if err != nil {
			continue
		}
		ip := net.ParseIP(parsed.Hostname()).To4()
		if ip == nil {
			continue
		}
		host := ip.String()
		if _, dup := seen[host]; dup {
			continue
		}
		seen[host] = struct{}{}
		switch {
		case ip.IsPrivate():
			lan = append(lan, host)
		case isCGNATIPv4(ip):
			tailscale = append(tailscale, host)
		}
	}
	return lan, tailscale
}

type relayMessage struct {
	Type     string `json:"type"`
	RelayKey string `json:"relay_key,omitempty"`
	Nonce    string `json:"nonce,omitempty"`
	HostKey  string `json:"host_key,omitempty"`
	Proof    string `json:"proof,omitempty"`
	Conn     string `json:"conn,omitempty"`
	Ticket   string `json:"ticket,omitempty"`
	Code     string `json:"code,omitempty"`
	// Spares in the hello offers to hold a spare data socket, which a Relay
	// that knows it then requests with "spare" messages.
	Spares bool `json:"spares,omitempty"`
}

// relayProofLabel domain-separates the host proof; the Relay computes the
// same value.
const relayProofLabel = "linger-relay-host/1"

func relayProof(private, relayKey, nonce, hostKey []byte) ([]byte, error) {
	shared, err := curve25519.X25519(private, relayKey)
	if err != nil {
		return nil, err
	}
	mac := hmac.New(sha256.New, shared)
	mac.Write([]byte(relayProofLabel))
	mac.Write(nonce)
	mac.Write(hostKey)
	return mac.Sum(nil), nil
}

// runRelayLink keeps the control link to one Relay node open, redialing with
// jittered backoff, and dials a data socket for every phone it announces.
func (g *Gateway) runRelayLink(ctx context.Context, link *relayLink) {
	attempt := 0
	for ctx.Err() == nil {
		started := time.Now()
		err := g.relayControl(ctx, link)
		link.ready.Store(false)
		if ctx.Err() != nil {
			return
		}
		if time.Since(started) > time.Minute {
			attempt = 0
		}
		ceiling := time.Second << min(attempt, 5)
		wait := ceiling/2 + rand.N(ceiling/2+1) //nolint:gosec // retry jitter needs no secrecy
		attempt++
		g.logger.Warn("mobile.relay_disconnected", "relay", link.url, "error", err, "retry_in", wait.String())
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
	}
}

func relayEndpoint(base, path string) (string, error) {
	parsed, err := url.Parse(strings.TrimRight(base, "/"))
	if err != nil {
		return "", err
	}
	switch parsed.Scheme {
	case "wss", "ws":
	default:
		return "", fmt.Errorf("relay URL scheme %q is not ws or wss", parsed.Scheme)
	}
	return parsed.String() + path, nil
}

func (g *Gateway) relayControl(ctx context.Context, link *relayLink) error {
	base := link.url
	endpoint, err := relayEndpoint(base, "/v1/host")
	if err != nil {
		return err
	}
	dialer := relayDialer(link.publicOnly)
	conn, response, err := dialer.DialContext(ctx, endpoint, nil)
	if response != nil && response.Body != nil {
		_ = response.Body.Close()
	}
	if err != nil {
		return err
	}
	defer conn.Close()
	conn.SetReadLimit(4096)
	// Data sockets belong to this control connection: when it ends, spares
	// waiting on it close and no announced phone is still dialed.
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stop()
	var spareHeld atomic.Bool
	dataSlots := make(chan struct{}, maxRelayDataSockets)
	withSlot := func(run func()) {
		select {
		case dataSlots <- struct{}{}:
		default:
			g.logger.Warn("mobile.relay_data_refused", "relay", base, "reason", "too_many_sockets")
			return
		}
		go func() {
			defer func() { <-dataSlots }()
			run()
		}()
	}
	alive := func() { _ = conn.SetReadDeadline(deadline(60 * time.Second)) }
	alive()
	conn.SetPingHandler(func(data string) error {
		alive()
		return conn.WriteControl(websocket.PongMessage, []byte(data), deadline(5*time.Second))
	})
	var writeMu sync.Mutex
	send := func(message relayMessage) error {
		writeMu.Lock()
		defer writeMu.Unlock()
		_ = conn.SetWriteDeadline(deadline(writeTimeout))
		return conn.WriteJSON(message)
	}
	for {
		var message relayMessage
		if err := conn.ReadJSON(&message); err != nil {
			return err
		}
		alive()
		switch message.Type {
		case "challenge":
			relayKey, err1 := base64.RawURLEncoding.DecodeString(message.RelayKey)
			nonce, err2 := base64.RawURLEncoding.DecodeString(message.Nonce)
			if err1 != nil || err2 != nil || len(relayKey) != 32 || len(nonce) < 16 {
				return errors.New("relay sent a malformed challenge")
			}
			proof, err := relayProof(g.key.pair.Private, relayKey, nonce, g.key.pair.Public)
			if err != nil {
				return err
			}
			if err := send(relayMessage{
				Type:    "hello",
				HostKey: base64.RawURLEncoding.EncodeToString(g.key.pair.Public),
				Proof:   base64.RawURLEncoding.EncodeToString(proof),
				Spares:  true,
			}); err != nil {
				return err
			}
		case "ready":
			link.ready.Store(true)
			g.logger.Info("mobile.relay_connected", "relay", base, "host_id", g.HostID())
		case "open":
			withSlot(func() { g.dialRelayData(ctx, base, link.publicOnly, message.Conn, message.Ticket) })
		case "spare":
			// One spare at a time; a Relay asking for more is ignored.
			if !spareHeld.CompareAndSwap(false, true) {
				continue
			}
			withSlot(func() { g.holdRelaySpare(ctx, base, link.publicOnly, message.Conn, message.Ticket, &spareHeld) })
		case "error":
			return fmt.Errorf("relay refused the host: %s", message.Code)
		}
	}
}

func (g *Gateway) dialRelayData(ctx context.Context, base string, publicOnly bool, connID, ticket string) {
	wire := g.dialRelaySocket(ctx, base, publicOnly, connID, ticket)
	if wire == nil {
		return
	}
	g.serve(ctx, wire, "relay")
}

// holdRelaySpare dials a data socket before any phone needs it and waits,
// without a deadline, for the Relay to splice a phone onto it; the handshake
// clock starts with the phone's first message. The Relay pings it while idle.
func (g *Gateway) holdRelaySpare(ctx context.Context, base string, publicOnly bool, connID, ticket string, held *atomic.Bool) {
	wire := g.dialRelaySocket(ctx, base, publicOnly, connID, ticket)
	if wire == nil {
		held.Store(false)
		return
	}
	first, err := wire.Read(ctx)
	held.Store(false)
	if err != nil {
		wire.Close(websocket.CloseGoingAway, "")
		return
	}
	g.serve(ctx, &primedWire{wire: wire, first: first}, "relay")
}

func (g *Gateway) dialRelaySocket(ctx context.Context, base string, publicOnly bool, connID, ticket string) *wsWire {
	if connID == "" || ticket == "" || strings.ContainsAny(connID, "/?#") {
		return nil
	}
	endpoint, err := relayEndpoint(base, "/v1/host/data/"+url.PathEscape(connID)+"?ticket="+url.QueryEscape(ticket))
	if err != nil {
		return nil
	}
	dialer := relayDialer(publicOnly)
	conn, response, err := dialer.DialContext(ctx, endpoint, nil)
	if response != nil && response.Body != nil {
		_ = response.Body.Close()
	}
	if err != nil {
		g.logger.Warn("mobile.relay_data_dial_failed", "relay", base, "error", err)
		return nil
	}
	return newWSWire(conn)
}

// maxRelayDataSockets bounds the data sockets one control connection may have
// dialed or open at once, spares included.
const maxRelayDataSockets = 32

// errRelayAddress refuses a Relay that resolves to an address disallowed for
// its policy.
var errRelayAddress = errors.New("relay resolves to a disallowed address")

// sharedAddressSpace is RFC 6598's 100.64.0.0/10 (carrier NAT / Tailscale).
var sharedAddressSpace = &net.IPNet{IP: net.IPv4(100, 64, 0, 0).To4(), Mask: net.CIDRMask(10, 32)}

// relayDialer dials Relay nodes and checks the address actually dialed, after
// DNS, so a node URL cannot aim the computer at cloud metadata or a link-local
// device. When publicOnly is true (nodes added from a phone), loopback,
// private and shared address space targets are also refused on every dial so
// DNS rebinding cannot pivot into the computer's network.
func relayDialer(publicOnly bool) *websocket.Dialer {
	dialer := &net.Dialer{
		Timeout: handshakeTimeout,
		Control: func(_, address string, _ syscall.RawConn) error {
			return checkRelayDialAddress(address, publicOnly)
		},
	}
	return &websocket.Dialer{HandshakeTimeout: handshakeTimeout, NetDialContext: dialer.DialContext}
}

func checkRelayDialAddress(address string, publicOnly bool) error {
	host, _, err := net.SplitHostPort(address)
	if err != nil {
		return err
	}
	ip := net.ParseIP(host)
	if ip == nil || ip.IsUnspecified() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() ||
		ip.IsInterfaceLocalMulticast() || ip.IsMulticast() {
		return errRelayAddress
	}
	if publicOnly && (ip.IsLoopback() || ip.IsPrivate() || sharedAddressSpace.Contains(ip)) {
		return errRelayAddress
	}
	return nil
}

// primedWire hands out a message already read from the wire before reading
// on.
type primedWire struct {
	wire  *wsWire
	first []byte
}

func (p *primedWire) Read(ctx context.Context) ([]byte, error) {
	if first := p.first; first != nil {
		p.first = nil
		return first, nil
	}
	return p.wire.Read(ctx)
}

func (p *primedWire) Write(ctx context.Context, message []byte) error {
	return p.wire.Write(ctx, message)
}

func (p *primedWire) Close(code int, reason string) { p.wire.Close(code, reason) }
