import Capacitor
import Foundation
import UIKit
import UserNotifications

final class PushAlertsTokenBridge {
    static let shared = PushAlertsTokenBridge()
    private static let registerTimeoutSeconds: TimeInterval = 10.0

    private let lock = NSLock()
    private var pendingCalls: [(id: UUID, call: CAPPluginCall)] = []
    private var latestToken: String?

    func register(_ call: CAPPluginCall, onMain: @escaping () -> Void) {
        let entryId = UUID()
        lock.lock()
        if let latestToken {
            lock.unlock()
            call.resolve(["token": latestToken, "supported": true])
            return
        }
        pendingCalls.append((id: entryId, call: call))
        lock.unlock()

        DispatchQueue.main.async {
            onMain()
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.registerTimeoutSeconds) { [weak self] in
            self?.timeout(entryId: entryId)
        }
    }

    private func timeout(entryId: UUID) {
        lock.lock()
        guard let index = pendingCalls.firstIndex(where: { $0.id == entryId }) else {
            lock.unlock()
            return
        }
        let call = pendingCalls.remove(at: index).call
        lock.unlock()
        call.resolve([
            "token": NSNull(),
            "supported": false,
            "reason": "Timed out waiting for APNs token"
        ])
    }

    func didRegister(deviceToken: Data) {
        let token = PushAlertsLogic.hexToken(from: deviceToken)
        lock.lock()
        latestToken = token
        let calls = pendingCalls
        pendingCalls.removeAll()
        lock.unlock()

        for entry in calls {
            entry.call.resolve(["token": token, "supported": true])
        }
        PushAlertsPlugin.notifyTokenRefresh(token)
    }

    func didFailToRegister(error: Error) {
        lock.lock()
        let calls = pendingCalls
        pendingCalls.removeAll()
        lock.unlock()

        for entry in calls {
            entry.call.resolve([
                "token": NSNull(),
                "supported": false,
                "reason": error.localizedDescription
            ])
        }
    }
}

final class PushAlertsColdStartDelegate: NSObject, UNUserNotificationCenterDelegate {
    static let shared = PushAlertsColdStartDelegate()

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        if #available(iOS 14.0, *) {
            completionHandler([.banner, .list, .sound, .badge])
        } else {
            completionHandler([.alert, .sound, .badge])
        }
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let request = response.notification.request
        handleAction(
            actionIdentifier: response.actionIdentifier,
            userInfo: request.content.userInfo,
            notificationIdentifier: request.identifier,
            isLocalNotification: !(request.trigger is UNPushNotificationTrigger)
        )
        completionHandler()
    }

    func handleAction(
        actionIdentifier: String,
        userInfo: [AnyHashable: Any],
        notificationIdentifier: String,
        isLocalNotification: Bool = false
    ) {
        if let event = PushAlertsLogic.extractActionPayload(
            actionIdentifier: actionIdentifier,
            userInfo: userInfo,
            notificationIdentifier: notificationIdentifier,
            isLocalNotification: isLocalNotification
        ) {
            PushAlertsPlugin.dispatchOrBufferAction(event)
        }
    }
}

private final class PushAlertsLocalNotificationProxy: NSObject, NotificationHandlerProtocol {
    weak var upstream: NotificationHandlerProtocol?

    func willPresent(notification: UNNotification) -> UNNotificationPresentationOptions {
        let userInfo = notification.request.content.userInfo
        if (userInfo[PushAlertsLogic.sourceKey] as? String) == PushAlertsLogic.sourceValue {
            return [.banner, .list, .sound, .badge]
        }
        return upstream?.willPresent(notification: notification) ?? []
    }

    func didReceive(response: UNNotificationResponse) {
        let userInfo = response.notification.request.content.userInfo
        if (userInfo[PushAlertsLogic.sourceKey] as? String) == PushAlertsLogic.sourceValue {
            if let event = PushAlertsLogic.extractActionPayload(
                actionIdentifier: response.actionIdentifier,
                userInfo: userInfo,
                notificationIdentifier: response.notification.request.identifier
            ) {
                PushAlertsPlugin.dispatchOrBufferAction(event)
            }
            return
        }
        upstream?.didReceive(response: response)
    }
}

