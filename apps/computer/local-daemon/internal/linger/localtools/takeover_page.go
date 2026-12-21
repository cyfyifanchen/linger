package localtools

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"image/jpeg"
	"math"
	"net/url"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/gorilla/websocket"
)

var (
	errTakeoverPageLost = errors.New("the original browser page is unavailable")
	errTakeoverStale    = errors.New("refresh the browser page before sending input")
)

// Record Chrome's identities in the existing proxy without storing URLs, CDP
// payloads or opening another connection on the Agent's normal action path.
func (p *nativeCDPProxy) observeTarget(method string, data []byte) {
	var event struct {
		Params struct {
			SessionID  string
			TargetInfo struct{ Type, TargetID string }
		}
	}
	if json.Unmarshal(data, &event) != nil || event.Params.SessionID == "" {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if method == "Target.detachedFromTarget" {
		delete(p.pages, event.Params.SessionID)
	} else if t := event.Params.TargetInfo; t.Type == "page" && t.TargetID != "" {
		if p.pages == nil {
			p.pages = map[string]string{}
		}
		p.pages[event.Params.SessionID] = t.TargetID
	}
}

func (p *nativeCDPProxy) solePage() string {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.closed && !p.unknown && len(p.pages) == 1 {
		for _, id := range p.pages {
			return id
		}
	}
	return ""
}

type takeoverPage struct {
	mu                          sync.Mutex
	origin, targetID, sessionID string
	ws                          *websocket.Conn
	seq                         uint64
	release                     func()
	seen                        takeoverView
	viewportWidth               int
	desktopWidth, desktopHeight int
	measured                    takeoverView
	worldID                     int
	worldLoader                 string
	editor                      float64
	focus                       string
}

type takeoverView struct {
	loader, url                                    string
	layout, contentWidth                           float64
	ClientWidth, ClientHeight, PageX, PageY, Scale float64
}

func takeoverOrigin(raw string) string {
	u, err := url.Parse(raw)
	if err != nil || !webAddress(u) || u.Hostname() == "" {
		return ""
	}
	return u.Scheme + "://" + strings.ToLower(u.Host)
}

// The caller holds the desktop lane. Retain this Operation's browser call
// slot and the Agent's browser lane until the Human gives back control.
// A Chrome extension, an OS window or a URL alone cannot prove page identity.
func (op *operation) pinTakeoverPage(ctx context.Context, reportedURL string) (*takeoverPage, error) {
	origin := takeoverOrigin(reportedURL)
	if origin == "" || op.live {
		return nil, errTakeoverPageLost
	}
	releaseCalls, err := op.holdBrowserCalls(ctx)
	if err != nil {
		return nil, errTakeoverPageLost
	}
	_, releaseLane, err := op.manager.holdLane(ctx, browserLane(op.spec.AgentID))
	if err != nil {
		releaseCalls()
		return nil, errTakeoverPageLost
	}
	p := &takeoverPage{origin: origin, targetID: op.pages.targetID, release: func() {
		releaseLane()
		releaseCalls()
	}}
	success := false
	defer func() {
		if !success {
			p.close()
		}
	}()
	op.mu.Lock()
	// A task that also opened this site through the OS window tools
	// cannot identify which of the two pages raised the challenge.
	ambiguous := op.chromeSites[siteOf(origin)] || op.chromeBlocked == "rate_limited"
	unknown := op.browserUnknown != nil || op.unknown || op.closing || op.takeoverStopped
	op.mu.Unlock()
	observed, _ := op.pages.current()
	if ambiguous || unknown || op.userChromeSession != nil || op.nativeBrowser == nil || op.nativeProxy == nil ||
		p.targetID == "" || p.targetID != op.nativeProxy.solePage() || takeoverOrigin(observed) != origin ||
		op.browser == nil || op.browser.closed() || !op.nativeProxy.pause() {
		return nil, errTakeoverPageLost
	}
	journal, err := op.manager.namedJournal(browserLane(op.spec.AgentID))
	if err != nil || journal.blocked() || op.manager.journal.blocksFocus() {
		return nil, errTakeoverPageLost
	}
	select {
	case <-op.nativeBrowser.done:
		return nil, errTakeoverPageLost
	default:
	}
	// Stop Playwright's passive network and console observers before any
	// Human input. The independently owned browser and its page stay alive.
	if op.dropBrowserSession() != nil {
		return nil, errTakeoverPageLost
	}
	op.pages.forgetBeforeReturn()
	if err := p.connect(ctx, op.nativeBrowser); err != nil {
		return nil, err
	}
	var attached struct{ SessionID string }
	if p.call(ctx, "Target.attachToTarget", map[string]any{"targetId": p.targetID, "flatten": true}, &attached) != nil || attached.SessionID == "" {
		return nil, errTakeoverPageLost
	}
	p.sessionID = attached.SessionID
	if p.call(ctx, "Page.enable", map[string]bool{"enableFileChooserOpenedEvent": true}, nil) != nil ||
		p.call(ctx, "Performance.enable", nil, nil) != nil || p.validate(ctx) != nil {
		return nil, errTakeoverPageLost
	}
	op.pages.returnedID, op.pages.returnedOrigin = p.targetID, p.origin
	success = true
	return p, nil
}

func (p *takeoverPage) connect(ctx context.Context, browser *nativeBrowser) error {
	var err error
	p.ws, _, err = (&websocket.Dialer{HandshakeTimeout: 3 * time.Second}).DialContext(ctx, browser.webSocketEndpoint, nil) //nolint:bodyclose // WebSocket owns the upgraded connection
	if err != nil {
		return errTakeoverPageLost
	}
	p.ws.SetReadLimit(4 << 20)
	return p.checkTarget(ctx, false)
}

// Reconnecting Playwright must never start a replacement Chrome, pick a
// different tab or pass the Agent a snapshot from another site.
func (op *operation) originalBrowserAvailable(ctx context.Context) bool {
	if op.nativeBrowser == nil {
		return false
	}
	select {
	case <-op.nativeBrowser.done:
		return false
	default:
	}
	p := &takeoverPage{targetID: op.pages.returnedID, origin: op.pages.returnedOrigin}
	defer p.close()
	return p.connect(ctx, op.nativeBrowser) == nil
}

func (p *browserPages) forgetBeforeReturn() {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.refs, p.links, p.targetID = nil, nil, ""
	p.title, p.url = "", ""
}

func (op *operation) stopTakeoverResume() error {
	op.pages.forgetBeforeReturn()
	op.mu.Lock()
	op.takeoverStopped = true
	op.mu.Unlock()
	return errTakeoverPageLost
}

func (p *takeoverPage) close() {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.ws != nil {
		if p.viewportWidth != 0 {
			// Cancellation may have expired the request. Clear the override on
			// this same session before detaching, without opening another target.
			ctx, cancel := context.WithTimeout(context.Background(), time.Second)
			_ = p.clearViewport(ctx)
			cancel()
		}
		_ = p.ws.Close()
		p.ws = nil
	}
	if p.release != nil {
		p.release()
		p.release = nil
	}
}

// No raw protocol error crosses this boundary. Responses can include secret
// values, so only a closed set of commands and result fields are accepted.
func (p *takeoverPage) call(ctx context.Context, method string, params any, result any) error {
	if p.ws == nil || ctx.Err() != nil {
		return errTakeoverPageLost
	}
	deadline := time.Now().Add(3 * time.Second)
	if end, ok := ctx.Deadline(); ok && end.Before(deadline) {
		deadline = end
	}
	_ = p.ws.SetWriteDeadline(deadline)
	_ = p.ws.SetReadDeadline(deadline)
	p.seq++
	request := map[string]any{"id": p.seq, "method": method}
	if params != nil {
		request["params"] = params
	}
	session := ""
	if !strings.HasPrefix(method, "Target.") {
		session = p.sessionID
		request["sessionId"] = session
	}
	if p.ws.WriteJSON(request) != nil {
		return errTakeoverPageLost
	}
	for {
		var response struct {
			ID                uint64
			Method, SessionID string
			Result            json.RawMessage
			Error             json.RawMessage
			Params            struct {
				Frame   struct{ ParentID, URL string }
				FrameID string
			}
		}
		if p.ws.ReadJSON(&response) != nil || ctx.Err() != nil {
			return errTakeoverPageLost
		}
		if response.ID == 0 {
			switch response.Method {
			case "Target.detachedFromTarget", "Inspector.detached", "Page.javascriptDialogOpening", "Page.fileChooserOpened", "Page.windowOpen":
				return errTakeoverPageLost
			case "Page.frameNavigated":
				if f := response.Params.Frame; f.ParentID == "" && takeoverOrigin(f.URL) != p.origin {
					return errTakeoverPageLost
				}
			case "Page.navigatedWithinDocument":
				if response.Params.FrameID == p.targetID {
					p.focus = ""
				}
			}
			continue
		}
		if response.ID != p.seq || response.Error != nil || len(response.Result) == 0 || response.SessionID != session {
			return errTakeoverPageLost
		}
		if result != nil && json.Unmarshal(response.Result, result) != nil {
			return errTakeoverPageLost
		}
		return nil
	}
}

func (p *takeoverPage) checkTarget(ctx context.Context, attached bool) error {
	var list struct {
		TargetInfos []struct {
			Type, TargetID, URL string
			Attached            bool
		}
	}
	if p.call(ctx, "Target.getTargets", nil, &list) != nil {
		return errTakeoverPageLost
	}
	count := 0
	for _, tab := range list.TargetInfos {
		if tab.Type == "page" {
			if tab.TargetID != p.targetID || tab.Attached != attached || takeoverOrigin(tab.URL) != p.origin {
				return errTakeoverPageLost
			}
			count++
		}
	}
	if count != 1 {
		return errTakeoverPageLost
	}
	return nil
}

func (p *takeoverPage) view(ctx context.Context) (takeoverView, error) {
	var tree struct {
		FrameTree struct {
			Frame struct{ ID, LoaderID, URL, SecurityOrigin string }
		}
	}
	var metrics struct {
		CSSVisualViewport takeoverView
		CSSContentSize    struct{ Width float64 }
	}
	if p.checkTarget(ctx, true) != nil || p.call(ctx, "Page.getFrameTree", nil, &tree) != nil || p.call(ctx, "Page.getLayoutMetrics", nil, &metrics) != nil {
		return takeoverView{}, errTakeoverPageLost
	}
	f, v := tree.FrameTree.Frame, metrics.CSSVisualViewport
	if f.ID != p.targetID || f.LoaderID == "" || takeoverOrigin(f.URL) != p.origin || f.SecurityOrigin != p.origin ||
		v.ClientHeight <= 0 || v.ClientWidth <= 0 || v.Scale != 1 {
		return takeoverView{}, errTakeoverPageLost
	}
	// A page can move its controls without changing its URL or viewport.
	var perf struct {
		Metrics []struct {
			Name  string
			Value float64
		}
	}
	if p.call(ctx, "Performance.getMetrics", nil, &perf) != nil {
		return takeoverView{}, errTakeoverPageLost
	}
	for _, metric := range perf.Metrics {
		if metric.Name == "LayoutCount" {
			v.loader, v.url, v.layout = f.LoaderID, f.URL, metric.Value
			v.contentWidth = metrics.CSSContentSize.Width
			return v, nil
		}
	}
	return takeoverView{}, errTakeoverPageLost
}

const phoneViewportWidth = 430

// Resize only the claimed tab. Keep desktop layout rules, user agent, cookies
// and input model intact. The override belongs to this CDP session, so clearing
// it follows the actual window even if the owner resized it while connected.
func (p *takeoverPage) setPhoneViewport(ctx context.Context) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	v, err := p.view(ctx)
	if err != nil || p.viewportWidth != 0 {
		return err
	}
	p.desktopWidth, p.desktopHeight = int(v.ClientWidth), int(v.ClientHeight)
	v, err = p.resizeViewport(ctx, v, phoneViewportWidth, 680)
	// Background tabs otherwise suppress blur events. Emulate document
	// focus for this session without activating a window on the desktop.
	if err == nil {
		err = p.call(ctx, "Emulation.setFocusEmulationEnabled", map[string]bool{"enabled": true}, nil)
	}
	if err == nil {
		_, err = p.fitDesktop(ctx, v)
	}
	return err
}

