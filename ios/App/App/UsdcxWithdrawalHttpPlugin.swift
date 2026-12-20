import Foundation
import Capacitor

@objc(UsdcxWithdrawalHttpPlugin)
public final class UsdcxWithdrawalHttpPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "UsdcxWithdrawalHttpPlugin"
    public let jsName = "UsdcxWithdrawalHttp"
    public let pluginMethods: [CAPPluginMethod] = [CAPPluginMethod(name: "get", returnType: CAPPluginReturnPromise)]

    private static let maxBytes = 256 * 1024
    private static let timeout: TimeInterval = 10

    @objc func get(_ call: CAPPluginCall) {
        guard let url = Self.withdrawalURL(
            network: call.getString("network"),
            kind: call.getString("kind"),
            id: call.getString("id")
        ) else {
            call.reject("Invalid withdrawal status request")
            return
        }
        Task {
            do {
                let (status, data) = try await Self.read(url)
                call.resolve(["status": status, "data": data])
            } catch {
                call.reject("Withdrawal status unavailable")
            }
        }
    }

    private static func withdrawalURL(network: String?, kind: String?, id: String?) -> URL? {
        guard let network = network, network == "mainnet" || network == "testnet", let id = id else { return nil }
        let base: String
        let path: String
        let pattern: String
        switch kind {
        case "mapping":
            base = "https://usdcx.\(network).miden.io"
            path = "/withdrawals/\(id.lowercased()).json"
            pattern = "^0x[0-9a-fA-F]{64}$"
        case "status":
            base = network == "mainnet" ? "https://xreserve-api.circle.com" : "https://xreserve-api-testnet.circle.com"
            path = "/v1/withdrawal/\(id)"
            pattern = "^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$"
        default:
            return nil
        }
        guard let match = id.range(of: pattern, options: .regularExpression),
              match == (id.startIndex..<id.endIndex) else { return nil }
        return URL(string: base + path)
    }

    private static func read(_ url: URL) async throws -> (Int, String) {
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        config.timeoutIntervalForResource = timeout
        let session = URLSession(configuration: config, delegate: WithdrawalRedirectRefusal(), delegateQueue: nil)
        defer { session.invalidateAndCancel() }

        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
        request.httpShouldHandleCookies = false
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("no-cache, no-store", forHTTPHeaderField: "Cache-Control")
        let (bytes, response) = try await session.bytes(for: request)
        guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
        guard (200..<300).contains(http.statusCode) else { return (http.statusCode, "") }
        guard http.expectedContentLength <= Int64(maxBytes) else { throw URLError(.dataLengthExceedsMaximum) }

        var data = Data()
        for try await byte in bytes {
            guard data.count < maxBytes else { throw URLError(.dataLengthExceedsMaximum) }
            data.append(byte)
        }
        guard let body = String(data: data, encoding: .utf8) else { throw URLError(.cannotDecodeRawData) }
        return (http.statusCode, body)
    }
}

private final class WithdrawalRedirectRefusal: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}