private final class PushAlertsRemoteNotificationHandler: NSObject, NotificationHandlerProtocol {
    func willPresent(notification: UNNotification) -> UNNotificationPresentationOptions {
        return [.banner, .list, .sound, .badge]
    }

    func didReceive(response: UNNotificationResponse) {
        let userInfo = response.notification.request.content.userInfo
        if let event = PushAlertsLogic.extractActionPayload(
            actionIdentifier: response.actionIdentifier,
            userInfo: userInfo,
            notificationIdentifier: response.notification.request.identifier
        ) {
            PushAlertsPlugin.dispatchOrBufferAction(event)
        }
    }
}

@objc(PushAlertsPlugin)
public class PushAlertsPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "PushAlertsPlugin"
    public let jsName = "PushAlerts"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "checkPermissions", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "requestPermissions", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "registerForPush", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "showLocalAlert", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setBadgeCount", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "consumePendingAction", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clearDeliveredAlerts", returnType: CAPPluginReturnPromise)
    ]

    private static let alertAction = "alertAction"
    private static let instanceLock = NSLock()
    private static weak var activeInstance: PushAlertsPlugin?

    private var pendingListenerResets = 0
    private var localProxy: PushAlertsLocalNotificationProxy?
    private var remoteHandler: PushAlertsRemoteNotificationHandler?

    private var bridgeExecutor: DispatchQueue? {
        (bridge as? CapacitorBridge)?.dispatchQueue
    }

    private func ensureLocalProxyInstalled() {
        guard let router = bridge?.notificationRouter else { return }
        let proxy = self.localProxy ?? {
            let instance = PushAlertsLocalNotificationProxy()
            self.localProxy = instance
            return instance
        }()
        if let current = router.localNotificationHandler, current !== proxy {
            proxy.upstream = current
        }
        if router.localNotificationHandler !== proxy {
            router.localNotificationHandler = proxy
        }
    }

    override public func load() {
        super.load()
        Self.instanceLock.lock()
        Self.activeInstance = self
        Self.instanceLock.unlock()

        let center = UNUserNotificationCenter.current()
        let alertCategories = PushAlertsLogic.makeCategories()
        center.getNotificationCategories { existing in
            let alertIds = Set(alertCategories.map { $0.identifier })
            let preserved = existing.filter { !alertIds.contains($0.identifier) }
            center.setNotificationCategories(preserved.union(alertCategories))
        }

        let remote = PushAlertsRemoteNotificationHandler()
        self.remoteHandler = remote
        bridge?.notificationRouter.pushNotificationHandler = remote

        ensureLocalProxyInstalled()
    }

    static func dispatchOrBufferAction(_ event: PushAlertsActionEvent) {
        instanceLock.lock()
        defer { instanceLock.unlock() }
        guard let plugin = activeInstance, let executor = plugin.bridgeExecutor else {
            PushAlertsPendingStore.shared.enqueue(event)
            return
        }
        executor.async {
            plugin.deliverOrBufferAction(event)
        }
    }

    static func notifyTokenRefresh(_ token: String) {
        instanceLock.lock()
        let plugin = activeInstance
        instanceLock.unlock()
        guard let plugin, let executor = plugin.bridgeExecutor else { return }
        executor.async {
            Self.instanceLock.lock()
            let isActive = Self.activeInstance === plugin && plugin.pendingListenerResets == 0
            Self.instanceLock.unlock()
            if isActive {
                plugin.notifyListeners("pushTokenRefresh", data: ["token": token, "platform": "ios"])
            }
        }
    }

    private func deliverOrBufferAction(_ event: PushAlertsActionEvent) {
        Self.instanceLock.lock()
        guard Self.activeInstance === self, bridgeExecutor != nil else {
            Self.instanceLock.unlock()
            Self.dispatchOrBufferAction(event)
            return
        }
        let shouldDeliver = pendingListenerResets == 0 && hasListeners(Self.alertAction)
        if !shouldDeliver {
            PushAlertsPendingStore.shared.enqueue(event)
        }
        Self.instanceLock.unlock()
        if shouldDeliver {
            notifyListeners(Self.alertAction, data: event.toJSObject())
        }
    }

    private func claimPendingActions() -> [PushAlertsActionEvent] {
        Self.instanceLock.lock()
        defer { Self.instanceLock.unlock() }
        guard Self.activeInstance === self, pendingListenerResets == 0, bridgeExecutor != nil else { return [] }
        return PushAlertsPendingStore.shared.drainAll()
    }

    override public func addListener(_ call: CAPPluginCall) {
        ensureLocalProxyInstalled()
        super.addListener(call)
        if call.getString("eventName") == Self.alertAction {
            for item in claimPendingActions() {
                deliverOrBufferAction(item)
            }
        }
    }

    @objc override public func removeAllListeners(_ call: CAPPluginCall?) {
        if let call {
            super.removeAllListeners(call)
        } else {
            guard let bridgeExecutor else { return }
            // Capacitor invalidates callbacks before the executor clears its listener collection.
            Self.instanceLock.lock()
            pendingListenerResets += 1
            bridgeExecutor.async { [weak self] in
                guard let self else { return }
                self.eventListeners?.removeAllObjects()
                Self.instanceLock.lock()
                self.pendingListenerResets -= 1
                Self.instanceLock.unlock()
            }
            Self.instanceLock.unlock()
        }
    }

    @objc override public func checkPermissions(_ call: CAPPluginCall) {
        UNUserNotificationCenter.current().getNotificationSettings { settings in
            let state: String
            switch settings.authorizationStatus {
            case .authorized, .provisional, .ephemeral:
                state = "granted"
            case .denied:
                state = "denied"
            case .notDetermined:
                state = "prompt"
            @unknown default:
                state = "prompt"
            }
            call.resolve(["display": state])
        }
    }

    @objc override public func requestPermissions(_ call: CAPPluginCall) {
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { granted, error in
            if let error {
                call.reject("Failed to request notification permissions: \(error.localizedDescription)")
                return
            }
            call.resolve(["display": granted ? "granted" : "denied"])
        }
    }

    @objc public func registerForPush(_ call: CAPPluginCall) {
        #if targetEnvironment(simulator)
        #if DEBUG
        let usesLiveSandbox = ProcessInfo.processInfo.environment["BREAD_LIVE_APNS_SANDBOX"] == "1"
        #else
        let usesLiveSandbox = false
        #endif
        guard usesLiveSandbox else {
            call.resolve([
                "token": NSNull(),
                "supported": false,
                "reason": "APNs registration is disabled for ordinary iOS Simulator runs"
            ])
            return
        }
        #endif
        PushAlertsTokenBridge.shared.register(call) {
            UIApplication.shared.registerForRemoteNotifications()
        }
    }

    @objc public func showLocalAlert(_ call: CAPPluginCall) {
        ensureLocalProxyInstalled()
        let silent = call.getBool("silent") ?? false
        if silent {
            call.resolve(["shown": false])
            return
        }

        let notificationIdNum = call.getInt("notificationId") ?? Int.random(in: 10000...999999)
        let alertId = call.getString("alertId")
        let identifier = alertId.map { "miden-alert-\($0)" } ?? "miden-alert-\(notificationIdNum)"
        let title = call.getString("title") ?? PushAlertsLogic.redactedLockscreenPlaceholder
        let body = call.getString("body") ?? "Open Bread to review alert"
        let route = PushAlertsLogic.sanitizeAlertRoute(call.getString("route"))
        let primaryRoute = PushAlertsLogic.sanitizeAlertRoute(call.getString("primaryRoute") ?? route)
        let ruleId = call.getString("ruleId")
        let category = call.getString("category")
        let severity = call.getString("severity")

        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.sound = .default
        content.categoryIdentifier = PushAlertsLogic.categoryIdentifier(
            for: category,
            kind: call.getString("kind"),
            primaryRoute: primaryRoute
        )
        if #available(iOS 15.0, *) {
            content.interruptionLevel = severity == "urgent" ? .timeSensitive : .active
        }

        var userInfo: [String: Any] = [
            PushAlertsLogic.sourceKey: PushAlertsLogic.sourceValue,
            "route": route,
            "primaryRoute": primaryRoute
        ]
        if let alertId { userInfo["alertId"] = alertId }
        if let ruleId { userInfo["ruleId"] = ruleId }
        if let category { userInfo["category"] = category }
        content.userInfo = userInfo

        let trigger = UNTimeIntervalNotificationTrigger(timeInterval: 0.1, repeats: false)
        let request = UNNotificationRequest(identifier: identifier, content: content, trigger: trigger)

        UNUserNotificationCenter.current().add(request) { error in
            if let error {
                call.reject("Failed to schedule alert notification: \(error.localizedDescription)")
                return
            }
            call.resolve(["identifier": identifier, "shown": true])
        }
    }

    @objc public func setBadgeCount(_ call: CAPPluginCall) {
        let count = max(0, call.getInt("count") ?? 0)
        DispatchQueue.main.async {
            if #available(iOS 16.0, *) {
                UNUserNotificationCenter.current().setBadgeCount(count) { _ in
                    call.resolve(["count": count])
                }
            } else {
                UIApplication.shared.applicationIconBadgeNumber = count
                call.resolve(["count": count])
            }
        }
    }

    @objc public func consumePendingAction(_ call: CAPPluginCall) {
        let items = claimPendingActions().map { $0.toJSObject() }
        call.resolve(["actions": items])
    }

    static func alertIDsForCleanup(_ requests: [UNNotificationRequest], forWalletReset: Bool) -> [String] {
        let fallbackTypes: Set<String> = ["prices_alert", "perps_alert", "predictions_alert", "wallet_alert", "rewards_alert"]
        return requests.compactMap { request in
            let userInfo = request.content.userInfo
            if (userInfo[PushAlertsLogic.sourceKey] as? String) == PushAlertsLogic.sourceValue {
                return request.identifier
            }
            if forWalletReset, let extra = userInfo["cap_extra"] as? [AnyHashable: Any],
               let type = extra["type"] as? String, fallbackTypes.contains(type) {
                return request.identifier
            }
            return nil
        }
    }

    @objc public func clearDeliveredAlerts(_ call: CAPPluginCall) {
        let center = UNUserNotificationCenter.current()
        let forWalletReset = call.getBool("forWalletReset") ?? false
        if !forWalletReset, let ids = call.getArray("identifiers", String.self), !ids.isEmpty {
            center.removeDeliveredNotifications(withIdentifiers: ids)
            call.resolve()
            return
        }

        func clearDelivered() {
            center.getDeliveredNotifications { delivered in
                let ids = Self.alertIDsForCleanup(delivered.map(\.request), forWalletReset: forWalletReset)
                if !ids.isEmpty {
                    center.removeDeliveredNotifications(withIdentifiers: ids)
                }
                if forWalletReset {
                    Self.instanceLock.lock()
                    PushAlertsPendingStore.shared.clearForWalletReset()
                    Self.instanceLock.unlock()
                }
                call.resolve()
            }
        }

        if forWalletReset {
            center.getPendingNotificationRequests { pending in
                let ids = Self.alertIDsForCleanup(pending, forWalletReset: true)
                if !ids.isEmpty {
                    center.removePendingNotificationRequests(withIdentifiers: ids)
                }
                clearDelivered()
            }
        } else {
            clearDelivered()
        }
    }
}