func (p *takeoverPage) resizeViewport(ctx context.Context, before takeoverView, width, height int) (takeoverView, error) {
	p.seen = takeoverView{}
	// A lost reply may mean the resize took effect. close must undo it too.
	p.viewportWidth = width
	// A phone-width desktop viewport at 1x blurs small type on Retina screens.
	scale := 1
	if width == phoneViewportWidth {
		scale = 2
	}
	if err := p.call(ctx, "Emulation.setDeviceMetricsOverride", map[string]any{
		"width": width, "height": height, "mobile": false, "deviceScaleFactor": scale,
	}, nil); err != nil {
		return takeoverView{}, err
	}
	after, err := p.view(ctx)
	if err != nil || after.loader != before.loader || after.url != before.url {
		return takeoverView{}, errTakeoverPageLost
	}
	return after, nil
}

// Desktop pages may impose a minimum width only after the login dialog
// appears. Grow at most once per claim so responsive breakpoints do not loop.
func (p *takeoverPage) fitDesktop(ctx context.Context, v takeoverView) (takeoverView, error) {
	if p.viewportWidth != phoneViewportWidth || v == p.measured {
		return v, nil
	}
	required := v.contentWidth
	if required <= v.ClientWidth+2 {
		var err error
		required, err = p.dialogWidth(ctx, v.loader)
		if err != nil {
			return takeoverView{}, err
		}
		if required <= v.ClientWidth+2 {
			p.measured = v
			return v, nil
		}
	}
	width := int(math.Ceil(min(1600, max(1024, required+20))))
	// Avoid a gray strip beside wide dialogs in the desktop window.
	if p.desktopWidth >= width && p.desktopWidth <= 1920 && p.desktopHeight > 0 && p.desktopHeight <= 1600 {
		return p.resizeViewport(ctx, v, p.desktopWidth, p.desktopHeight)
	}
	return p.resizeViewport(ctx, v, width, 1024)
}

