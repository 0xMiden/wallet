import Capacitor
import UIKit
import XCTest
import UserNotifications
@testable import App

final class PushAlertsLogicTests: XCTestCase {
    override func setUp() {
        super.setUp()
        PushAlertsPendingStore.shared.clear()
    }

#if DEBUG && targetEnvironment(simulator)
    func testExpiredCallbackSchedulesNoFurtherPollWhileActiveObservationRearms() {
        let start: TimeInterval = 1_000
        XCTAssertEqual(LiveAPNsObservation.budgetSeconds, 480)
        let deadline = LiveAPNsObservation.deadline(existing: nil, now: start)
        XCTAssertEqual(deadline, 1_480)
        XCTAssertEqual(
            LiveAPNsObservation.deadline(existing: deadline, now: 1_100), deadline,
            "observation deadline was refreshed"
        )

        var expiredPolls = 0
        LiveAPNsObservation.finishPoll(now: deadline, deadline: deadline) { expiredPolls += 1 }
        XCTAssertEqual(expiredPolls, 0, "expired callback scheduled another poll")

        var activePolls = 0
        LiveAPNsObservation.finishPoll(now: start, deadline: deadline) { activePolls += 1 }
        XCTAssertEqual(activePolls, 1, "active observation did not re-arm")
    }
#endif

    func testWalletResetClearsBufferedAlertsButPreservesLegacyNote() async throws {
        let plugin = PushAlertsPlugin()
        let store = PushAlertsPendingStore.shared
        store.enqueue(PushAlertsActionEvent(
            type: "snooze", route: "/alerts", alertId: "old_alert", ruleId: nil, category: "perps", notificationId: nil
        ))
        store.enqueue(PushAlertsActionEvent(
            type: "navigate", route: "/history?filter=pending", alertId: nil, ruleId: nil,
            category: "note_received", notificationId: "1001"
        ))
        let replied = expectation(description: "native reset cleanup returned")
        let call = try XCTUnwrap(CAPPluginCall(
            callbackId: UUID().uuidString, methodName: "clearDeliveredAlerts",
            options: ["forWalletReset": true], success: { _, _ in replied.fulfill() },
            error: { _ in XCTFail("Reset cleanup must succeed") }
        ))

        plugin.clearDeliveredAlerts(call)
        await fulfillment(of: [replied], timeout: 5)

        XCTAssertEqual(store.drainAll().compactMap(\.category), ["note_received"])
    }

    func testCleanupIncludesCapacitorRewardsOnlyForWalletReset() {
        let rewardsContent = UNMutableNotificationContent()
        rewardsContent.userInfo = ["cap_extra": ["type": "rewards_alert"]]
        let legacyNoteContent = UNMutableNotificationContent()
        legacyNoteContent.userInfo = ["cap_extra": ["type": "note_received"]]
        let requests = [
            UNNotificationRequest(identifier: "4001", content: rewardsContent, trigger: nil),
            UNNotificationRequest(identifier: "1001", content: legacyNoteContent, trigger: nil)
        ]

        XCTAssertEqual(PushAlertsPlugin.alertIDsForCleanup(requests, forWalletReset: true), ["4001"])
        XCTAssertEqual(PushAlertsPlugin.alertIDsForCleanup(requests, forWalletReset: false), [])
    }

    func testOnlyLocalCapacitorRewardsGetsTheColdStartCategory() {
        let userInfo: [AnyHashable: Any] = [
            "category": "rewards_alert",
            "cap_extra": ["type": "rewards_alert", "navigateTo": "/rewards/tiers"]
        ]
        let local = PushAlertsLogic.extractActionPayload(
            actionIdentifier: UNNotificationDefaultActionIdentifier, userInfo: userInfo, isLocalNotification: true
        )
        XCTAssertEqual(local?.category, "rewards_alert")
        XCTAssertEqual(local?.route, "/rewards/tiers")

        let remote = PushAlertsLogic.extractActionPayload(
            actionIdentifier: UNNotificationDefaultActionIdentifier, userInfo: userInfo
        )
        XCTAssertNil(remote?.category)
        XCTAssertEqual(remote?.route, "/alerts")
    }

