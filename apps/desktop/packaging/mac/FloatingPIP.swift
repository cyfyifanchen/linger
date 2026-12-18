import AVFoundation
import AppKit
import ApplicationServices
import CoreGraphics
import CoreMedia
import Foundation
import QuartzCore

// macOS floating Picture-in-Picture (PiP) virtual-screen preview stack for
// active Linger Computer Use tasks. Compiled alongside linger-window-share.swift.
//
// 1 CUA task = 1 clean buttonless preview card (following that task's active
// window). Multiple concurrent CUA tasks stack into one compact card deck in
// the corner: hover a back card to peek its title, click a back card to bring
// it to the front of the deck, click the front card's preview to focus the
// controlled app window, and drag the front header to move the whole stack.

@available(macOS 14.0, *)
struct WatchedWindowMeta {
    let taskID: String
    let windowID: UInt32
    let token: UUID
    var pid: Int
    var appName: String
    var bundleID: String
    var aspectRatio: CGFloat

    init(
        taskID: String = "default",
        windowID: UInt32,
        token: UUID,
        pid: Int,
        appName: String,
        bundleID: String,
        aspectRatio: CGFloat
    ) {
        let trimmed = taskID.trimmingCharacters(in: .whitespacesAndNewlines)
        self.taskID = trimmed.isEmpty ? "default" : trimmed
        self.windowID = windowID
        self.token = token
        self.pid = pid
        self.appName = appName
        self.bundleID = bundleID
        self.aspectRatio = aspectRatio
    }
}

@available(macOS 14.0, *)
final class FloatingPIPPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

@available(macOS 14.0, *)
final class PIPPreviewCanvasView: NSView {
    let displayLayer = AVSampleBufferDisplayLayer()
    private let rippleLayer = CAShapeLayer()
    private let dotLayer = CAShapeLayer()
    var onClickCanvas: (() -> Void)?
    var videoAspectRatio: CGFloat = 16.0 / 10.0

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.backgroundColor = NSColor(calibratedWhite: 0.08, alpha: 0.92).cgColor
        layer?.cornerRadius = 8
        layer?.masksToBounds = true

        displayLayer.videoGravity = .resizeAspect
        displayLayer.backgroundColor = NSColor.clear.cgColor
        layer?.addSublayer(displayLayer)

        rippleLayer.fillColor = NSColor.clear.cgColor
        rippleLayer.strokeColor = NSColor.systemPurple.withAlphaComponent(0.95).cgColor
        rippleLayer.lineWidth = 2.5
        rippleLayer.opacity = 0
        layer?.addSublayer(rippleLayer)

        dotLayer.fillColor = NSColor.systemPurple.cgColor
        dotLayer.strokeColor = NSColor.white.cgColor
        dotLayer.lineWidth = 1.5
        dotLayer.opacity = 0
        layer?.addSublayer(dotLayer)
    }

    required init?(coder: NSCoder) {
        nil
    }

    override func layout() {
        super.layout()
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        displayLayer.frame = bounds
        CATransaction.commit()
    }

    override func mouseDown(with event: NSEvent) {
        onClickCanvas?()
    }

    func showRipple(nx: CGFloat, ny: CGFloat) {
        let clampedX = max(0.0, min(1.0, nx))
        let clampedY = max(0.0, min(1.0, ny))
        let rect = fittedVideoRect()
        // Normalized input coordinates are top-left origin; CoreAnimation layer is bottom-left.
        let px = rect.origin.x + clampedX * rect.width
        let py = rect.origin.y + (1.0 - clampedY) * rect.height

        CATransaction.begin()
        CATransaction.setDisableActions(true)
        dotLayer.path = CGPath(ellipseIn: CGRect(x: px - 4, y: py - 4, width: 8, height: 8), transform: nil)
        dotLayer.opacity = 1
        rippleLayer.position = CGPoint(x: px, y: py)
        rippleLayer.bounds = CGRect(x: -18, y: -18, width: 36, height: 36)
        rippleLayer.path = CGPath(ellipseIn: CGRect(x: -16, y: -16, width: 32, height: 32), transform: nil)
        rippleLayer.opacity = 1
        CATransaction.commit()

        let scale = CABasicAnimation(keyPath: "transform.scale")
        scale.fromValue = 0.25
        scale.toValue = 1.35
        scale.duration = 0.45

        let fade = CABasicAnimation(keyPath: "opacity")
        fade.fromValue = 0.95
        fade.toValue = 0.0
        fade.duration = 0.45

        let group = CAAnimationGroup()
        group.animations = [scale, fade]
        group.duration = 0.45
        group.isRemovedOnCompletion = true
        rippleLayer.removeAllAnimations()
        rippleLayer.add(group, forKey: "pipRipple")
        rippleLayer.opacity = 0

        let dotFade = CABasicAnimation(keyPath: "opacity")
        dotFade.fromValue = 1.0
        dotFade.toValue = 0.0
        dotFade.beginTime = CACurrentMediaTime() + 0.55
        dotFade.duration = 0.35
        dotFade.fillMode = .forwards
        dotFade.isRemovedOnCompletion = false
        dotLayer.removeAllAnimations()
        dotLayer.add(dotFade, forKey: "pipDotFade")
    }

    private func fittedVideoRect() -> CGRect {
        let b = bounds
        guard b.width > 1, b.height > 1 else { return b }
        let ratio = videoAspectRatio > 0.1 ? videoAspectRatio : (16.0 / 10.0)
        let viewRatio = b.width / b.height
        if viewRatio > ratio {
            let h = b.height
            let w = h * ratio
            return CGRect(x: (b.width - w) * 0.5, y: 0, width: w, height: h)
        }
        let w = b.width
        let h = w / ratio
        return CGRect(x: 0, y: (b.height - h) * 0.5, width: w, height: h)
    }
}