// Fixed dialogs can be wider than the page without increasing its scroll
// width. Measure in a separate world with unmodified DOM APIs. Only a number
// comes back; no form values, page text or client-provided code cross CDP.
func (p *takeoverPage) dialogWidth(ctx context.Context, loader string) (float64, error) {
	const measure = `(() => {
		const controls = document.querySelectorAll('dialog[open],[role="dialog"],[role="alertdialog"],[aria-modal="true"],form,input,canvas');
		let width = 0;
		for (let i=0; i<Math.min(controls.length,64); i++) {
			let node=controls[i];
			for (let level=0; node && node!==document.body && level<6; level++,node=node.parentElement) {
				const r=node.getBoundingClientRect();
				if (!r.width || !r.height || r.right<=0 || r.left>=innerWidth || r.bottom<=0 || r.top>=innerHeight) continue;
				if (r.left < -2 || r.right > innerWidth+2) width=Math.max(width,r.width,r.right,innerWidth-r.left);
			}
		}
		return width;
	})()`
	return p.measure(ctx, loader, measure, 1024)
}

// The isolated world keeps DOM identity local to the document. An editor
// that blurs and regains focus between frames starts a fresh generation.
// No selector, value, DOM ID or generation number goes to the phone.
func (p *takeoverPage) currentFocus(ctx context.Context, loader string) (string, error) {
	const focusedEditor = `(() => {
		const state = globalThis[Symbol.for("linger-editor")] ??= {generation: 0};
		let node = document.hasFocus() ? document.activeElement : null;
		for (let depth = 0; node && depth < 12; depth++) {
			const child = node.shadowRoot?.activeElement ??
				(node.localName === "iframe" ? node.contentDocument?.activeElement : null);
			if (!child) break;
			node = child;
		}
		const editable = node && (node.localName === "input" || node.localName === "textarea"
			? !node.readOnly && !node.matches(":disabled") &&
				["text","search","tel","url","email","password","number","textarea"].includes(node.type)
			: node.isContentEditable);
		if (!editable) {
			state.node = null;
			return 0;
		}
		if (state.node !== node) {
			state.node = node;
			state.generation++;
			node.addEventListener("blur", () => { state.node = null; }, {once: true});
		}
		return state.generation;
	})()`
	editor, err := p.measure(ctx, loader, focusedEditor, 0)
	if err != nil {
		return "", err
	}
	if editor == 0 {
		p.focus = ""
	} else if p.focus == "" || p.editor != editor {
		p.focus = rand.Text()
	}
	p.editor = editor
	return p.focus, nil
}