    func testSanitizeAlertRoutePermitsExpectedAppRoutes() {
        XCTAssertEqual(PushAlertsLogic.sanitizeAlertRoute("/alerts"), "/alerts")
        XCTAssertEqual(PushAlertsLogic.sanitizeAlertRoute("/markets"), "/markets")
        XCTAssertEqual(PushAlertsLogic.sanitizeAlertRoute("/settings"), "/settings")
        XCTAssertEqual(PushAlertsLogic.sanitizeAlertRoute("/alerts?tab=inbox&filter=prices"), "/alerts?tab=inbox&filter=prices")
        XCTAssertEqual(PushAlertsLogic.sanitizeAlertRoute("/alerts?tab=inbox&filter=wallet"), "/alerts?tab=inbox&filter=wallet")
        XCTAssertEqual(PushAlertsLogic.sanitizeAlertRoute("/token-detail/MIDEN?action=trade&alertId=a1"), "/token-detail/MIDEN?action=trade&alertId=a1")
        XCTAssertEqual(PushAlertsLogic.sanitizeAlertRoute("/perps/position/BTC?action=add-margin&alertId=r4"), "/perps/position/BTC?action=add-margin&alertId=r4")
        XCTAssertEqual(PushAlertsLogic.sanitizeAlertRoute("/predictions/event/42?action=trade&side=1"), "/predictions/event/42?action=trade&side=1")
        XCTAssertEqual(PushAlertsLogic.sanitizeAlertRoute("/history?filter=pending&view=list"), "/history?filter=pending&view=list")
        XCTAssertEqual(
            PushAlertsLogic.sanitizeAlertRoute("/perps/market/kPEPE?action=trade&side=long"),
            "/perps/market/kPEPE?action=trade&side=long"
        )
        XCTAssertEqual(PushAlertsLogic.sanitizeAlertRoute("/alerts?filter=unread"), "/alerts")
        XCTAssertEqual(PushAlertsLogic.sanitizeAlertRoute("/predictions/event/42?side=long"), "/predictions/event/42")
        XCTAssertEqual(PushAlertsLogic.sanitizeAlertRoute("/alerts?tab=inbox&tab=rules"), "/alerts?tab=inbox")
        XCTAssertEqual(
            PushAlertsLogic.sanitizeAlertRoute("/swap?to=0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcd_extra"),
            "/swap?to=0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcd_extra"
        )
    }

    func testSanitizeAlertRouteBlocksTraversalSchemesAndUnknownParams() {
        let blocked = [
            "",
            "/",
            "/alerts foo",
            "/alerts?tab=rules&source=https://example.test",
            "https://evil.example/alerts",
            "javascript:alert(1)",
            "//evil.example/perps",
            "/perps/position/../send",
            "/perps/position/%2e%2e",
            "/send?amount=100",
            "/reset-wallet",
            "/predictions/event/bad",
            "/predictions/position/bad",
            "/perps/market/BTC#frag",
            "/alerts\u{0000}"
        ]
        for candidate in blocked {
            XCTAssertEqual(PushAlertsLogic.sanitizeAlertRoute(candidate), "/alerts", "expected fallback for \(candidate)")
        }

        XCTAssertEqual(
            PushAlertsLogic.sanitizeAlertRoute("/perps/position/ETH?action=add-margin&source=notification"),
            "/perps/position/ETH?action=add-margin"
        )
    }

    func testHexTokenEncodesBytesLowercaseHex() {
        let bytes = Data([0x00, 0xab, 0x10, 0xff])
        XCTAssertEqual(PushAlertsLogic.hexToken(from: bytes), "00ab10ff")
    }

    func testCategoriesRequireAuthOnPrimaryAndKeepSnoozeSilent() {
        let categories = PushAlertsLogic.makeCategories()
        XCTAssertEqual(categories.count, PushAlertsCategory.allCases.count)

        for category in categories {
            XCTAssertEqual(category.hiddenPreviewsBodyPlaceholder, PushAlertsLogic.redactedLockscreenPlaceholder)
            let primary = category.actions.first { $0.identifier == PushAlertsActionIdentifier.primary }
            let snooze = category.actions.first { $0.identifier == PushAlertsActionIdentifier.snooze24h }
            XCTAssertNotNil(primary)
            XCTAssertNotNil(snooze)
            XCTAssertEqual(primary?.options, [.foreground, .authenticationRequired])
            XCTAssertEqual(snooze?.options, [])
        }
    }

