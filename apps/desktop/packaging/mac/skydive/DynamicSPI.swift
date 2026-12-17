import ApplicationServices
import CoreFoundation
import CoreGraphics
import Darwin
import Foundation

/// Session-scoped configuration controlling whether audited macOS private SPI
/// fast paths are permitted. When `enablePrivateSPI` is `false`, zero `dlopen`
/// or `dlsym` calls are ever executed and 100% public APIs are used.
public struct SkydiveSPIConfig: Equatable, Sendable {
    public var enablePrivateSPI: Bool

    public init(enablePrivateSPI: Bool = true) {
        self.enablePrivateSPI = enablePrivateSPI
    }
}

/// Auditable, crash-safe dynamic SPI loader for the three Stage-1-approved
/// performance fast paths:
/// 1. `AXUIElementCopyHierarchy` (`HIServices`) — 1-IPC batch AX hierarchy
///    (strictly WITHOUT `AXValue`/`AXSelectedText`; shape-validated on first call
///    with permanent public-API fallback on mismatch).
/// 2. `_AXUIElementGetWindow` (`HIServices`) — exact `CGWindowID` verification.
/// 3. `CGEventCopyIOHIDEvent` (`CoreGraphics`) + `IOHIDEventGetType` (`IOKit`) —
///    hardware-event verification for small `mouseMoved` jitter filtering while
///    preserving remote-desktop (UU Remote) key/click/scroll takeover.
///
/// Explicitly excluded: `_SLSHWCaptureWindowListInRect`, `CPS*Focus*`,
/// `SLS*SymbolicHotKey*`, `SLS*CornerRadii*`, and all private `TCC.framework` APIs.
public final class DynamicSPI: @unchecked Sendable {
    public static let shared = DynamicSPI()

    // Absolute system framework paths only (P0.8g).
    public static let hiServicesPath = "/System/Library/Frameworks/ApplicationServices.framework/Versions/A/Frameworks/HIServices.framework/HIServices"
    public static let coreGraphicsPath = "/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics"
    public static let ioKitPath = "/System/Library/Frameworks/IOKit.framework/IOKit"

    private typealias AXCopyHierarchyFn = @convention(c) (
        AXUIElement,
        CFArray,
        CFDictionary?,
        UnsafeMutablePointer<Unmanaged<CFDictionary>?>
    ) -> AXError

    private typealias AXGetWindowFn = @convention(c) (
        AXUIElement,
        UnsafeMutablePointer<CGWindowID>
    ) -> AXError

    private typealias CGEventCopyIOHIDEventFn = @convention(c) (
        CGEvent
    ) -> Unmanaged<CFTypeRef>?

    private typealias IOHIDEventGetTypeFn = @convention(c) (
        CFTypeRef
    ) -> UInt32

    private let lock = NSLock()
    private var config: SkydiveSPIConfig
    private var symbolsLoaded = false
    private var dlsymInvocations = 0
    private var hierarchyShapeVerified = false
    private var hierarchyPermanentlyDisabled = false

    private var hiServicesHandle: UnsafeMutableRawPointer?
    private var coreGraphicsHandle: UnsafeMutableRawPointer?
    private var ioKitHandle: UnsafeMutableRawPointer?

    private var axCopyHierarchyFn: AXCopyHierarchyFn?
    private var axGetWindowFn: AXGetWindowFn?
    private var cgEventCopyIOHIDEventFn: CGEventCopyIOHIDEventFn?
    private var ioHIDEventGetTypeFn: IOHIDEventGetTypeFn?

    // Dereferenced CFString constants for AXUIElementCopyHierarchy options (P0.8b).
    private var keyArrayAttributes: CFString?
    private var keyTruncateStrings: CFString?
    private var keyMaxArrayCount: CFString?
    private var keySkipInspection: CFString?

    public init(config: SkydiveSPIConfig = SkydiveSPIConfig()) {
        self.config = config
    }

    public func isEnabled() -> Bool {
        lock.withLock { config.enablePrivateSPI }
    }

    public func setEnabled(_ enabled: Bool) {
        lock.withLock {
            config.enablePrivateSPI = enabled
        }
    }

    /// Testing & audit counter: guaranteed to remain `0` when `enablePrivateSPI == false`.
    public func dlsymCallCountForTesting() -> Int {
        lock.withLock { dlsymInvocations }
    }

    public func isHierarchyPermanentlyDisabledForTesting() -> Bool {
        lock.withLock { hierarchyPermanentlyDisabled }
    }

