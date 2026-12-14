import Foundation
import UserNotifications

enum PushAlertsCategory: String, CaseIterable {
    case price = "ALERT_PRICE"
    case perpsMargin = "ALERT_PERPS_MARGIN"
    case predictions = "ALERT_PREDICTIONS"
    case fill = "ALERT_FILL"
    case note = "ALERT_NOTE"
}

enum PushAlertsActionIdentifier {
    static let primary = "OPEN_PRIMARY"
    static let snooze24h = "SNOOZE_24H"
    static let defaultTap = UNNotificationDefaultActionIdentifier
    static let dismiss = UNNotificationDismissActionIdentifier
}

struct PushAlertsActionEvent: Equatable, Codable {
    let type: String // "navigate" | "snooze"
    let route: String
    let alertId: String?
    let ruleId: String?
    let category: String?
    let notificationId: String?
    var tappedAtMs: Int64?

    func toJSObject() -> [String: Any] {
        var obj: [String: Any] = [
            "type": type,
            "route": route
        ]
        if let alertId, !alertId.isEmpty {
            obj["alertId"] = alertId
        }
        if let ruleId, !ruleId.isEmpty {
            obj["ruleId"] = ruleId
        }
        if let category, !category.isEmpty {
            obj["category"] = category
        }
        if let notificationId, !notificationId.isEmpty {
            obj["notificationId"] = notificationId
        }
        if let tappedAtMs {
            obj["tappedAtMs"] = tappedAtMs
        }
        return obj
    }
}

enum PushAlertsLogic {
    static let sourceKey = "alertsSource"
    static let sourceValue = "push_alerts"
    static let fallbackRoute = "/alerts"
    static let redactedLockscreenPlaceholder = "Bread alert"
    private static let maxRouteLength = 512

    private static let staticRoutes: Set<String> = [
        "/me",
        "/receive",
        "/settings",
        "/settings/notifications",
        "/markets",
        "/markets/spot",
        "/markets/perps",
        "/markets/predictions",
        "/alerts",
        "/history",
        "/swap",
        "/perps",
        "/predictions"
    ]