@available(macOS 14.0, *)
final class PIPCardView: NSView {
    let taskID: String
    let effectView: NSVisualEffectView
    let titleLabel: NSTextField
    let canvasView: PIPPreviewCanvasView
    private let dimOverlayLayer = CALayer()
    private let activityGlowLayer = CALayer()

    var isFrontCard: Bool = true
    var stackZOrder: Int = 0
    var onActivateWindow: ((String) -> Void)?
    var onPromoteRequested: ((String) -> Void)?

    init(taskID: String, frame frameRect: NSRect) {
        self.taskID = taskID
        self.effectView = NSVisualEffectView(frame: NSRect(origin: .zero, size: frameRect.size))
        self.titleLabel = NSTextField(labelWithString: "Linger Live")
        self.canvasView = PIPPreviewCanvasView(frame: .zero)
        super.init(frame: frameRect)

        wantsLayer = true
        layer?.masksToBounds = false
        layer?.shadowColor = NSColor.black.cgColor
        layer?.shadowOpacity = 0.36
        layer?.shadowRadius = 10
        layer?.shadowOffset = CGSize(width: 0, height: -4)

        effectView.translatesAutoresizingMaskIntoConstraints = false
        effectView.blendingMode = .behindWindow
        effectView.material = .hudWindow
        effectView.state = .active
        effectView.wantsLayer = true
        effectView.layer?.cornerRadius = 12
        effectView.layer?.masksToBounds = true
        effectView.layer?.borderWidth = 1
        effectView.layer?.borderColor = NSColor.white.withAlphaComponent(0.16).cgColor

        titleLabel.font = NSFont.systemFont(ofSize: 11, weight: .semibold)
        titleLabel.textColor = .labelColor
        titleLabel.lineBreakMode = .byTruncatingTail
        titleLabel.translatesAutoresizingMaskIntoConstraints = false

        canvasView.translatesAutoresizingMaskIntoConstraints = false
        canvasView.onClickCanvas = { [weak self] in
            guard let self else { return }
            if self.isFrontCard {
                self.onActivateWindow?(self.taskID)
            } else {
                self.onPromoteRequested?(self.taskID)
            }
        }

        effectView.addSubview(titleLabel)
        effectView.addSubview(canvasView)
        addSubview(effectView)

        NSLayoutConstraint.activate([
            effectView.topAnchor.constraint(equalTo: topAnchor),
            effectView.leadingAnchor.constraint(equalTo: leadingAnchor),
            effectView.trailingAnchor.constraint(equalTo: trailingAnchor),
            effectView.bottomAnchor.constraint(equalTo: bottomAnchor),

            titleLabel.topAnchor.constraint(equalTo: effectView.topAnchor, constant: 5),
            titleLabel.leadingAnchor.constraint(equalTo: effectView.leadingAnchor, constant: 10),
            titleLabel.trailingAnchor.constraint(equalTo: effectView.trailingAnchor, constant: -10),
            titleLabel.heightAnchor.constraint(equalToConstant: 16),

            canvasView.topAnchor.constraint(equalTo: titleLabel.bottomAnchor, constant: 5),
            canvasView.leadingAnchor.constraint(equalTo: effectView.leadingAnchor, constant: 6),
            canvasView.trailingAnchor.constraint(equalTo: effectView.trailingAnchor, constant: -6),
            canvasView.bottomAnchor.constraint(equalTo: effectView.bottomAnchor, constant: -6),
        ])

        dimOverlayLayer.backgroundColor = NSColor.black.cgColor
        dimOverlayLayer.opacity = 0
        effectView.layer?.addSublayer(dimOverlayLayer)

        activityGlowLayer.backgroundColor = NSColor.systemPurple.withAlphaComponent(0.85).cgColor
        activityGlowLayer.opacity = 0
        effectView.layer?.addSublayer(activityGlowLayer)
    }

