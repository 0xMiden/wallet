import AppKit
import ApplicationServices
import Foundation

func attribute<T>(_ element: AXUIElement, _ name: String) -> T? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success else { return nil }
    return value as? T
}

func breadButton(in root: AXUIElement) -> AXUIElement? {
    var queue: [(AXUIElement, Bool)] = [(root, false)]
    var index = 0
    while index < queue.count && index < 2500 {
        let (node, inToolbar) = queue[index]
        index += 1
        let role: String = attribute(node, kAXRoleAttribute) ?? ""
        let toolbar = inToolbar || role == kAXToolbarRole
        if toolbar && role == kAXButtonRole {
            let labels: [String] = [kAXTitleAttribute, kAXDescriptionAttribute, kAXHelpAttribute]
                .compactMap { attribute(node, $0) }
            if labels.contains(where: { $0 == "Bread" || $0.hasPrefix("Bread,") }) {
                return node
            }
        }
        if role != "AXWebArea" {
            let children: [AXUIElement] = attribute(node, kAXChildrenAttribute) ?? []
            queue.append(contentsOf: children.map { ($0, toolbar) })
        }
    }
    return nil
}

enum NativeActionError: Error {
    case browserMissing, toolbarButtonMissing, buttonBoundsMissing
}

let browser = NSWorkspace.shared.runningApplications.first {
    $0.bundleIdentifier == "com.google.Chrome.forTesting"
}
guard let browser else { throw NativeActionError.browserMissing }
if !browser.isActive {
    _ = browser.activate()
    Thread.sleep(forTimeInterval: 0.15)
}
if CommandLine.arguments.contains("escape") {
    for down in [true, false] {
        CGEvent(keyboardEventSource: nil, virtualKey: 53, keyDown: down)?.post(tap: .cghidEventTap)
    }
    exit(0)
}
let app = AXUIElementCreateApplication(browser.processIdentifier)
guard let button = breadButton(in: app) else { throw NativeActionError.toolbarButtonMissing }
guard let rawPoint: AXValue = attribute(button, kAXPositionAttribute),
      let rawSize: AXValue = attribute(button, kAXSizeAttribute) else {
    throw NativeActionError.buttonBoundsMissing
}

var origin = CGPoint.zero
var size = CGSize.zero
guard AXValueGetValue(rawPoint, .cgPoint, &origin), AXValueGetValue(rawSize, .cgSize, &size) else {
    throw NativeActionError.buttonBoundsMissing
}

let point = CGPoint(x: origin.x + size.width / 2, y: origin.y + size.height / 2)
if CommandLine.arguments.contains("click") {
    for type in [CGEventType.mouseMoved, .leftMouseDown, .leftMouseUp] {
        CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: .left)?.post(tap: .cghidEventTap)
    }
}
print("[\(Int(point.x)),\(Int(point.y))]")
