import AppKit
import ApplicationServices
import Foundation

func attribute<T>(_ element: AXUIElement, _ name: String) -> T? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success else { return nil }
    return value as? T
}

func breadButton(in root: AXUIElement) -> AXUIElement? {
    let windows: [AXUIElement] = attribute(root, kAXWindowsAttribute) ?? []
    var queue: [(AXUIElement, Bool)] = (windows.isEmpty ? [root] : windows).map { ($0, false) }
    var buttons: [String] = []
    var index = 0
    while index < queue.count && index < 2500 {
        let (node, inToolbar) = queue[index]
        index += 1
        let role: String = attribute(node, kAXRoleAttribute) ?? ""
        let toolbar = inToolbar || role == kAXToolbarRole
        if role == kAXButtonRole {
            let labels: [String] = [kAXTitleAttribute, kAXDescriptionAttribute, kAXHelpAttribute]
                .compactMap { attribute(node, $0) }
            buttons.append("\(toolbar ? "toolbar" : "window"): \(labels.joined(separator: ", "))")
            if labels.contains(where: { $0 == "Bread" || $0.hasPrefix("Bread,") || $0.hasPrefix("Bread (") }) {
                return node
            }
        }
        if role != "AXWebArea" {
            let children: [AXUIElement] = attribute(node, kAXChildrenAttribute) ?? []
            queue.append(contentsOf: children.map { ($0, toolbar) })
        }
    }
    let diagnostic = "Native toolbar button missing; windows=\(windows.count), scanned=\(index), buttons=\(buttons.prefix(40))"
    FileHandle.standardError.write(Data((diagnostic + "\n").utf8))
    return nil
}

func pointInside(_ element: AXUIElement, horizontalFraction: CGFloat = 0.5) -> CGPoint? {
    guard let rawPoint: AXValue = attribute(element, kAXPositionAttribute),
          let rawSize: AXValue = attribute(element, kAXSizeAttribute) else {
        return nil
    }
    var origin = CGPoint.zero
    var size = CGSize.zero
    guard AXValueGetValue(rawPoint, .cgPoint, &origin), AXValueGetValue(rawSize, .cgSize, &size) else {
        return nil
    }
    return CGPoint(x: origin.x + size.width * horizontalFraction, y: origin.y + size.height / 2)
}

func pointForPinnedIcon() throws -> CGPoint? {
    let display = CGDisplayBounds(CGMainDisplayID())
    // The hosted fixture fills this virtual display with a fresh Chrome profile.
    guard display.size == CGSize(width: 1024, height: 768) else { return nil }
    let path = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".png")
    defer { try? FileManager.default.removeItem(at: path) }
    let capture = Process()
    capture.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
    capture.arguments = ["-x", path.path]
    try capture.run()
    capture.waitUntilExit()
    guard capture.terminationStatus == 0,
          let image = NSBitmapImageRep(data: try Data(contentsOf: path)) else { return nil }

    let width = image.pixelsWide
    let height = image.pixelsHigh
    let scale = display.width / CGFloat(width)
    var bounds = CGRect.null
    var pixels = 0
    for y in (height / 10)..<(height * 15 / 100) {
        for x in (width * 78 / 100)..<(width * 95 / 100) {
            guard let color = image.colorAt(x: x, y: y)?.usingColorSpace(.sRGB),
                  color.redComponent > 0.63,
                  color.redComponent - color.greenComponent > 0.125,
                  color.greenComponent - color.blueComponent > 0.085 else { continue }
            bounds = bounds.union(CGRect(x: x, y: y, width: 1, height: 1))
            pixels += 1
        }
    }
    guard pixels > 20, (4...18).contains(bounds.width * scale),
          (4...18).contains(bounds.height * scale) else { return nil }
    return CGPoint(x: display.minX + bounds.midX * scale, y: display.minY + bounds.midY * scale)
}

enum NativeActionError: Error {
    case browserMissing, browserWindowMissing, toolbarButtonMissing
}

do {
    let browser = NSWorkspace.shared.runningApplications.first {
        $0.bundleIdentifier == "com.google.Chrome.forTesting" ||
            $0.bundleURL?.lastPathComponent == "Google Chrome for Testing.app"
    }
    guard let browser else {
        let names = NSWorkspace.shared.runningApplications.compactMap(\.localizedName)
        FileHandle.standardError.write(Data(("Running applications: \(names)\n").utf8))
        throw NativeActionError.browserMissing
    }
    if !browser.isActive {
        _ = browser.activate()
        Thread.sleep(forTimeInterval: 0.15)
    }
    let app = AXUIElementCreateApplication(browser.processIdentifier)
    let dismissPopup = CommandLine.arguments.contains("dismiss-popup")
    let point: CGPoint
    if dismissPopup {
        guard let window: AXUIElement = attribute(app, kAXMainWindowAttribute),
              let target = pointInside(window, horizontalFraction: 0.25) else {
            throw NativeActionError.browserWindowMissing
        }
        point = target
    } else {
        let accessibilityPoint = breadButton(in: app).flatMap { pointInside($0) }
        guard let target = try accessibilityPoint ?? pointForPinnedIcon() else {
            throw NativeActionError.toolbarButtonMissing
        }
        point = target
    }
    if dismissPopup || CommandLine.arguments.contains("click") {
        CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left)?
            .post(tap: .cghidEventTap)
        Thread.sleep(forTimeInterval: 0.03)
        for type in [CGEventType.leftMouseDown, .leftMouseUp] {
            let event = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: .left)
            event?.setIntegerValueField(.mouseEventClickState, value: 1)
            event?.post(tap: .cghidEventTap)
            if type == .leftMouseDown {
                Thread.sleep(forTimeInterval: 0.04)
            }
        }
    }
    print("[\(Int(point.x)),\(Int(point.y))]")
} catch {
    FileHandle.standardError.write(Data(("Sidebar locator: \(error)\n").utf8))
    exit(1)
}