    required init?(coder: NSCoder) {
        nil
    }

    override func layout() {
        super.layout()
        if effectView.frame != bounds {
            effectView.frame = bounds
        }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        dimOverlayLayer.frame = effectView.bounds
        activityGlowLayer.frame = CGRect(x: 12, y: effectView.bounds.height - 2.5, width: max(0, effectView.bounds.width - 24), height: 2.5)
        activityGlowLayer.cornerRadius = 1.25
        CATransaction.commit()
    }

    override func mouseDown(with event: NSEvent) {
        if !isFrontCard {
            onPromoteRequested?(taskID)
            return
        }
        super.mouseDown(with: event)
    }

    func applyStackDepth(_ depth: Int, hovered: Bool) {
        isFrontCard = (depth == 0)
        let borderAlpha: CGFloat
        let dimOpacity: Float
        switch depth {
        case 0:
            borderAlpha = 0.18
            dimOpacity = 0.0
        case 1:
            borderAlpha = hovered ? 0.28 : 0.14
            dimOpacity = hovered ? 0.08 : 0.22
        default:
            borderAlpha = hovered ? 0.26 : 0.11
            dimOpacity = hovered ? 0.12 : 0.36
        }
        effectView.layer?.borderColor = NSColor.white.withAlphaComponent(borderAlpha).cgColor
        dimOverlayLayer.opacity = dimOpacity
        titleLabel.textColor = (depth == 0 || hovered) ? .labelColor : .secondaryLabelColor
    }

    func flashActivityPulse() {
        let pulse = CAKeyframeAnimation(keyPath: "opacity")
        pulse.values = [0.0, 0.95, 0.0]
        pulse.keyTimes = [0.0, 0.25, 1.0]
        pulse.duration = 0.9
        pulse.isRemovedOnCompletion = true
        activityGlowLayer.removeAllAnimations()
        activityGlowLayer.add(pulse, forKey: "pipBackPulse")
    }
}

@available(macOS 14.0, *)
final class PIPStackContainerView: NSView {
    private var trackingArea: NSTrackingArea?
    var onHoveredBackTaskChanged: ((String?) -> Void)?

    override func hitTest(_ point: NSPoint) -> NSView? {
        let localPoint = convert(point, from: superview)
        for subview in subviews.reversed() where !subview.isHidden {
            if let hit = subview.hitTest(localPoint) {
                return hit
            }
        }
        return nil
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let trackingArea {
            removeTrackingArea(trackingArea)
        }
        let area = NSTrackingArea(
            rect: bounds,
            options: [.mouseEnteredAndExited, .mouseMoved, .activeAlways, .inVisibleRect],
            owner: self,
            userInfo: nil
        )
        addTrackingArea(area)
        trackingArea = area
    }

    override func mouseEntered(with event: NSEvent) {
        updateHover(atWindowPoint: event.locationInWindow)
    }

    override func mouseMoved(with event: NSEvent) {
        updateHover(atWindowPoint: event.locationInWindow)
    }

    override func mouseExited(with event: NSEvent) {
        onHoveredBackTaskChanged?(nil)
    }

    func topmostCard(at localPoint: NSPoint) -> PIPCardView? {
        for subview in subviews.reversed() where !subview.isHidden {
            if let card = subview as? PIPCardView, card.frame.contains(localPoint) {
                return card
            }
        }
        return nil
    }

    func updateHover(atWindowPoint windowPoint: NSPoint) {
        let localPoint = convert(windowPoint, from: nil)
        if let card = topmostCard(at: localPoint), !card.isFrontCard {
            onHoveredBackTaskChanged?(card.taskID)
        } else {
            onHoveredBackTaskChanged?(nil)
        }
    }
}