    func testServerCategoriesMapToRegisteredNotificationCategories() {
        XCTAssertEqual(PushAlertsLogic.categoryIdentifier(for: "prices"), PushAlertsCategory.price.rawValue)
        XCTAssertEqual(PushAlertsLogic.categoryIdentifier(for: "perps"), PushAlertsCategory.price.rawValue)
        XCTAssertEqual(
            PushAlertsLogic.categoryIdentifier(for: "perps", primaryRoute: "/perps/market/ETH?action=trade"),
            PushAlertsCategory.price.rawValue
        )
        XCTAssertEqual(
            PushAlertsLogic.categoryIdentifier(for: "perps", primaryRoute: "/perps/position/ETH?action=add-margin&alertId=a1"),
            PushAlertsCategory.perpsMargin.rawValue
        )
        XCTAssertEqual(
            PushAlertsLogic.categoryIdentifier(for: "perps", primaryRoute: "/perps/position/ETH?action=close"),
            PushAlertsCategory.price.rawValue
        )
        XCTAssertEqual(
            PushAlertsLogic.categoryIdentifier(for: "perps", kind: "perps_fill", primaryRoute: "/perps"),
            PushAlertsCategory.fill.rawValue
        )
        XCTAssertEqual(
            PushAlertsLogic.categoryIdentifier(for: "predictions", kind: "prediction_fill", primaryRoute: "/predictions"),
            PushAlertsCategory.fill.rawValue
        )
        XCTAssertEqual(PushAlertsLogic.categoryIdentifier(for: "predictions"), PushAlertsCategory.predictions.rawValue)
        XCTAssertEqual(PushAlertsLogic.categoryIdentifier(for: "fill"), PushAlertsCategory.fill.rawValue)
        XCTAssertEqual(PushAlertsLogic.categoryIdentifier(for: "wallet"), PushAlertsCategory.note.rawValue)
    }

    func testExtractActionPayloadSeparatesPrimarySnoozeAndDismiss() {
        let userInfo: [AnyHashable: Any] = [
            "route": "/perps/position/BTC",
            "primaryRoute": "/perps/position/BTC?action=add-margin&alertId=a_1",
            "alertId": "a_1",
            "ruleId": "rule_9",
            "category": "perps"
        ]

        let defaultTap = PushAlertsLogic.extractActionPayload(
            actionIdentifier: UNNotificationDefaultActionIdentifier,
            userInfo: userInfo,
            notificationIdentifier: "n1"
        )
        XCTAssertEqual(defaultTap?.type, "navigate")
        XCTAssertEqual(defaultTap?.route, "/perps/position/BTC")

        let primaryTap = PushAlertsLogic.extractActionPayload(
            actionIdentifier: PushAlertsActionIdentifier.primary,
            userInfo: userInfo,
            notificationIdentifier: "n1"
        )
        XCTAssertEqual(primaryTap?.type, "navigate")
        XCTAssertEqual(primaryTap?.route, "/perps/position/BTC?action=add-margin&alertId=a_1")

        let snoozeTap = PushAlertsLogic.extractActionPayload(
            actionIdentifier: PushAlertsActionIdentifier.snooze24h,
            userInfo: userInfo,
            notificationIdentifier: "n1"
        )
        XCTAssertEqual(snoozeTap?.type, "snooze")
        XCTAssertEqual(snoozeTap?.ruleId, "rule_9")

        XCTAssertNil(
            PushAlertsLogic.extractActionPayload(
                actionIdentifier: UNNotificationDismissActionIdentifier,
                userInfo: userInfo,
                notificationIdentifier: "n1"
            )
        )

        let remoteEventFallback = PushAlertsLogic.extractActionPayload(
            actionIdentifier: PushAlertsActionIdentifier.primary,
            userInfo: [
                "route": "/alerts",
                "primaryRoute": "/alerts",
                "eventId": "ev_remote_99",
                "ruleId": "",
                "category": "predictions"
            ],
            notificationIdentifier: "n2"
        )
        XCTAssertEqual(remoteEventFallback?.alertId, "ev_remote_99")
        XCTAssertNil(remoteEventFallback?.ruleId)
        XCTAssertEqual(remoteEventFallback?.category, "predictions")
    }