func (p *takeoverPage) measure(ctx context.Context, loader, expression string, fallback float64) (float64, error) {
	if p.worldLoader != loader || p.worldID == 0 {
		var world struct{ ExecutionContextID int }
		if p.call(ctx, "Page.createIsolatedWorld", map[string]any{
			"frameId": p.targetID, "worldName": "linger-viewport",
		}, &world) != nil || world.ExecutionContextID <= 0 {
			return 0, errTakeoverPageLost
		}
		p.worldID, p.worldLoader, p.focus = world.ExecutionContextID, loader, ""
	}
	var response struct {
		Result struct {
			Type  string
			Value float64
		}
	}
	if p.call(ctx, "Runtime.evaluate", map[string]any{
		"expression": expression, "contextId": p.worldID, "returnByValue": true,
		"silent": true, "timeout": 250, "allowUnsafeEvalBlockedByCSP": false,
	}, &response) != nil {
		return 0, errTakeoverPageLost
	}
	if response.Result.Type != "number" {
		return fallback, nil
	}
	return response.Result.Value, nil
}

func (p *takeoverPage) clearViewport(ctx context.Context) error {
	p.seen, p.measured = takeoverView{}, takeoverView{}
	p.focus = ""
	if p.viewportWidth == 0 {
		return nil
	}
	if err := p.call(ctx, "Emulation.clearDeviceMetricsOverride", nil, nil); err != nil {
		return err
	}
	if err := p.call(ctx, "Emulation.setFocusEmulationEnabled", map[string]bool{"enabled": false}, nil); err != nil {
		return err
	}
	p.viewportWidth = 0
	return nil
}