    /// Strict attribute allowlist for `AXUIElementCopyHierarchy`:
    /// NEVER includes `kAXValueAttribute` or `kAXSelectedTextAttribute` (P0.5).
    public static let safeHierarchyAttributes: [String] = [
        kAXRoleAttribute as String,
        kAXSubroleAttribute as String,
        kAXTitleAttribute as String,
        kAXDescriptionAttribute as String,
        kAXHelpAttribute as String,
        kAXIdentifierAttribute as String,
        kAXEnabledAttribute as String,
        kAXFocusedAttribute as String,
        kAXPositionAttribute as String,
        kAXSizeAttribute as String,
        kAXChildrenAttribute as String,
        kAXTitleUIElementAttribute as String,
        kAXDefaultButtonAttribute as String,
        kAXCancelButtonAttribute as String,
        kAXRoleDescriptionAttribute as String,
        kAXMenuItemCmdCharAttribute as String,
        kAXMenuItemCmdModifiersAttribute as String,
    ]

    /// Pure sanitizer guaranteeing `AXValue` / `AXSelectedText` can never be requested
    /// in a batch hierarchy IPC call.
    public static func sanitizedHierarchyAttributes(_ requested: [String]) -> [String] {
        let forbidden: Set<String> = [
            kAXValueAttribute as String,
            kAXSelectedTextAttribute as String,
            "AXValue",
            "AXSelectedText",
            "AXSelectedTextRange",
        ]
        return requested.filter { !forbidden.contains($0) }
    }

    /// Resolves the exact `CGWindowID` backing an `AXUIElement` via `_AXUIElementGetWindow`.
    /// Returns `nil` when private SPI is disabled or the symbol is unavailable.
    public func windowID(for element: AXUIElement) -> CGWindowID? {
        guard ensureLoadedIfEnabled() else { return nil }
        guard let fn = lock.withLock({ axGetWindowFn }) else { return nil }
        var wid: CGWindowID = 0
        let err = fn(element, &wid)
        guard err == .success, wid != 0 else { return nil }
        return wid
    }

    /// Queries whether a `CGEvent` is backed by a real hardware `IOHIDEvent`
    /// (`CGEventCopyIOHIDEvent` + `IOHIDEventGetType`), releasing the `+1` CFTypeRef
    /// immediately before returning (P0.8a, P1.8).
    /// Returns `nil` when SPI is disabled or unavailable so callers fall back cleanly.
    public func ioHIDEventType(for event: CGEvent) -> UInt32? {
        guard ensureLoadedIfEnabled() else { return nil }
        let (copyFn, getTypeFn) = lock.withLock { (cgEventCopyIOHIDEventFn, ioHIDEventGetTypeFn) }
        guard let copyFn else { return nil }
        guard let unmanaged = copyFn(event) else {
            return 0 // Explicitly no hardware IOHIDEvent attached.
        }
        // Copy function returns +1 retained object; takeRetainedValue() balances ownership.
        let hidEvent: CFTypeRef = unmanaged.takeRetainedValue()
        if let getTypeFn {
            return getTypeFn(hidEvent)
        }
        return 1
    }

    /// Executes 1-IPC `AXUIElementCopyHierarchy` using ONLY non-value structural attributes
    /// (P0.5) and validates the result dictionary shape on first invocation (P0.8d).
    /// Permanently disables hierarchy SPI for the process lifetime on any shape mismatch.
    public func copySafeHierarchy(
        root: AXUIElement,
        attributes: [String] = DynamicSPI.safeHierarchyAttributes,
        maxArrayCount: Int = 96,
        truncateStrings: Int = 160
    ) -> [AnyHashable: Any]? {
        guard ensureLoadedIfEnabled() else { return nil }
        let (fn, disabled, kArr, kTrunc, kMax) = lock.withLock {
            (axCopyHierarchyFn, hierarchyPermanentlyDisabled, keyArrayAttributes, keyTruncateStrings, keyMaxArrayCount)
        }
        guard !disabled, let fn else { return nil }

        let safeAttrs = Self.sanitizedHierarchyAttributes(attributes)
        guard !safeAttrs.isEmpty else { return nil }

        var optionsDict: [CFString: Any] = [:]
        if let kArr { optionsDict[kArr] = true }
        if let kTrunc { optionsDict[kTrunc] = NSNumber(value: truncateStrings) }
        if let kMax { optionsDict[kMax] = NSNumber(value: maxArrayCount) }
        let cfOptions: CFDictionary? = optionsDict.isEmpty ? nil : (optionsDict as CFDictionary)

        var outUnmanaged: Unmanaged<CFDictionary>?
        let status = fn(root, safeAttrs as CFArray, cfOptions, &outUnmanaged)
        guard status == .success, let unmanagedDict = outUnmanaged else {
            return nil
        }
        // Copy function transfers +1 ownership to caller (P0.8a).
        let dict = unmanagedDict.takeRetainedValue() as NSDictionary
        guard let swiftDict = dict as? [AnyHashable: Any] else {
            markHierarchyPermanentlyDisabled()
            return nil
        }

        let needsShapeCheck = lock.withLock { !hierarchyShapeVerified }
        if needsShapeCheck {
            if Self.validateHierarchyShape(swiftDict, rootElement: root) {
                lock.withLock { hierarchyShapeVerified = true }
            } else {
                markHierarchyPermanentlyDisabled()
                return nil
            }
        }
        return swiftDict
    }

