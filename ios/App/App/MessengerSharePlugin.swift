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

    private func openIMessageComposer(call: CAPPluginCall, body: String) {
        if MFMessageComposeViewController.canSendText(), let presenter = bridge?.viewController {
            let composer = MFMessageComposeViewController()
            composer.messageComposeDelegate = self
            composer.body = body
            pendingMessageCall = call
            presenter.present(composer, animated: true)
            return
        }

        openScheme(call: call, url: Self.buildSmsFallbackUrl(body: body))
    }

    private func openScheme(call: CAPPluginCall, url: URL?) {
        let application = UIApplication.shared
        guard let url, application.canOpenURL(url) else {
            call.resolve(["opened": false])
            return
        }
        application.open(url, options: [:]) { opened in
            call.resolve(["opened": opened])
        }
    }

    public func messageComposeViewController(
        _ controller: MFMessageComposeViewController,
        didFinishWith result: MessageComposeResult
    ) {
        let call = pendingMessageCall
        pendingMessageCall = nil
        controller.dismiss(animated: true) {
            call?.resolve(["opened": result != .failed])
        }
    }
}