func (p *takeoverPage) restoreViewport(ctx context.Context) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if err := p.clearViewport(ctx); err != nil {
		return err
	}
	_, err := p.view(ctx)
	return err
}

func (p *takeoverPage) validate(ctx context.Context) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	_, err := p.view(ctx)
	return err
}

func (p *takeoverPage) frame(ctx context.Context) (takeoverFrame, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.seen = takeoverView{}
	v, err := p.view(ctx)
	if err != nil {
		return takeoverFrame{}, err
	}
	v, err = p.fitDesktop(ctx, v)
	if err != nil {
		return takeoverFrame{}, err
	}
	focus, err := p.currentFocus(ctx, v.loader)
	if err != nil {
		return takeoverFrame{}, err
	}
	var shot struct{ Data []byte }
	params := map[string]any{"format": "jpeg", "quality": 84, "fromSurface": true, "captureBeyondViewport": false}
	if p.call(ctx, "Page.captureScreenshot", params, &shot) != nil || len(shot.Data) > 2<<20 {
		return takeoverFrame{}, errTakeoverPageLost
	}
	dim, err := jpeg.DecodeConfig(bytes.NewReader(shot.Data))
	if err != nil || dim.Width < 1 || dim.Height < 1 || dim.Width > 8192 || dim.Height > 8192 {
		return takeoverFrame{}, errTakeoverPageLost
	}
	after, err := p.view(ctx)
	if err != nil {
		return takeoverFrame{}, err
	}
	// Keep the original layout count in seen so a moving target can never
	// receive a coordinate gesture based on this image.
	if v != after && (focus == "" || !v.sameViewport(after)) {
		return takeoverFrame{}, errTakeoverStale
	}
	current, err := p.currentFocus(ctx, v.loader)
	if err != nil {
		return takeoverFrame{}, err
	}
	if current != focus {
		return takeoverFrame{}, errTakeoverStale
	}
	p.seen = v
	return takeoverFrame{Image: shot.Data, Width: dim.Width, Height: dim.Height, Focus: focus}, nil
}