@available(macOS 14.0, *)
private struct TaskCardState {
    let taskID: String
    var windows: [WatchedWindowMeta]
    var activeWindowID: UInt32

    var activeMeta: WatchedWindowMeta? {
        windows.first(where: { $0.windowID == activeWindowID }) ?? windows.last
    }
}

@available(macOS 14.0, *)
final class FloatingPIPController: NSObject {
    private let baseCardSize = NSSize(width: 320, height: 210)
    private let edgeMargin: CGFloat = 18
    private let shadowHorizontalMargin: CGFloat = 10
    private let shadowBottomMargin: CGFloat = 8
    private let shadowTopMargin: CGFloat = 8
    private let stackPeekStep: CGFloat = 24
    private let hoverPeekBoost: CGFloat = 12
    private let maxVisibleCards = 3
    private let manualPinDuration: CFTimeInterval = 8.0

    private var panel: FloatingPIPPanel?
    private var containerView: PIPStackContainerView?
    private var cardViews: [String: PIPCardView] = [:]

    private var tasks: [String: TaskCardState] = [:]
    private var taskOrder: [String] = [] // front-to-back; taskOrder[0] is frontmost card
    private var cancelledTokens: Set<UUID> = []
    private var hoveredBackTaskID: String?
    private var manualSelectionUntil: CFTimeInterval = 0
    private var isVisibleOverride = true
    private var cornerIndex = 3 // 0: topLeft, 1: topRight, 2: bottomLeft, 3: bottomRight
    private var hasPositionedPanel = false
    private var workspaceObserver: NSObjectProtocol?

    var onFrameRatesChanged: ((UInt32, Bool) -> Void)?
    var onStopRequested: ((UInt32, Int, String) -> Void)?

