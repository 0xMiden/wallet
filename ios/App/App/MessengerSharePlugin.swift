import Capacitor
import Foundation
import MessageUI
import UIKit

@objc(MessengerSharePlugin)
public class MessengerSharePlugin: CAPPlugin, CAPBridgedPlugin, MFMessageComposeViewControllerDelegate {
    public let identifier = "MessengerSharePlugin"
    public let jsName = "MessengerShare"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "shareToMessenger", returnType: CAPPluginReturnPromise),
    ]

    private var pendingMessageCall: CAPPluginCall?

    static let smsBodyAllowedCharacters = CharacterSet.urlQueryAllowed.subtracting(
        CharacterSet(charactersIn: "&=+#")
    )

    static func buildSmsFallbackUrl(body: String) -> URL? {
        guard let encodedBody = body.addingPercentEncoding(withAllowedCharacters: smsBodyAllowedCharacters) else {
            return nil
        }
        return URL(string: "sms:&body=\(encodedBody)")
    }

    @objc func shareToMessenger(_ call: CAPPluginCall) {
        guard let channel = call.getString("channel"),
              let urlString = call.getString("url"),
              let text = call.getString("text")
        else {
            call.reject("Missing channel, url, or text")
            return
        }

        let body = text.isEmpty ? urlString : "\(text)\n\(urlString)"

        DispatchQueue.main.async {
            switch channel {
            case "imessage":
                self.openIMessageComposer(call: call, body: body)
            case "telegram":
                self.openScheme(
                    call: call,
                    url: self.encodedUrl(
                        "tg://msg_url",
                        queryItems: [URLQueryItem(name: "url", value: urlString), URLQueryItem(name: "text", value: text)]
                    )
                )
            case "whatsapp":
                self.openScheme(
                    call: call,
                    url: self.encodedUrl("whatsapp://send", queryItems: [URLQueryItem(name: "text", value: body)])
                )
            default:
                call.reject("Unsupported messenger channel: \(channel)")
            }
        }
    }

    private func encodedUrl(_ base: String, queryItems: [URLQueryItem]) -> URL? {
        guard var components = URLComponents(string: base) else { return nil }
        components.queryItems = queryItems
        return components.url
    }

    @MainActor
    private func openIMessageComposer(call: CAPPluginCall, body: String) {
        if !presentMessageComposer(call: call, body: body) {
            openScheme(call: call, url: Self.buildSmsFallbackUrl(body: body))
        }
    }

    @MainActor
    func presentMessageComposer(call: CAPPluginCall, body: String) -> Bool {
        guard let presenter = messagePresenter(), let composer = makeMessageComposer(body: body) else { return false }
        pendingMessageCall = call
        presenter.present(composer, animated: true)
        return true
    }

    @MainActor
    func messagePresenter() -> UIViewController? {
        bridge?.viewController
    }

    @MainActor
    func makeMessageComposer(body: String) -> UIViewController? {
        guard MFMessageComposeViewController.canSendText() else { return nil }
        let composer = MFMessageComposeViewController()
        composer.messageComposeDelegate = self
        composer.body = body
        return composer
    }

    @MainActor
    private func openScheme(call: CAPPluginCall, url: URL?) {
        guard let url, canOpenUrl(url) else {
            call.resolve(["opened": false])
            return
        }
        openUrl(url) { opened in
            call.resolve(["opened": opened])
        }
    }

    @MainActor
    func canOpenUrl(_ url: URL) -> Bool {
        UIApplication.shared.canOpenURL(url)
    }

    @MainActor
    func openUrl(_ url: URL, completion: @escaping (Bool) -> Void) {
        UIApplication.shared.open(url, options: [:]) { opened in
            completion(opened)
        }
    }

    public func messageComposeViewController(
        _ controller: MFMessageComposeViewController,
        didFinishWith result: MessageComposeResult
    ) {
        finishMessageComposer(controller, result: result)
    }

    func finishMessageComposer(_ controller: UIViewController, result: MessageComposeResult) {
        let call = pendingMessageCall
        pendingMessageCall = nil
        controller.dismiss(animated: true) {
            call?.resolve(["opened": result != .failed])
        }
    }
}