    /// Validates the runtime dictionary shape returned by `AXUIElementCopyHierarchy` (P0.8d).
    /// On macOS, the dictionary maps `AXUIElement` keys to `[String: Any]` attribute maps
    /// (or nested value/error wrapper dicts). Rejects empty or non-AXUIElement-keyed results.
    public static func validateHierarchyShape(
        _ dict: [AnyHashable: Any],
        rootElement: AXUIElement? = nil
    ) -> Bool {
        guard !dict.isEmpty else { return false }
        var validEntries = 0
        for (key, value) in dict {
            let cfKey = key as CFTypeRef
            guard CFGetTypeID(cfKey) == AXUIElementGetTypeID() else {
                return false
            }
            guard value is [AnyHashable: Any] else {
                return false
            }
            validEntries += 1
            if validEntries >= 4 { break }
        }
        guard validEntries > 0 else { return false }
        if let rootElement {
            // Confirm root element itself or at least one child matches a public sample.
            if dict[rootElement] == nil {
                var childRef: CFTypeRef?
                if AXUIElementCopyAttributeValue(rootElement, kAXChildrenAttribute as CFString, &childRef) == .success,
                   let children = childRef as? [AXUIElement], !children.isEmpty {
                    let hasOverlap = children.prefix(8).contains { dict[$0] != nil }
                    if !hasOverlap { return false }
                }
            }
        }
        return true
    }

    /// Marks hierarchy SPI permanently disabled for this process lifetime (public fallback only).
    public func markHierarchyPermanentlyDisabled() {
        lock.withLock {
            hierarchyPermanentlyDisabled = true
        }
    }

    @discardableResult
    private func ensureLoadedIfEnabled() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard config.enablePrivateSPI else {
            return false
        }
        if symbolsLoaded {
            return true
        }
        symbolsLoaded = true

        // Absolute /System framework paths only (P0.8g).
        if let hi = dlopen(Self.hiServicesPath, RTLD_LAZY | RTLD_LOCAL) {
            hiServicesHandle = hi
            if let sym = resolveSymbol(hi, "AXUIElementCopyHierarchy") {
                axCopyHierarchyFn = unsafeBitCast(sym, to: AXCopyHierarchyFn.self)
            }
            if let sym = resolveSymbol(hi, "_AXUIElementGetWindow") {
                axGetWindowFn = unsafeBitCast(sym, to: AXGetWindowFn.self)
            }
            // Dereference CFString* globals via assumingMemoryBound(to: CFString.self).pointee (P0.8b).
            keyArrayAttributes = resolveCFStringConstant(hi, "kAXUIElementCopyHierarchyArrayAttributesKey")
            keyTruncateStrings = resolveCFStringConstant(hi, "kAXUIElementCopyHierarchyTruncateStringsKey")
            keyMaxArrayCount = resolveCFStringConstant(hi, "kAXUIElementCopyHierarchyMaxArrayCountKey")
            keySkipInspection = resolveCFStringConstant(hi, "kAXUIElementCopyHierarchySkipInspectionForAttributesKey")
        }

        if let cg = dlopen(Self.coreGraphicsPath, RTLD_LAZY | RTLD_LOCAL) {
            coreGraphicsHandle = cg
            if let sym = resolveSymbol(cg, "CGEventCopyIOHIDEvent") {
                cgEventCopyIOHIDEventFn = unsafeBitCast(sym, to: CGEventCopyIOHIDEventFn.self)
            }
        }

        if let io = dlopen(Self.ioKitPath, RTLD_LAZY | RTLD_LOCAL) {
            ioKitHandle = io
            if let sym = resolveSymbol(io, "IOHIDEventGetType") {
                ioHIDEventGetTypeFn = unsafeBitCast(sym, to: IOHIDEventGetTypeFn.self)
            }
        }

        return true
    }

    private func resolveSymbol(_ handle: UnsafeMutableRawPointer, _ name: String) -> UnsafeMutableRawPointer? {
        dlsymInvocations += 1
        return dlsym(handle, name)
    }

    private func resolveCFStringConstant(_ handle: UnsafeMutableRawPointer, _ name: String) -> CFString? {
        guard let sym = resolveSymbol(handle, name) else { return nil }
        // External CFStringRef constant symbol stores a pointer to CFString (P0.8b).
        return sym.assumingMemoryBound(to: CFString.self).pointee
    }
}

private extension NSLock {
    func withLock<T>(_ body: () -> T) -> T {
        lock()
        defer { unlock() }
        return body()
    }
}