    private static let paramRoutePrefixes: [(prefix: String, pattern: String)] = [
        ("/receive/near-intents/", #"^[A-Za-z0-9._-]{1,80}$"#),
        ("/history-details/", #"^[A-Za-z0-9._:-]{1,96}$"#),
        ("/token-detail/", #"^[A-Za-z0-9._-]{1,80}$"#),
        ("/perps/market/", #"^[A-Za-z0-9_-]{1,32}$"#),
        ("/perps/position/", #"^[A-Za-z0-9_-]{1,32}$"#),
        ("/predictions/event/", #"^(?:0|[1-9][0-9]{0,9})$"#),
        ("/predictions/position/", #"^(?:0|[1-9][0-9]{0,9})$"#)
    ]

    private static let allowedTabs: Set<String> = ["inbox", "rules", "settings"]
    private static let allowedFilters: Set<String> = ["all", "urgent", "prices", "perps", "predictions", "wallet"]

    static func sanitizeAlertRoute(_ raw: String?) -> String {
        guard let raw else { return fallbackRoute }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              trimmed.utf16.count <= maxRouteLength,
              trimmed.hasPrefix("/"),
              !trimmed.hasPrefix("//"),
              !trimmed.contains("\\"),
              !trimmed.contains(".."),
              !trimmed.contains("%"),
              !trimmed.contains("#") else {
            return fallbackRoute
        }
        for scalar in trimmed.unicodeScalars where scalar.value < 0x20 || scalar.value == 0x7f || CharacterSet.whitespacesAndNewlines.contains(scalar) {
            return fallbackRoute
        }

        let parts = trimmed.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)
        let path = String(parts[0])
        let query = parts.count > 1 ? String(parts[1]) : nil

        guard isAllowedPath(path), query?.contains("://") != true else {
            return fallbackRoute
        }

        guard let query, !query.isEmpty else {
            return path
        }

        var safeParams: [String] = []
        var seen = Set<String>()
        for pair in query.split(separator: "&", omittingEmptySubsequences: false) {
            let kv = pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
            guard kv.count == 2 else { continue }
            let key = String(kv[0])
            let value = String(kv[1])
            guard !value.isEmpty else { continue }
            if !seen.contains(key), isAllowedQueryParam(path: path, key: key, value: value) {
                seen.insert(key)
                safeParams.append("\(key)=\(value)")
            }
        }
        return safeParams.isEmpty ? path : "\(path)?\(safeParams.joined(separator: "&"))"
    }

    private static func isAllowedPath(_ path: String) -> Bool {
        if staticRoutes.contains(path) {
            return true
        }
        for (prefix, pattern) in paramRoutePrefixes where path.hasPrefix(prefix) {
            let segment = String(path.dropFirst(prefix.count))
            if !segment.isEmpty,
               !segment.contains("/"),
               segment.range(of: pattern, options: .regularExpression) != nil {
                return true
            }
        }
        return false
    }

    private static func isAllowedQueryParam(path: String, key: String, value: String) -> Bool {
        let alertId = value.range(of: #"^[A-Za-z0-9_-]{1,80}$"#, options: .regularExpression) != nil
        if path == "/alerts" { return (key == "tab" && allowedTabs.contains(value)) || (key == "filter" && allowedFilters.contains(value)) }
        if path == "/history" { return (key == "filter" && value == "pending") || (key == "view" && value == "list") || (key == "alertId" && alertId) }
        if path.hasPrefix("/token-detail/") { return (key == "action" && value == "trade") || (key == "alertId" && alertId) }
        if path == "/swap" { return (key == "to" && value.range(of: #"^[A-Za-z0-9._-]{1,80}$"#, options: .regularExpression) != nil) || (key == "alertId" && alertId) }
        if path.hasPrefix("/perps/market/") { return (key == "action" && value == "trade") || (key == "side" && (value == "long" || value == "short")) || (key == "alertId" && alertId) }
        if path.hasPrefix("/perps/position/") { return (key == "action" && ["add-margin", "close", "tpsl"].contains(value)) || (key == "alertId" && alertId) }
        if path.hasPrefix("/predictions/event/") { return (key == "action" && value == "trade") || (key == "side" && (value == "0" || value == "1")) || (key == "alertId" && alertId) }
        if path.hasPrefix("/predictions/position/") { return key == "alertId" && alertId }
        return false
    }

    static func hexToken(from deviceToken: Data) -> String {
        deviceToken.map { String(format: "%02x", $0) }.joined()
    }

    static func categoryIdentifier(for category: String?, kind: String? = nil, primaryRoute: String? = nil) -> String {
        if kind == "perps_fill" || kind == "prediction_fill" {
            return PushAlertsCategory.fill.rawValue
        }
        switch category {
        case "perps":
            let target = primaryRoute.flatMap { URLComponents(string: $0) }
            if target?.path.hasPrefix("/perps/position/") == true,
               target?.queryItems?.contains(where: { $0.name == "action" && $0.value == "add-margin" }) == true {
                return PushAlertsCategory.perpsMargin.rawValue
            }
            return PushAlertsCategory.price.rawValue
        case "predictions":
            return PushAlertsCategory.predictions.rawValue
        case "prices":
            return PushAlertsCategory.price.rawValue
        case "fill":
            return PushAlertsCategory.fill.rawValue
        default:
            return PushAlertsCategory.note.rawValue
        }
    }

    static func makeCategories() -> Set<UNNotificationCategory> {
        let snooze = UNNotificationAction(
            identifier: PushAlertsActionIdentifier.snooze24h,
            title: "Snooze 24h",
            options: []
        )

        let definitions: [(PushAlertsCategory, String)] = [
            (.price, "Open Market"),
            (.perpsMargin, "Add Margin"),
            (.predictions, "Open Event"),
            (.fill, "View Fill"),
            (.note, "Claim Note")
        ]

        return Set(definitions.map { category, primaryTitle in
            let primary = UNNotificationAction(
                identifier: PushAlertsActionIdentifier.primary,
                title: primaryTitle,
                options: [.foreground, .authenticationRequired]
            )
            return UNNotificationCategory(
                identifier: category.rawValue,
                actions: [primary, snooze],
                intentIdentifiers: [],
                hiddenPreviewsBodyPlaceholder: redactedLockscreenPlaceholder,
                options: [.customDismissAction]
            )
        })
    }

    static func extractActionPayload(
        actionIdentifier: String,
        userInfo: [AnyHashable: Any],
        notificationIdentifier: String? = nil,
        isLocalNotification: Bool = false
    ) -> PushAlertsActionEvent? {
        if actionIdentifier == PushAlertsActionIdentifier.dismiss {
            return nil
        }

        let isPushAlertsOrigin = (userInfo[sourceKey] as? String) == sourceValue
        if isLocalNotification, !isPushAlertsOrigin, let capExtra = userInfo["cap_extra"] as? [AnyHashable: Any] {
            let capType = capExtra["type"] as? String
            let legacyRoute = capType == "note_received"
                ? "/history?filter=pending&view=list"
                : (capExtra["navigateTo"] as? String)
            if capType == "rewards_alert" {
                // The web bridge validates the Rewards route after draining this event.
                return PushAlertsActionEvent(
                    type: "navigate", route: legacyRoute ?? "/rewards", alertId: nil, ruleId: nil,
                    category: capType, notificationId: notificationIdentifier
                )
            }
            return PushAlertsActionEvent(
                type: "navigate",
                route: sanitizeAlertRoute(legacyRoute),
                alertId: capExtra["alertId"] as? String,
                ruleId: capExtra["ruleId"] as? String,
                category: capType,
                notificationId: notificationIdentifier
            )
        }

        let alertId = (userInfo["alertId"] as? String) ?? (userInfo["eventId"] as? String)
        let ruleId = (userInfo["ruleId"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        let category: String? = (userInfo["category"] as? String).flatMap { $0 == "rewards_alert" ? nil : $0 }

        if actionIdentifier == PushAlertsActionIdentifier.snooze24h {
            return PushAlertsActionEvent(
                type: "snooze",
                route: fallbackRoute,
                alertId: alertId,
                ruleId: ruleId,
                category: category,
                notificationId: notificationIdentifier,
                tappedAtMs: Int64(Date().timeIntervalSince1970 * 1000)
            )
        }

        let rawRoute: String?
        if actionIdentifier == PushAlertsActionIdentifier.primary {
            rawRoute = (userInfo["primaryRoute"] as? String) ?? (userInfo["route"] as? String) ?? (userInfo["navigateTo"] as? String)
        } else {
            rawRoute = (userInfo["route"] as? String) ?? (userInfo["navigateTo"] as? String)
        }

        return PushAlertsActionEvent(
            type: "navigate",
            route: sanitizeAlertRoute(rawRoute),
            alertId: alertId,
            ruleId: ruleId,
            category: category,
            notificationId: notificationIdentifier
        )
    }
}

final class PushAlertsPendingStore {
    static let shared = PushAlertsPendingStore()
    static let defaultStorageKey = "com.miden.wallet.pushAlerts.pending"

    private let lock = NSLock()
    private let defaults: UserDefaults
    private let storageKey: String
    private let maxItems = 16

    init(defaults: UserDefaults = .standard, storageKey: String = PushAlertsPendingStore.defaultStorageKey) {
        self.defaults = defaults
        self.storageKey = storageKey
    }

    private func loadLocked() -> [PushAlertsActionEvent] {
        guard let data = defaults.data(forKey: storageKey) else { return [] }
        return (try? JSONDecoder().decode([PushAlertsActionEvent].self, from: data)) ?? []
    }

    private func saveLocked(_ items: [PushAlertsActionEvent]) {
        if items.isEmpty {
            defaults.removeObject(forKey: storageKey)
            return
        }
        if let encoded = try? JSONEncoder().encode(items) {
            defaults.set(encoded, forKey: storageKey)
        }
    }

    func enqueue(_ event: PushAlertsActionEvent) {
        lock.lock()
        defer { lock.unlock() }
        var items = loadLocked()
        items.append(event)
        if items.count > maxItems {
            items.removeFirst(items.count - maxItems)
        }
        saveLocked(items)
    }

    func drainAll() -> [PushAlertsActionEvent] {
        lock.lock()
        defer { lock.unlock() }
        let items = loadLocked()
        saveLocked([])
        return items
    }

    func clear() {
        lock.lock()
        defer { lock.unlock() }
        saveLocked([])
    }

    func clearForWalletReset() {
        lock.lock()
        defer { lock.unlock() }
        saveLocked(loadLocked().filter { $0.category == "note_received" })
    }
}
