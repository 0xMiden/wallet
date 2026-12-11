import UIKit
import WebKit
import Capacitor
import InappbrowserPlugin
import NativeProverPlugin

class AppViewController: CAPBridgeViewController, UIGestureRecognizerDelegate {
    // capacitor.config.ts names the WebView error page for Android's outdated System WebView, which iOS does not have.
    // Capacitor's iOS delegate loads that page after any failed navigation, a cancelled one included (#1597).
    override open func instanceDescriptor() -> InstanceDescriptor {
        let descriptor = super.instanceDescriptor()
        descriptor.errorPath = nil
        return descriptor
    }

    override open func webViewConfiguration(for instanceConfiguration: InstanceConfiguration) -> WKWebViewConfiguration {
        let configuration = super.webViewConfiguration(for: instanceConfiguration)
        WebKitFeature.disablePreferNear60FPS(in: configuration.preferences)
        return configuration
    }

    override open func capacitorDidLoad() {
        #if DEBUG && targetEnvironment(simulator)
        if ProcessInfo.processInfo.arguments.contains("--red-packet-sender-demo") {
            webView?.configuration.userContentController.addUserScript(WKUserScript(
                source: "globalThis.__TEST_SKIP_ONBOARDING = true; globalThis.__BREAD_PACKET_CAPTURE = true;",
                injectionTime: .atDocumentStart,
                forMainFrameOnly: true
            ))
        }
        #endif
        bridge?.registerPluginInstance(LocalBiometricPlugin())
        bridge?.registerPluginInstance(BarcodeScannerPlugin())
        bridge?.registerPluginInstance(HotKeyPlugin())
        bridge?.registerPluginInstance(ReownPlugin())
        bridge?.registerPluginInstance(MidenNativeProverPlugin())
        bridge?.registerPluginInstance(ScreenshotGuardPlugin())
        bridge?.registerPluginInstance(SecretClipboardPlugin())
        bridge?.registerPluginInstance(GuardianProbeHttpPlugin())
        bridge?.registerPluginInstance(UsdcxWithdrawalHttpPlugin())
        bridge?.registerPluginInstance(HighRefreshRatePlugin())
        bridge?.registerPluginInstance(UpdateAvailabilityPlugin())
        bridge?.registerPluginInstance(BreadConnectOpenerPlugin())
        bridge?.registerPluginInstance(MessengerSharePlugin())
        bridge?.registerPluginInstance(RedPacketBridgePlugin())
        bridge?.registerPluginInstance(WalletPaymentsPlugin())
        bridge?.registerPluginInstance(BackgroundExecutionPlugin())

        let backGesture = UIScreenEdgePanGestureRecognizer(target: self, action: #selector(handleBackGesture(_:)))
        backGesture.edges = .left
        backGesture.delegate = self
        webView?.addGestureRecognizer(backGesture)
    }

    func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
        guard let gesture = gestureRecognizer as? UIScreenEdgePanGestureRecognizer,
              let webView, gesture.view === webView, canHandleBackGesture(in: webView) else { return false }
        let velocity = gesture.velocity(in: webView)
        return velocity.x > abs(velocity.y)
    }

    @objc private func handleBackGesture(_ gesture: UIScreenEdgePanGestureRecognizer) {
        guard gesture.state == .ended, let webView, gesture.view === webView,
              canHandleBackGesture(in: webView) else { return }
        let translation = gesture.translation(in: webView)
        guard translation.x > abs(translation.y) else { return }
        bridge?.plugin(withName: "App")?.notifyListeners("backButton", data: [
            "canGoBack": webView.canGoBack,
            "source": "edge_swipe"
        ])
    }

    private func canHandleBackGesture(in webView: WKWebView) -> Bool {
        guard let window = webView.window else { return false }
        return window.isKeyWindow
            && window.windowScene?.activationState == .foregroundActive
            && presentedViewController == nil
    }
}