    func testPendingStoreBuffersPersistsAndDrainsCleanly() throws {
        let suiteName = "PushAlertsLogicTests.\(UUID().uuidString)"
        let isolatedDefaults = UserDefaults(suiteName: suiteName)!
        defer { isolatedDefaults.removePersistentDomain(forName: suiteName) }

        let writerStore = PushAlertsPendingStore(defaults: isolatedDefaults, storageKey: "pending_test")
        let readerStore = PushAlertsPendingStore(defaults: isolatedDefaults, storageKey: "pending_test")
        let beforeTap = Int64(Date().timeIntervalSince1970 * 1000)
        let event = try XCTUnwrap(PushAlertsLogic.extractActionPayload(
            actionIdentifier: PushAlertsActionIdentifier.snooze24h,
            userInfo: ["alertId": "a_1", "ruleId": "rule_7", "category": "perps"],
            notificationIdentifier: "n_1"
        ))
        let afterTap = Int64(Date().timeIntervalSince1970 * 1000)
        writerStore.enqueue(event)
        let drained = readerStore.drainAll()
        XCTAssertEqual(drained, [event])
        let tappedAtMs = try XCTUnwrap(drained.first?.toJSObject()["tappedAtMs"] as? Int64)
        XCTAssertTrue((beforeTap...afterTap).contains(tappedAtMs))
        XCTAssertTrue(readerStore.drainAll().isEmpty)
    }