// A background reflow cannot retarget a key. The document, viewport
// and exact editor generation must still match at dispatch.
func (v takeoverView) sameViewport(other takeoverView) bool {
	v.layout = other.layout
	return v == other
}

func (p *takeoverPage) input(ctx context.Context, action string, x, y, toX, toY float64, text string) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	seen, focus := p.seen, p.focus
	p.seen = takeoverView{}
	v, err := p.view(ctx)
	if err != nil {
		return err
	}
	keyInput := action == "text" || action == "backspace" || action == "enter"
	if v != seen && (!keyInput || !v.sameViewport(seen)) {
		return errTakeoverStale
	}
	if keyInput {
		current, err := p.currentFocus(ctx, v.loader)
		if err != nil {
			return err
		}
		if focus == "" || current != focus {
			return errTakeoverStale
		}
	}
	for _, n := range []float64{x, y, toX, toY} {
		if n < 0 || n > 1 || math.IsNaN(n) {
			return errTakeoverStale
		}
	}
	x, y = x*(v.ClientWidth-1), y*(v.ClientHeight-1)
	toX, toY = toX*(v.ClientWidth-1), toY*(v.ClientHeight-1)
	switch action {
	case "text":
		if text == "" || len(text) > 1024 || !utf8.ValidString(text) || strings.ContainsAny(text, "\x00\r\n") {
			return errTakeoverStale
		}
		return p.call(ctx, "Input.insertText", map[string]any{"text": text}, nil)
	case "enter", "backspace":
		key, code := "Enter", 13
		if action == "backspace" {
			key, code = "Backspace", 8
		}
		params := map[string]any{"type": "keyDown", "key": key, "code": key, "windowsVirtualKeyCode": code}
		if action == "enter" {
			params["text"] = "\r"
		}
		if p.call(ctx, "Input.dispatchKeyEvent", params, nil) != nil {
			return errTakeoverPageLost
		}
		delete(params, "text")
		params["type"] = "keyUp"
		cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), time.Second)
		defer cancel()
		return p.call(cleanup, "Input.dispatchKeyEvent", params, nil)
	case "scroll":
		return p.call(ctx, "Input.dispatchMouseEvent", map[string]any{"type": "mouseWheel", "x": x, "y": y, "deltaX": x - toX, "deltaY": y - toY}, nil)
	case "tap", "drag":
		mouse := func(work context.Context, kind string, px, py float64, buttons int) error {
			return p.call(work, "Input.dispatchMouseEvent", map[string]any{"type": kind, "x": px, "y": py, "button": "left", "buttons": buttons, "clickCount": 1}, nil)
		}
		if mouse(ctx, "mousePressed", x, y, 1) != nil {
			return errTakeoverPageLost
		}
		lastX, lastY := x, y
		if action == "drag" {
			for i := 1; i <= 12; i++ {
				px, py := x+(toX-x)*float64(i)/12, y+(toY-y)*float64(i)/12
				if mouse(ctx, "mouseMoved", px, py, 1) != nil {
					// Never replay a move. Release only on the same verified document.
					cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), time.Second)
					defer cancel()
					if current, err := p.view(cleanup); err == nil && current.sameViewport(v) {
						_ = mouse(cleanup, "mouseReleased", lastX, lastY, 0)
					}
					return errTakeoverPageLost
				}
				lastX, lastY = px, py
			}
		}
		cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), time.Second)
		defer cancel()
		return mouse(cleanup, "mouseReleased", lastX, lastY, 0)
	default:
		return errTakeoverStale
	}
}
