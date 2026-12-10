import Capacitor
import Foundation
import MessageUI
import UIKit

@objc(MessengerSharePlugin)
public class MessengerSharePlugin: CAPPlugin, CAPBridgedPlugin, MFMessageComposeViewControllerDelegate {
    public let identifier = "MessengerSharePlugin"
    public let jsName = "MessengerShare"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "detectInstalledApps", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "shareToMessenger", returnType: CAPPluginReturnPromise),
    ]

    private var pendingMessageCall: CAPPluginCall?

    @objc func detectInstalledApps(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            let application = UIApplication.shared
            let canOpen = { (scheme: String) -> Bool in
                guard let url = URL(string: scheme) else { return false }
                return application.canOpenURL(url)
            }
            call.resolve([
                "imessage": MFMessageComposeViewController.canSendText() || canOpen("sms:"),
                "telegram": canOpen("tg://msg?text=hi"),
                "whatsapp": canOpen("whatsapp://send?text=hi"),
                "signal": true,
            ])
        }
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
                self.openIMessageComposer(call: call, body: body, urlString: urlString)
            case "telegram":
                self.openScheme(
                    call: call,
                    nativeUrlString: self.encodedUrl(
                        "tg://msg_url",
                        queryItems: [URLQueryItem(name: "url", value: urlString), URLQueryItem(name: "text", value: text)]
                    ),
                    fallbackUrlString: self.encodedUrl(
                        "https://t.me/share/url",
                        queryItems: [URLQueryItem(name: "url", value: urlString), URLQueryItem(name: "text", value: text)]
                    )
                )
            case "whatsapp":
                self.openScheme(
                    call: call,
                    nativeUrlString: self.encodedUrl("whatsapp://send", queryItems: [URLQueryItem(name: "text", value: body)]),
                    fallbackUrlString: self.encodedUrl("https://wa.me/", queryItems: [URLQueryItem(name: "text", value: body)])
                )
            case "signal":
                self.openSystemShareSheet(call: call, body: body, urlString: urlString)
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

    private func openIMessageComposer(call: CAPPluginCall, body: String, urlString: String) {
        if MFMessageComposeViewController.canSendText(), let presenter = bridge?.viewController {
            let composer = MFMessageComposeViewController()
            composer.messageComposeDelegate = self
            composer.body = body
            pendingMessageCall = call
            presenter.present(composer, animated: true)
            return
        }

        let bodyCharacters = CharacterSet.urlQueryAllowed.subtracting(CharacterSet(charactersIn: "&=+"))
        let encodedBody = body.addingPercentEncoding(withAllowedCharacters: bodyCharacters) ?? ""
        openScheme(
            call: call,
            nativeUrlString: URL(string: "sms:&body=\(encodedBody)"),
            fallbackUrlString: nil
        )
    }

    private func openSystemShareSheet(call: CAPPluginCall, body: String, urlString: String) {
        guard let presenter = bridge?.viewController else {
            call.resolve(["opened": false])
            return
        }
        var items: [Any] = [body]
        if let url = URL(string: urlString) {
            items = [body, url]
        }
        let sheet = UIActivityViewController(activityItems: items, applicationActivities: nil)
        if let popover = sheet.popoverPresentationController {
            popover.sourceView = presenter.view
            popover.sourceRect = CGRect(
                x: presenter.view.bounds.midX,
                y: presenter.view.bounds.midY,
                width: 1,
                height: 1
            )
            popover.permittedArrowDirections = []
        }
        sheet.completionWithItemsHandler = { _, completed, _, error in
            call.resolve(["opened": completed, "cancelled": !completed && error == nil])
        }
        presenter.present(sheet, animated: true)
    }

    private func openScheme(call: CAPPluginCall, nativeUrlString: URL?, fallbackUrlString: URL?) {
        let application = UIApplication.shared
        if let nativeUrl = nativeUrlString, application.canOpenURL(nativeUrl) {
            application.open(nativeUrl, options: [:]) { opened in
                call.resolve(["opened": opened])
            }
            return
        }
        if let fallbackUrl = fallbackUrlString {
            application.open(fallbackUrl, options: [:]) { opened in
                call.resolve(["opened": opened])
            }
            return
        }
        call.resolve(["opened": false])
    }

    public func messageComposeViewController(
        _ controller: MFMessageComposeViewController,
        didFinishWith result: MessageComposeResult
    ) {
        let call = pendingMessageCall
        pendingMessageCall = nil
        controller.dismiss(animated: true) {
            call?.resolve(["opened": result == .sent, "cancelled": result == .cancelled])
        }
    }
}
