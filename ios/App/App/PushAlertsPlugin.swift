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
    weak var plugin: PushAlertsPlugin?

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
        let activePlugin = plugin
        lock.unlock()

        for entry in calls {
            entry.call.resolve(["token": token, "supported": true])
        }
        activePlugin?.notifyListeners("pushTokenRefresh", data: ["token": token, "platform": "ios"])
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
        if let event = PushAlertsLogic.extractActionPayload(
            actionIdentifier: response.actionIdentifier,
            userInfo: response.notification.request.content.userInfo,
            notificationIdentifier: response.notification.request.identifier
        ) {
            PushAlertsPendingStore.shared.enqueue(event)
        }
        completionHandler()
    }
}

private final class PushAlertsLocalNotificationProxy: NSObject, NotificationHandlerProtocol {
    weak var upstream: NotificationHandlerProtocol?
    weak var plugin: PushAlertsPlugin?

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
                plugin?.dispatchOrBufferAction(event)
            }
            return
        }
        upstream?.didReceive(response: response)
    }
}

private final class PushAlertsRemoteNotificationHandler: NSObject, NotificationHandlerProtocol {
    weak var plugin: PushAlertsPlugin?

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
            plugin?.dispatchOrBufferAction(event)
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

    private let listenerLock = NSLock()
    private var localProxy: PushAlertsLocalNotificationProxy?
    private var remoteHandler: PushAlertsRemoteNotificationHandler?
    private var hasJsActionListener = false

    private func ensureLocalProxyInstalled() {
        guard let router = bridge?.notificationRouter else { return }
        let proxy = self.localProxy ?? {
            let instance = PushAlertsLocalNotificationProxy()
            self.localProxy = instance
            return instance
        }()
        proxy.plugin = self
        if let current = router.localNotificationHandler, current !== proxy {
            proxy.upstream = current
        }
        if router.localNotificationHandler !== proxy {
            router.localNotificationHandler = proxy
        }
    }

    override public func load() {
        super.load()
        PushAlertsTokenBridge.shared.plugin = self

        let center = UNUserNotificationCenter.current()
        let alertCategories = PushAlertsLogic.makeCategories()
        center.getNotificationCategories { existing in
            let alertIds = Set(alertCategories.map { $0.identifier })
            let preserved = existing.filter { !alertIds.contains($0.identifier) }
            center.setNotificationCategories(preserved.union(alertCategories))
        }

        let remote = PushAlertsRemoteNotificationHandler()
        remote.plugin = self
        self.remoteHandler = remote
        bridge?.notificationRouter.pushNotificationHandler = remote

        ensureLocalProxyInstalled()
    }

    func dispatchOrBufferAction(_ event: PushAlertsActionEvent) {
        listenerLock.lock()
        let shouldDispatch = hasJsActionListener
        listenerLock.unlock()

        if shouldDispatch {
            notifyListeners("alertAction", data: event.toJSObject(), retainUntilConsumed: true)
        } else {
            PushAlertsPendingStore.shared.enqueue(event)
        }
    }

    override public func addListener(_ call: CAPPluginCall) {
        ensureLocalProxyInstalled()
        super.addListener(call)
        if call.getString("eventName") == "alertAction" {
            listenerLock.lock()
            hasJsActionListener = true
            listenerLock.unlock()

            let pending = PushAlertsPendingStore.shared.drainAll()
            for item in pending {
                notifyListeners("alertAction", data: item.toJSObject(), retainUntilConsumed: true)
            }
        }
    }

    @objc override public func removeListener(_ call: CAPPluginCall) {
        super.removeListener(call)
        if !hasListeners("alertAction") {
            listenerLock.lock()
            hasJsActionListener = false
            listenerLock.unlock()
        }
    }

    @objc override public func removeAllListeners(_ call: CAPPluginCall?) {
        listenerLock.lock()
        hasJsActionListener = false
        listenerLock.unlock()
        if let call {
            super.removeAllListeners(call)
        } else {
            DispatchQueue.main.async { [weak self] in
                self?.eventListeners?.removeAllObjects()
            }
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
        call.resolve([
            "token": NSNull(),
            "supported": false,
            "reason": "APNs device tokens are unavailable on iOS Simulator"
        ])
        #else
        PushAlertsTokenBridge.shared.register(call) {
            UIApplication.shared.registerForRemoteNotifications()
        }
        #endif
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
        content.categoryIdentifier = PushAlertsLogic.categoryIdentifier(for: category)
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
        let items = PushAlertsPendingStore.shared.drainAll().map { $0.toJSObject() }
        call.resolve(["actions": items])
    }

    @objc public func clearDeliveredAlerts(_ call: CAPPluginCall) {
        let center = UNUserNotificationCenter.current()
        if let ids = call.getArray("identifiers", String.self), !ids.isEmpty {
            center.removeDeliveredNotifications(withIdentifiers: ids)
            call.resolve()
            return
        }
        center.getDeliveredNotifications { delivered in
            let alertIds = delivered
                .filter { ($0.request.content.userInfo[PushAlertsLogic.sourceKey] as? String) == PushAlertsLogic.sourceValue }
                .map { $0.request.identifier }
            if !alertIds.isEmpty {
                center.removeDeliveredNotifications(withIdentifiers: alertIds)
            }
            call.resolve()
        }
    }
}
