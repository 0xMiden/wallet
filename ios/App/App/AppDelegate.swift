import UIKit
import UserNotifications
#if DEBUG && targetEnvironment(simulator)
import Darwin
#endif

@UIApplicationMain
class AppDelegate: UIResponder, UIApplicationDelegate {

    var window: UIWindow?

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        UNUserNotificationCenter.current().delegate = PushAlertsColdStartDelegate.shared
        #if DEBUG && targetEnvironment(simulator)
        LiveAPNsProbe.start()
        #endif
        return true
    }

    func applicationWillResignActive(_ application: UIApplication) {
        // Sent when the application is about to move from active to inactive state. This can occur for certain types of temporary interruptions (such as an incoming phone call or SMS message) or when the user quits the application and it begins the transition to the background state.
        // Use this method to pause ongoing tasks, disable timers, and invalidate graphics rendering callbacks. Games should use this method to pause the game.
    }

    func applicationDidEnterBackground(_ application: UIApplication) {
        // Use this method to release shared resources, save user data, invalidate timers, and store enough application state information to restore your application to its current state in case it is terminated later.
        // If your application supports background execution, this method is called instead of applicationWillTerminate: when the user quits.
    }

    func applicationWillEnterForeground(_ application: UIApplication) {
        // Called as part of the transition from the background to the active state; here you can undo many of the changes made on entering the background.
    }

    func applicationDidBecomeActive(_ application: UIApplication) {
        // Restart any tasks that were paused (or not yet started) while the application was inactive. If the application was previously in the background, optionally refresh the user interface.
    }

    func applicationWillTerminate(_ application: UIApplication) {
        // Called when the application is about to terminate. Save data if appropriate. See also applicationDidEnterBackground:.
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        PushAlertsTokenBridge.shared.didRegister(deviceToken: deviceToken)
        #if DEBUG && targetEnvironment(simulator)
        LiveAPNsProbe.recordRegistration(deviceToken)
        #endif
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        PushAlertsTokenBridge.shared.didFailToRegister(error: error)
        #if DEBUG && targetEnvironment(simulator)
        LiveAPNsProbe.recordRegistration(nil)
        #endif
    }

    // URL opens and Universal Links are in SceneDelegate.swift. With the UIScene life
    // cycle, UIKit does not call `application(_:open:options:)` or
    // `application(_:continue:restorationHandler:)` on this class.

}

#if DEBUG && targetEnvironment(simulator)
enum LiveAPNsObservation {
    static let budgetSeconds: TimeInterval = 480

    static func deadline(existing: TimeInterval?, now: TimeInterval) -> TimeInterval {
        existing ?? now + budgetSeconds
    }

    static func isActive(now: TimeInterval, deadline: TimeInterval) -> Bool {
        now < deadline
    }

    static func finishPoll(now: TimeInterval, deadline: TimeInterval, schedule: () -> Void) {
        guard isActive(now: now, deadline: deadline) else { return }
        schedule()
    }
}

private enum LiveAPNsProbe {
    private static let enabled = ProcessInfo.processInfo.environment["BREAD_LIVE_APNS_SANDBOX"] == "1"
    private static let directory = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first.map {
        $0.appendingPathComponent("BreadLiveAPNS", isDirectory: true)
    }

    static func start() {
        guard enabled else { return }
        let center = UNUserNotificationCenter.current()
        center.requestAuthorization(options: [.alert, .badge, .sound]) { granted, error in
            write(granted ? "granted" : (error == nil ? "denied" : "error"), to: "permission.json")
            guard granted else { return }
            DispatchQueue.main.async {
                UIApplication.shared.registerForRemoteNotifications()
                observeDeliveredNotifications(center)
            }
        }
    }

    static func recordRegistration(_ token: Data?) {
        guard enabled else { return }
        if let token {
            write(["state": "registered", "token": PushAlertsLogic.hexToken(from: token)], to: "registration.json")
        } else {
            write(["state": "error"], to: "registration.json")
        }
    }

    private static func observeDeliveredNotifications(
        _ center: UNUserNotificationCenter, deadline existingDeadline: TimeInterval? = nil
    ) {
        let now = ProcessInfo.processInfo.systemUptime
        let deadline = LiveAPNsObservation.deadline(existing: existingDeadline, now: now)
        guard LiveAPNsObservation.isActive(now: now, deadline: deadline) else { return }
        center.getDeliveredNotifications { notifications in
            let receipts = notifications.compactMap { notification -> [String: String]? in
                let request = notification.request
                guard request.trigger is UNPushNotificationTrigger,
                      let eventId = request.content.userInfo["eventId"] as? String else { return nil }
                return ["eventId": eventId, "title": request.content.title, "body": request.content.body]
            }
            if !receipts.isEmpty {
                write(receipts, to: "delivered.json")
            }
            LiveAPNsObservation.finishPoll(now: ProcessInfo.processInfo.systemUptime, deadline: deadline) {
                DispatchQueue.main.asyncAfter(deadline: .now() + 1) {
                    observeDeliveredNotifications(center, deadline: deadline)
                }
            }
        }
    }

    private static func write<Snapshot: Encodable>(_ snapshot: Snapshot, to file: String) {
        guard let directory else { return }
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        guard let payload = try? encoder.encode(snapshot) else { return }

        let destination = directory.appendingPathComponent(file)
        if (try? Data(contentsOf: destination)) == payload { return }
        let manager = FileManager.default
        guard (try? manager.createDirectory(
            at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700]
        )) != nil else { return }

        let temporary = directory.appendingPathComponent(".\(UUID().uuidString)")
        defer { try? manager.removeItem(at: temporary) }
        guard manager.createFile(atPath: temporary.path, contents: payload,
                                 attributes: [.posixPermissions: 0o600]) else { return }
        _ = Darwin.rename(temporary.path, destination.path)
    }
}
#endif