    @MainActor
    func testAlertIngressKeepsBridgeListenerOrderAndDrainsEachActionOnce() async throws {
        let controller = try XCTUnwrap(UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .flatMap { $0.windows }
            .compactMap { $0.rootViewController as? AppViewController }
            .first)
        let bridge = try XCTUnwrap(controller.bridge as? CapacitorBridge)
        let plugin = try XCTUnwrap(bridge.plugin(withName: "PushAlerts") as? PushAlertsPlugin)
        let firstAttached = expectation(description: "first alert listener attached")
        let nextAttached = expectation(description: "next alert listener attached")
        let checked = expectation(description: "live alert actions and explicit drain checked")
        var first: [String] = []
        var next: [String] = []

        let firstCall = try XCTUnwrap(CAPPluginCall(callbackId: UUID().uuidString, methodName: "addListener",
            options: ["eventName": "alertAction"], success: { result, _ in
                first.append(result?.data?["notificationId"] as? String ?? "missing")
            }, error: { _ in XCTFail("The first alert listener must succeed") }))
        let nextCall = try XCTUnwrap(CAPPluginCall(callbackId: UUID().uuidString, methodName: "addListener",
            options: ["eventName": "alertAction"], success: { result, _ in
                next.append(result?.data?["notificationId"] as? String ?? "missing")
            }, error: { _ in XCTFail("The next alert listener must succeed") }))
        let removeCall = try XCTUnwrap(CAPPluginCall(callbackId: UUID().uuidString, methodName: "removeAllListeners",
            options: [:], success: { _, _ in }, error: { _ in XCTFail("Alert listener removal must succeed") }))
        func emptyDrainCall(_ response: XCTestExpectation) throws -> CAPPluginCall {
            try XCTUnwrap(CAPPluginCall(callbackId: UUID().uuidString, methodName: "consumePendingAction",
                options: [:], success: { result, _ in
                    XCTAssertEqual((result?.data?["actions"] as? [[String: Any]])?.count, 0)
                    response.fulfill()
                }, error: { _ in XCTFail("The explicit drain must succeed") }))
        }
        let liveDrainResponse = expectation(description: "explicit drain replied after live delivery")
        let liveDrainCall = try emptyDrainCall(liveDrainResponse)

        func submit(_ id: String) {
            PushAlertsPlugin.dispatchOrBufferAction(PushAlertsActionEvent(
                type: "navigate", route: "/alerts", alertId: nil, ruleId: nil, category: nil, notificationId: id
            ))
        }
        func submitFromColdStartDelegate(_ id: String) {
            PushAlertsColdStartDelegate.shared.handleAction(actionIdentifier: UNNotificationDefaultActionIdentifier,
                userInfo: ["route": "/alerts"], notificationIdentifier: id)
        }

        bridge.dispatchQueue.async {
            plugin.addListener(firstCall)
            firstAttached.fulfill()
        }
        await fulfillment(of: [firstAttached], timeout: 5)

        let releaseReset = DispatchSemaphore(value: 0)
        bridge.dispatchQueue.async {
            guard releaseReset.wait(timeout: .now() + 5) == .success else {
                return XCTFail("The test must submit the action before releasing listener removal")
            }
            plugin.removeAllListeners(removeCall)
        }
        submit("during_reset")
        bridge.dispatchQueue.async {
            plugin.addListener(nextCall)
            nextAttached.fulfill()
        }
        releaseReset.signal()
        await fulfillment(of: [nextAttached], timeout: 5)

        submitFromColdStartDelegate("late_cold_start")
        for id in 1...20 { submit("live_\(id)") }
        bridge.dispatchQueue.async {
            plugin.consumePendingAction(liveDrainCall)
            plugin.removeAllListeners(removeCall)
            checked.fulfill()
        }
        await fulfillment(of: [checked, liveDrainResponse], timeout: 5)
        let expected = ["during_reset", "late_cold_start"] + (1...20).map { "live_\($0)" }
        XCTAssertTrue(first.isEmpty, "An alert action reached the removed listener")
        XCTAssertEqual(next, expected)

        let reloaded = expectation(description: "WebView reset and next pending drain checked")
        let reloadDrainResponse = expectation(description: "explicit drain replied after WebView reload")
        let reloadDrainCall = try emptyDrainCall(reloadDrainResponse)
        let staleAttached = expectation(description: "listener active in the previous WebView")
        let webView = try XCTUnwrap(controller.webView)
        let navigationDelegate = try XCTUnwrap(webView.navigationDelegate as? WebViewDelegationHandler)
        bridge.dispatchQueue.async {
            plugin.addListener(firstCall)
            bridge.saveCall(firstCall)
            staleAttached.fulfill()
        }
        await fulfillment(of: [staleAttached], timeout: 5)

        let releaseReload = DispatchSemaphore(value: 0)
        bridge.dispatchQueue.async {
            guard releaseReload.wait(timeout: .now() + 5) == .success else {
                return XCTFail("The test must reset the WebView before releasing alert delivery")
            }
        }
        submitFromColdStartDelegate("before_reload")
        navigationDelegate.webView(webView, didStartProvisionalNavigation: nil)
        XCTAssertNil(bridge.savedCall(withID: firstCall.callbackId))
        submitFromColdStartDelegate("during_reload")
        bridge.dispatchQueue.async {
            plugin.addListener(nextCall)
            plugin.consumePendingAction(reloadDrainCall)
            plugin.removeAllListeners(removeCall)
            reloaded.fulfill()
        }
        releaseReload.signal()
        await fulfillment(of: [reloaded, reloadDrainResponse], timeout: 5)
        XCTAssertTrue(first.isEmpty, "An alert action reached the listener from the previous WebView")
        XCTAssertEqual(next, expected + ["before_reload", "during_reload"])
    }

    func testExtractActionPayloadHandlesLegacyCapExtraColdStartNote() {
        let legacyTap = PushAlertsLogic.extractActionPayload(
            actionIdentifier: UNNotificationDefaultActionIdentifier,
            userInfo: [
                "cap_extra": [
                    "type": "note_received",
                    "navigateTo": "/history?filter=pending"
                ]
            ],
            notificationIdentifier: "1001",
            isLocalNotification: true
        )
        XCTAssertEqual(legacyTap?.type, "navigate")
        XCTAssertEqual(legacyTap?.route, "/history?filter=pending&view=list")
    }
}