    override init() {
        super.init()
        workspaceObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didActivateApplicationNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.layoutStack(animated: false)
        }
    }

    deinit {
        if let obs = workspaceObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(obs)
        }
    }

    func activeSelectedWindowID() -> UInt32 {
        guard let tid = visibleTaskOrder().first, let meta = tasks[tid]?.activeMeta else {
            return 0
        }
        return meta.windowID
    }

    func activeTaskID() -> String? {
        visibleTaskOrder().first
    }

    func visibleTaskCount() -> Int {
        visibleTaskOrder().count
    }

    func enqueueSampleBuffer(windowID: UInt32, sampleBuffer: CMSampleBuffer) {
        DispatchQueue.main.async { [weak self] in
            guard let self, self.isVisibleOverride else { return }
            let shown = Array(self.visibleTaskOrder().prefix(self.maxVisibleCards))
            for tid in shown {
                guard self.tasks[tid]?.activeWindowID == windowID,
                      let card = self.cardViews[tid] else {
                    continue
                }
                let renderer = card.canvasView.displayLayer.sampleBufferRenderer
                if renderer.status == .failed {
                    renderer.flush()
                }
                renderer.enqueue(sampleBuffer)
            }
        }
    }

    func upsertWindow(_ meta: WatchedWindowMeta) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            if self.cancelledTokens.contains(meta.token) {
                return
            }
            let tid = meta.taskID
            let previousWindowID = self.tasks[tid]?.activeWindowID ?? 0
            if var existingTask = self.tasks[tid] {
                if let idx = existingTask.windows.firstIndex(where: { $0.windowID == meta.windowID }) {
                    existingTask.windows.remove(at: idx)
                }
                existingTask.windows.append(meta)
                existingTask.activeWindowID = meta.windowID
                self.tasks[tid] = existingTask
            } else {
                self.tasks[tid] = TaskCardState(
                    taskID: tid,
                    windows: [meta],
                    activeWindowID: meta.windowID
                )
            }

            if !self.taskOrder.contains(tid) {
                if CACurrentMediaTime() >= self.manualSelectionUntil || self.taskOrder.isEmpty {
                    self.taskOrder.insert(tid, at: 0)
                } else {
                    self.taskOrder.append(tid)
                }
            }

            self.ensurePanel()
            let card = self.ensureCardView(for: tid)
            if previousWindowID != 0 && previousWindowID != meta.windowID {
                card.canvasView.displayLayer.sampleBufferRenderer.flush(removingDisplayedImage: true, completionHandler: nil)
            }
            card.canvasView.videoAspectRatio = meta.aspectRatio
            let labelName = meta.appName.isEmpty ? "Linger Live" : meta.appName
            card.titleLabel.stringValue = labelName
            self.layoutStack(animated: self.taskOrder.count > 1)
        }
    }

    func removeTask(_ taskID: String) {
        let trimmed = taskID.trimmingCharacters(in: .whitespacesAndNewlines)
        let tid = trimmed.isEmpty ? "default" : trimmed
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.tasks.removeValue(forKey: tid)
            self.taskOrder.removeAll { $0 == tid }
            if self.hoveredBackTaskID == tid {
                self.hoveredBackTaskID = nil
            }
            if let card = self.cardViews.removeValue(forKey: tid) {
                card.canvasView.displayLayer.sampleBufferRenderer.flush(removingDisplayedImage: true, completionHandler: nil)
                card.removeFromSuperview()
            }
            self.layoutStack(animated: !self.taskOrder.isEmpty)
        }
    }

    func removeWindow(windowID: UInt32, token: UUID? = nil) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            if let token {
                if self.cancelledTokens.count > 128 {
                    self.cancelledTokens.removeAll()
                }
                self.cancelledTokens.insert(token)
            }
            var emptiedTasks: [String] = []
            for tid in self.taskOrder {
                guard var state = self.tasks[tid] else { continue }
                let hadWindow = state.windows.contains(where: { $0.windowID == windowID })
                guard hadWindow else { continue }
                state.windows.removeAll { $0.windowID == windowID }
                if state.windows.isEmpty {
                    emptiedTasks.append(tid)
                } else {
                    if state.activeWindowID == windowID {
                        state.activeWindowID = state.windows.last?.windowID ?? 0
                        if let card = self.cardViews[tid] {
                            card.canvasView.displayLayer.sampleBufferRenderer.flush(removingDisplayedImage: true, completionHandler: nil)
                            if let nextMeta = state.activeMeta {
                                card.canvasView.videoAspectRatio = nextMeta.aspectRatio
                                card.titleLabel.stringValue = nextMeta.appName.isEmpty ? "Linger Live" : nextMeta.appName
                            }
                        }
                    }
                    self.tasks[tid] = state
                }
            }
            for tid in emptiedTasks {
                self.tasks.removeValue(forKey: tid)
                self.taskOrder.removeAll { $0 == tid }
                if self.hoveredBackTaskID == tid {
                    self.hoveredBackTaskID = nil
                }
                if let card = self.cardViews.removeValue(forKey: tid) {
                    card.canvasView.displayLayer.sampleBufferRenderer.flush(removingDisplayedImage: true, completionHandler: nil)
                    card.removeFromSuperview()
                }
            }
            self.layoutStack(animated: !self.taskOrder.isEmpty)
        }
    }

    func removeAll(tokens: [UUID] = []) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            for token in tokens {
                if self.cancelledTokens.count > 128 {
                    self.cancelledTokens.removeAll()
                }
                self.cancelledTokens.insert(token)
            }
            self.tasks.removeAll()
            self.taskOrder.removeAll()
            self.hoveredBackTaskID = nil
            for (_, card) in self.cardViews {
                card.canvasView.displayLayer.sampleBufferRenderer.flush(removingDisplayedImage: true, completionHandler: nil)
                card.removeFromSuperview()
            }
            self.cardViews.removeAll()
            self.hidePanel()
            self.onFrameRatesChanged?(0, false)
        }
    }

    func setExternalPaused(_ paused: Bool) {
        _ = paused
    }

    func setVisible(_ visible: Bool) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.isVisibleOverride = visible
            self.layoutStack(animated: false)
        }
    }

    func promoteTask(_ taskID: String, userInitiated: Bool = true) {
        DispatchQueue.main.async { [weak self] in
            guard let self, self.tasks[taskID] != nil else { return }
            self.taskOrder.removeAll { $0 == taskID }
            self.taskOrder.insert(taskID, at: 0)
            self.hoveredBackTaskID = nil
            if userInitiated {
                self.manualSelectionUntil = CACurrentMediaTime() + self.manualPinDuration
            }
            self.layoutStack(animated: true)
        }
    }

    func setHoveredBackTask(_ taskID: String?) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            if self.hoveredBackTaskID == taskID {
                return
            }
            self.hoveredBackTaskID = taskID
            self.layoutStack(animated: true)
        }
    }

    func handleActivity(taskID: String = "", windowID: UInt32, nx: CGFloat, ny: CGFloat, screenPoint: CGPoint?) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            let trimmed = taskID.trimmingCharacters(in: .whitespacesAndNewlines)
            let resolvedTaskID: String?
            if !trimmed.isEmpty, self.tasks[trimmed] != nil {
                resolvedTaskID = trimmed
            } else {
                resolvedTaskID = self.taskOrder.first(where: { tid in
                    self.tasks[tid]?.windows.contains(where: { $0.windowID == windowID }) == true
                })
            }
            if let tid = resolvedTaskID, var state = self.tasks[tid] {
                var windowSwitched = false
                if state.windows.contains(where: { $0.windowID == windowID }), state.activeWindowID != windowID {
                    state.activeWindowID = windowID
                    self.tasks[tid] = state
                    windowSwitched = true
                    if let card = self.cardViews[tid] {
                        card.canvasView.displayLayer.sampleBufferRenderer.flush(removingDisplayedImage: true, completionHandler: nil)
                        if let meta = state.activeMeta {
                            card.canvasView.videoAspectRatio = meta.aspectRatio
                            card.titleLabel.stringValue = meta.appName.isEmpty ? "Linger Live" : meta.appName
                        }
                    }
                }
                let visible = self.visibleTaskOrder()
                let isFront = visible.first == tid
                if !isFront {
                    if CACurrentMediaTime() >= self.manualSelectionUntil {
                        self.taskOrder.removeAll { $0 == tid }
                        self.taskOrder.insert(tid, at: 0)
                        self.hoveredBackTaskID = nil
                        self.layoutStack(animated: true)
                    } else {
                        if windowSwitched {
                            self.layoutStack(animated: false)
                        }
                        if visible.prefix(self.maxVisibleCards).contains(tid) {
                            self.cardViews[tid]?.flashActivityPulse()
                        }
                    }
                } else if windowSwitched {
                    self.layoutStack(animated: false)
                }
                if let cgPoint = screenPoint {
                    self.dodgeIfOccluding(cgScreenPoint: cgPoint)
                }
                if self.visibleTaskOrder().first == tid && self.isVisibleOverride {
                    self.cardViews[tid]?.canvasView.showRipple(nx: nx, ny: ny)
                }
                return
            }
            if let cgPoint = screenPoint {
                self.dodgeIfOccluding(cgScreenPoint: cgPoint)
            }
        }
    }

    private func visibleTaskOrder() -> [String] {
        let frontPID = Int(NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0)
        return taskOrder.filter { tid in
            guard let meta = tasks[tid]?.activeMeta else { return false }
            if meta.pid > 0 && frontPID > 0 && meta.pid == frontPID {
                return false
            }
            return true
        }
    }

    private func ensurePanel() {
        if panel != nil {
            return
        }
        let initialSize = containerSize(forShownCount: 1)
        let initialRect = frameForCorner(cornerIndex, size: initialSize)
        let p = FloatingPIPPanel(
            contentRect: initialRect,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        p.level = .floating
        p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient, .ignoresCycle]
        p.isOpaque = false
        p.backgroundColor = .clear
        p.hasShadow = false
        p.hidesOnDeactivate = false
        p.isMovableByWindowBackground = true

        let container = PIPStackContainerView(frame: NSRect(origin: .zero, size: initialRect.size))
        container.autoresizingMask = [.width, .height]
        container.wantsLayer = true
        container.layer?.backgroundColor = NSColor.clear.cgColor
        container.onHoveredBackTaskChanged = { [weak self] tid in
            self?.setHoveredBackTask(tid)
        }

        p.contentView = container
        self.panel = p
        self.containerView = container
        self.hasPositionedPanel = false
    }

    private func ensureCardView(for taskID: String) -> PIPCardView {
        if let existing = cardViews[taskID] {
            return existing
        }
        let card = PIPCardView(taskID: taskID, frame: NSRect(origin: .zero, size: baseCardSize))
        card.onActivateWindow = { [weak self] tid in
            self?.activateTaskWindow(tid)
        }
        card.onPromoteRequested = { [weak self] tid in
            self?.promoteTask(tid, userInitiated: true)
        }
        cardViews[taskID] = card
        containerView?.addSubview(card)
        return card
    }

    private func containerSize(forShownCount shownCount: Int) -> NSSize {
        let clamped = max(1, min(maxVisibleCards, shownCount))
        let extraStack = CGFloat(clamped - 1) * stackPeekStep
        let hoverHeadroom: CGFloat = clamped > 1 ? hoverPeekBoost : 0
        return NSSize(
            width: baseCardSize.width + shadowHorizontalMargin * 2,
            height: baseCardSize.height + extraStack + hoverHeadroom + shadowBottomMargin + shadowTopMargin
        )
    }

    private func hidePanel() {
        panel?.orderOut(nil)
    }

    private func layoutStack(animated: Bool) {
        guard let panel, let containerView else { return }
        let visibleIDs = visibleTaskOrder()
        if visibleIDs.isEmpty || !isVisibleOverride {
            hoveredBackTaskID = nil
            panel.orderOut(nil)
            onFrameRatesChanged?(0, false)
            return
        }

        let shownIDs = Array(visibleIDs.prefix(maxVisibleCards))
        let shownSet = Set(shownIDs)
        if let hovered = hoveredBackTaskID, !shownSet.contains(hovered) || shownIDs.first == hovered {
            hoveredBackTaskID = nil
        }

        let targetSize = containerSize(forShownCount: shownIDs.count)
        let targetPanelFrame: NSRect
        if !hasPositionedPanel {
            targetPanelFrame = frameForCorner(cornerIndex, size: targetSize)
            hasPositionedPanel = true
        } else {
            // Preserve the bottom edge of the front card as tasks stack/unstack above it.
            let origin = clampedOrigin(panel.frame.origin, for: targetSize)
            targetPanelFrame = NSRect(origin: origin, size: targetSize)
        }
        if abs(panel.frame.width - targetPanelFrame.width) > 0.5
            || abs(panel.frame.height - targetPanelFrame.height) > 0.5
            || abs(panel.frame.origin.x - targetPanelFrame.origin.x) > 0.5
            || abs(panel.frame.origin.y - targetPanelFrame.origin.y) > 0.5 {
            panel.setFrame(targetPanelFrame, display: true, animate: false)
        }

        // Hide cards beyond maxVisibleCards or belonging to frontmost app.
        for (tid, card) in cardViews where !shownSet.contains(tid) {
            card.isHidden = true
        }

        // Reorder visible cards back-to-front without detaching them from the view tree
        // so animations and tracking areas remain intact.
        for (rank, tid) in shownIDs.reversed().enumerated() {
            let card = ensureCardView(for: tid)
            card.isHidden = false
            card.stackZOrder = rank
        }
        containerView.sortSubviews({ lhs, rhs, _ in
            let lRank = (lhs as? PIPCardView)?.stackZOrder ?? -1
            let rRank = (rhs as? PIPCardView)?.stackZOrder ?? -1
            if lRank < rRank { return .orderedAscending }
            if lRank > rRank { return .orderedDescending }
            return .orderedSame
        }, context: nil)

        let hoveredIdx = hoveredBackTaskID.flatMap { shownIDs.firstIndex(of: $0) }
        let applyFrames = {
            for (index, tid) in shownIDs.enumerated() {
                guard let card = self.cardViews[tid] else { continue }
                if let meta = self.tasks[tid]?.activeMeta {
                    let labelName = meta.appName.isEmpty ? "Linger Live" : meta.appName
                    if card.titleLabel.stringValue != labelName {
                        card.titleLabel.stringValue = labelName
                    }
                    card.canvasView.videoAspectRatio = meta.aspectRatio
                }
                let scale = max(0.86, 1.0 - CGFloat(index) * 0.06)
                let width = (self.baseCardSize.width * scale).rounded()
                let height = self.baseCardSize.height
                let x = ((targetSize.width - width) * 0.5).rounded()
                var y = self.shadowBottomMargin + CGFloat(index) * self.stackPeekStep
                if let hoveredIdx, index >= hoveredIdx && index > 0 {
                    y += self.hoverPeekBoost
                }
                let nextFrame = NSRect(x: x, y: y, width: width, height: height)
                let alpha: CGFloat = index == 0 ? 1.0 : (index == 1 ? 0.96 : 0.90)
                let isHovered = (self.hoveredBackTaskID == tid)
                card.applyStackDepth(index, hovered: isHovered)
                if animated {
                    card.animator().frame = nextFrame
                    card.animator().alphaValue = alpha
                } else {
                    card.frame = nextFrame
                    card.alphaValue = alpha
                }
                card.needsLayout = true
            }
        }

        if animated {
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.22
                ctx.allowsImplicitAnimation = true
                ctx.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
                applyFrames()
            }
        } else {
            applyFrames()
        }

        let frontWID = tasks[shownIDs[0]]?.activeWindowID ?? 0
        onFrameRatesChanged?(frontWID, true)
        if !panel.isVisible {
            panel.orderFrontRegardless()
        }
    }

    private func clampedOrigin(_ origin: NSPoint, for size: NSSize) -> NSPoint {
        let screen = panel?.screen ?? NSScreen.main ?? NSScreen.screens.first
        let visible = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let minX = visible.minX + 4
        let maxX = max(minX, visible.maxX - size.width - 4)
        let minY = visible.minY + 4
        let maxY = max(minY, visible.maxY - size.height - 4)
        return NSPoint(
            x: max(minX, min(maxX, origin.x)),
            y: max(minY, min(maxY, origin.y))
        )
    }

    private func dodgeIfOccluding(cgScreenPoint: CGPoint) {
        guard let panel, panel.isVisible else { return }
        guard let primaryHeight = NSScreen.screens.first?.frame.height, primaryHeight > 0 else { return }
        let appKitPoint = CGPoint(x: cgScreenPoint.x, y: primaryHeight - cgScreenPoint.y)
        let guarded = panel.frame.insetBy(dx: -24, dy: -24)
        guard guarded.contains(appKitPoint) else { return }
        // Pick the corner on the panel's current screen farthest from the click
        // point (handles user-dragged panels without landing back on the click).
        let targetScreen = panel.screen ?? NSScreen.main ?? NSScreen.screens.first
        var bestCorner = 3 - cornerIndex
        var bestFrame = frameForCorner(bestCorner, size: panel.frame.size, screen: targetScreen)
        var bestDistSq: CGFloat = -1
        for candidate in 0..<4 {
            let candidateFrame = frameForCorner(candidate, size: panel.frame.size, screen: targetScreen)
            if candidateFrame.insetBy(dx: -24, dy: -24).contains(appKitPoint) {
                continue
            }
            let cx = candidateFrame.midX - appKitPoint.x
            let cy = candidateFrame.midY - appKitPoint.y
            let distSq = cx * cx + cy * cy
            if distSq > bestDistSq {
                bestDistSq = distSq
                bestCorner = candidate
                bestFrame = candidateFrame
            }
        }
        cornerIndex = bestCorner
        panel.setFrame(bestFrame, display: true, animate: false)
    }

    private func frameForCorner(_ corner: Int, size: NSSize, screen: NSScreen? = nil) -> NSRect {
        let visible = (screen ?? NSScreen.main ?? NSScreen.screens.first)?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let x: CGFloat
        let y: CGFloat
        switch corner {
        case 0: // top-left
            x = visible.minX + edgeMargin - shadowHorizontalMargin
            y = visible.maxY - size.height - edgeMargin + shadowTopMargin
        case 1: // top-right
            x = visible.maxX - size.width - edgeMargin + shadowHorizontalMargin
            y = visible.maxY - size.height - edgeMargin + shadowTopMargin
        case 2: // bottom-left
            x = visible.minX + edgeMargin - shadowHorizontalMargin
            y = visible.minY + edgeMargin - shadowBottomMargin
        default: // bottom-right
            x = visible.maxX - size.width - edgeMargin + shadowHorizontalMargin
            y = visible.minY + edgeMargin - shadowBottomMargin
        }
        return NSRect(x: x, y: y, width: size.width, height: size.height)
    }

    private func activateTaskWindow(_ taskID: String) {
        guard let meta = tasks[taskID]?.activeMeta, meta.pid > 0 else { return }
        _ = activateWatchedPID(meta.pid)
        raiseAXWindow(pid: meta.pid, windowID: meta.windowID)
        emitJSON([
            "window_activated_by_user": meta.windowID,
            "pid": meta.pid,
            "task_id": taskID,
        ])
    }

    private func raiseAXWindow(pid: Int, windowID: UInt32) {
        guard pid > 0, windowID > 0, AXIsProcessTrusted() else { return }
        let app = AXUIElementCreateApplication(pid_t(pid))
        AXUIElementSetMessagingTimeout(app, 0.25)
        var rawWindows: CFTypeRef?
        guard AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &rawWindows) == .success,
              let axWindows = rawWindows as? [AXUIElement] else {
            return
        }
        for axWin in axWindows {
            AXUIElementSetMessagingTimeout(axWin, 0.25)
            var wid: CGWindowID = 0
            if getAXWindowID(axWin, &wid) == .success, wid == windowID {
                _ = AXUIElementPerformAction(axWin, kAXRaiseAction as CFString)
                break
            }
        }
    }
}
