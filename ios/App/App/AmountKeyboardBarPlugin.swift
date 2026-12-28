import Foundation
import Capacitor
import UIKit
import WebKit
import ObjectiveC.runtime

/// A row of shortcut buttons that iOS shows as the keyboard's own accessory row (the slot the form
/// bar's ^ ˅ ✓ normally takes), so it rides up and down with the keyboard and sits on its glass.
/// Send's amount step uses it for 25% / 50% / 75% / Max.
///
/// WKWebView exposes no API for a page's accessory view, so `show` replaces `inputAccessoryView` on
/// `WKContentView` (the same mechanism `@capacitor/keyboard` uses to hide the form bar) and `hide`
/// puts back the implementation it replaced. JS owns the labels and what a tap does: a tap is sent
/// back as a `shortcutTap` event with the item's id.
@objc(AmountKeyboardBarPlugin)
public class AmountKeyboardBarPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "AmountKeyboardBarPlugin"
    public let jsName = "AmountKeyboardBar"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "show", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "hide", returnType: CAPPluginReturnPromise)
    ]

    private var replacedImp: IMP?
    private var installedImp: IMP?
    private weak var targetWebView: WKWebView?
    private var bar: UIView?

    private static let barHeight: CGFloat = 52
    /// The wallet's text ink (`--ds-ink`: #3f3f3f light, #ffffff dark) and text-action orange (`--ds-accent-tint-ink`: #a84a18 light, #f2a57a dark).
    private static let ink = UIColor { trait in
        trait.userInterfaceStyle == .dark
            ? .white
            : UIColor(red: 0x3f / 255, green: 0x3f / 255, blue: 0x3f / 255, alpha: 1)
    }
    /// The iOS 26 system keyboard's background: light measured from the simulator (#E2E4E8); dark not yet measured.
    private static let keyboardGrey = UIColor { trait in
        trait.userInterfaceStyle == .dark
            ? UIColor(red: 0x2c / 255, green: 0x2c / 255, blue: 0x2e / 255, alpha: 1)
            : UIColor(red: 0xe2 / 255, green: 0xe4 / 255, blue: 0xe8 / 255, alpha: 1)
    }
    private static let actionInk = UIColor { trait in
        trait.userInterfaceStyle == .dark
            ? UIColor(red: 0xf2 / 255, green: 0xa5 / 255, blue: 0x7a / 255, alpha: 1)
            : UIColor(red: 0xa8 / 255, green: 0x4a / 255, blue: 0x18 / 255, alpha: 1)
    }

    @objc func show(_ call: CAPPluginCall) {
        guard let items = call.getArray("items", JSObject.self), !items.isEmpty else {
            call.reject("items required")
            return
        }
        DispatchQueue.main.async {
            let bar = self.makeBar(items)
            guard self.install() else {
                call.reject("WKContentView not found", "UNAVAILABLE")
                return
            }
            self.bar = bar
            self.reloadInputViews()
            call.resolve()
        }
    }

    @objc func hide(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            self.uninstall()
            self.reloadInputViews()
            call.resolve()
        }
    }

    // MARK: - Accessory view

    private func makeBar(_ items: [JSObject]) -> UIView {
        // iOS 26 floats an accessory row with no backdrop of its own, so the row paints the keyboard's
        // grey itself, with the keyboard's 20pt top corners, and runs on `underlap` points under the
        // keyboard so the keyboard's own rounded corners show grey rather than the page.
        let bar = UIView(frame: CGRect(x: 0, y: 0, width: UIScreen.main.bounds.width, height: Self.barHeight))
        bar.autoresizingMask = [.flexibleWidth]
        bar.backgroundColor = .clear
        bar.clipsToBounds = false

        let underlap: CGFloat = 24
        let backing = UIView(frame: CGRect(x: 0, y: 0, width: bar.bounds.width, height: Self.barHeight + underlap))
        backing.autoresizingMask = [.flexibleWidth]
        backing.backgroundColor = Self.keyboardGrey
        backing.layer.cornerRadius = 20
        backing.layer.cornerCurve = .continuous
        backing.layer.maskedCorners = [.layerMinXMinYCorner, .layerMaxXMinYCorner]
        bar.addSubview(backing)

        let stack = UIStackView()
        stack.axis = .horizontal
        stack.distribution = .fillEqually
        stack.spacing = 8
        stack.translatesAutoresizingMaskIntoConstraints = false
        bar.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: bar.safeAreaLayoutGuide.leadingAnchor, constant: 6),
            stack.trailingAnchor.constraint(equalTo: bar.safeAreaLayoutGuide.trailingAnchor, constant: -6),
            stack.topAnchor.constraint(equalTo: bar.topAnchor, constant: 8),
            stack.heightAnchor.constraint(equalToConstant: 36)
        ])

        for item in items {
            guard let id = item["id"] as? String, let label = item["label"] as? String else { continue }
            let emphasis = (item["emphasis"] as? Bool) ?? false
            let disabled = (item["disabled"] as? Bool) ?? false

            var config = UIButton.Configuration.filled()
            config.cornerStyle = .capsule
            config.baseBackgroundColor = UIColor { trait in
                trait.userInterfaceStyle == .dark ? UIColor(white: 0.42, alpha: 1) : .white
            }
            config.baseForegroundColor = emphasis ? Self.actionInk : Self.ink
            var title = AttributedString(label)
            title.font = UIFont.systemFont(ofSize: 17, weight: .semibold)
            config.attributedTitle = title

            let button = UIButton(configuration: config, primaryAction: UIAction { [weak self] _ in
                self?.notifyListeners("shortcutTap", data: ["id": id])
            })
            button.isEnabled = !disabled
            button.accessibilityLabel = label
            stack.addArrangedSubview(button)
        }
        return bar
    }

    // MARK: - WKContentView swizzle

    private var contentViewClass: AnyClass? { NSClassFromString("WKContentView") }

    private func install() -> Bool {
        guard let cls = contentViewClass,
              let method = class_getInstanceMethod(cls, #selector(getter: UIResponder.inputAccessoryView)) else {
            return false
        }
        targetWebView = bridge?.webView
        // Reuse the installed block so repeated `show` calls never stack or leak IMP trampolines.
        if replacedImp != nil { return true }
        let original = method_getImplementation(method)
        replacedImp = original
        let selector = #selector(getter: UIResponder.inputAccessoryView)
        typealias AccessoryGetter = @convention(c) (AnyObject, Selector) -> UIView?
        let block: @convention(block) (AnyObject) -> UIView? = { [weak self] receiver in
            if let self, let webView = self.targetWebView, let view = receiver as? UIView, view.isDescendant(of: webView) {
                return self.bar
            }
            return unsafeBitCast(original, to: AccessoryGetter.self)(receiver, selector)
        }
        let imp = imp_implementationWithBlock(block)
        installedImp = imp
        method_setImplementation(method, imp)
        return true
    }

    private func uninstall() {
        guard let imp = replacedImp,
              let cls = contentViewClass,
              let method = class_getInstanceMethod(cls, #selector(getter: UIResponder.inputAccessoryView)) else {
            return
        }
        if let installed = installedImp, method_getImplementation(method) == installed {
            method_setImplementation(method, imp)
            imp_removeBlock(installed)
        }
        installedImp = nil
        replacedImp = nil
        targetWebView = nil
        bar = nil
    }

    /// A focused field keeps the accessory it was given until its input views are reloaded.
    private func reloadInputViews() {
        guard let webView = bridge?.webView else { return }
        func find(_ view: UIView) -> UIView? {
            if String(describing: type(of: view)).hasPrefix("WKContentView") { return view }
            for sub in view.subviews { if let hit = find(sub) { return hit } }
            return nil
        }
        find(webView)?.reloadInputViews()
    }
}
