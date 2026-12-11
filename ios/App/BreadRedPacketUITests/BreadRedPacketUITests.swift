import Foundation
import XCTest

final class BreadRedPacketUITests: XCTestCase {
    override func setUpWithError() throws {
        continueAfterFailure = false
    }

    private func buildSampleClaimUrl() -> URL {
        var bytes = Data()
        // Testnet group gift with preview metadata, equal split and memo.
        bytes.append(0x01)
        bytes.append(0x3C)
        bytes.append(0x02) // slotCount = 2
        bytes.append(0x00) // slotIndex = 0
        var createdAt = UInt32(120).bigEndian
        bytes.append(contentsOf: withUnsafeBytes(of: &createdAt) { Array($0) })
        var reclaimAt = UInt32(50_000).bigEndian
        bytes.append(contentsOf: withUnsafeBytes(of: &reclaimAt) { Array($0) })
        bytes.append(contentsOf: [0x8d, 0xa9, 0x11, 0x72, 0x7d, 0x5b, 0x53, 0x91, 0x6f, 0x2c, 0x22, 0x1c, 0x00, 0xc0, 0x91])
        bytes.append(contentsOf: [0x4c, 0xbd, 0xca, 0xff, 0xe7, 0x5f, 0x0a, 0x31, 0x74, 0x82, 0x22, 0x4d, 0xae, 0x64, 0x36])
        var perSlot = UInt64(5_000_000).bigEndian
        bytes.append(contentsOf: withUnsafeBytes(of: &perSlot) { Array($0) })
        bytes.append(Data(1...16)) // keyBytes
        bytes.append(0x06) // previewDecimals = 6
        let symbol = Array("USDCx".utf8)
        bytes.append(UInt8(symbol.count))
        bytes.append(contentsOf: symbol)
        let memo = Array("A little thank-you".utf8)
        bytes.append(UInt8(memo.count))
        bytes.append(contentsOf: memo)

        var crc: UInt16 = 0xFFFF
        for b in bytes {
            crc ^= UInt16(b) << 8
            for _ in 0..<8 {
                crc = (crc & 0x8000) != 0 ? (crc << 1) ^ 0x1021 : (crc << 1)
            }
        }
        bytes.append(UInt8((crc >> 8) & 0xFF))
        bytes.append(UInt8(crc & 0xFF))

        let b64Url = bytes
            .base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
        return URL(string: "com.miden.wallet://claim#v=1&p=\(b64Url)")!
    }

    private func attachScreenshot(name: String, app: XCUIApplication) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    @MainActor
    func testSendSimulatedPacketFromWalletThroughMessages() throws {
        let app = XCUIApplication()
        app.launchArguments.append("--red-packet-sender-demo")
        app.launch()
        let webView = app.webViews.firstMatch
        let openWallet = webView.buttons["Open wallet"]
        XCTAssertTrue(openWallet.waitForExistence(timeout: 35), "The simulator wallet fixture should reach confirmation")
        openWallet.tap()
        XCTAssertTrue(webView.buttons["Open wallet"].waitForNonExistence(timeout: 90), "The wallet should finish setup")
        let dontAllow = NSPredicate(format: "label BEGINSWITH[c] 'Don' AND label CONTAINS[c] 'Allow'")
        let notificationAlert = XCUIApplication(bundleIdentifier: "com.apple.springboard")
            .buttons.matching(dontAllow).firstMatch
        if notificationAlert.waitForExistence(timeout: 8) { notificationAlert.tap() }
        let optOut = webView.buttons["Not now"]
        XCTAssertTrue(optOut.waitForExistence(timeout: 15), "The simulator should show the usage-data consent screen")
        if !optOut.isHittable { webView.swipeUp() }
        XCTAssertTrue(optOut.isHittable, "The usage-data opt-out must be reachable")
        optOut.tap()

        let redPackets = webView.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Red Packets")).firstMatch
        XCTAssertTrue(redPackets.waitForExistence(timeout: 20), "Wallet Home should offer Red Packets")
        Thread.sleep(forTimeInterval: 2)
        redPackets.tap()
        let create = webView.buttons["Create"]
        XCTAssertTrue(create.waitForExistence(timeout: 25), "Bread should show the Red Packets wallet screen")
        Thread.sleep(forTimeInterval: 3)
        create.tap()
        let amount = webView.textFields.element(boundBy: 0)
        XCTAssertTrue(amount.waitForExistence(timeout: 8))
        amount.tap()
        amount.typeText("10")
        let slots = webView.textFields.element(boundBy: 1)
        slots.tap()
        if let value = slots.value as? String, !value.isEmpty {
            slots.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: value.count))
        }
        slots.typeText("2")
        if app.buttons["Done"].exists { app.buttons["Done"].tap() }
        let submit = webView.buttons["Create & Share Red Packet"]
        if !submit.isHittable { webView.swipeUp() }
        XCTAssertTrue(submit.isHittable, "The completed packet form should be visible")
        Thread.sleep(forTimeInterval: 2)
        submit.tap()
        let shareInMessages = webView.buttons["iMessage"]
        XCTAssertTrue(shareInMessages.waitForExistence(timeout: 12), "The actual wallet share drawer should offer iMessage")
        Thread.sleep(forTimeInterval: 3)
        shareInMessages.tap()
        Thread.sleep(forTimeInterval: 3)
        let cancel = app.buttons["Cancel"].firstMatch
        if cancel.exists && cancel.isHittable { cancel.tap() }

        // Launch Apple Messages (com.apple.MobileSMS) and open app drawer / BreadMessagesExtension surface
        let messages = XCUIApplication(bundleIdentifier: "com.apple.MobileSMS")
        messages.launch()
        XCTAssertTrue(messages.wait(for: .runningForeground, timeout: 15), "Messages app should foreground on simulator")

        // Dismiss first-launch Messages onboarding sheets ('Continue' or 'Shared with You' -> 'OK')
        for _ in 0..<3 {
            let dismissBtn = messages.buttons.matching(
                NSPredicate(format: "label == 'Continue' OR label == 'OK'")
            ).firstMatch
            if dismissBtn.waitForExistence(timeout: 2) && dismissBtn.isHittable {
                dismissBtn.tap()
                Thread.sleep(forTimeInterval: 0.5)
            } else {
                break
            }
        }

        // Open existing conversation thread or start new compose message
        let conversationCell = messages.collectionViews["ConversationList"].cells.firstMatch
        if conversationCell.waitForExistence(timeout: 5) {
            conversationCell.tap()
        } else if messages.buttons["Compose"].waitForExistence(timeout: 5) {
            messages.buttons["Compose"].tap()
        }
        Thread.sleep(forTimeInterval: 1.0)
        attachScreenshot(name: "ios-messages-conversation", app: messages)

        // Open iMessage Apps Send Menu via '+' ('add') button and assert BreadMessagesExtension mounts
        let plusButton = messages.buttons.matching(
            NSPredicate(
                format: "label ==[c] 'add' OR label CONTAINS[c] 'Apps' OR identifier CONTAINS[c] 'sendMenu' OR identifier == 'appStripExpandButton'"
            )
        ).firstMatch
        XCTAssertTrue(plusButton.waitForExistence(timeout: 8), "Messages Send Menu '+' button must exist")
        plusButton.tap()
        attachScreenshot(name: "ios-messages-drawer", app: messages)

        var breadExtensionCell = messages.cells.matching(
            NSPredicate(
                format: "identifier ENDSWITH 'com.miden.bread.messages' OR label CONTAINS[c] 'Bread Red Packet' OR label CONTAINS[c] 'Bread'"
            )
        ).firstMatch
        if !breadExtensionCell.waitForExistence(timeout: 4) || !breadExtensionCell.isHittable {
            let sendMenuList = messages.popovers.collectionViews.firstMatch
            let moreCell = messages.cells.matching(NSPredicate(format: "label ==[c] 'More'")).firstMatch
            if moreCell.exists && moreCell.isHittable {
                moreCell.tap()
            } else if sendMenuList.exists {
                sendMenuList.swipeUp()
            } else {
                messages.swipeUp()
            }
            breadExtensionCell = messages.cells.matching(
                NSPredicate(
                    format: "identifier ENDSWITH 'com.miden.bread.messages' OR label CONTAINS[c] 'Bread Red Packet' OR label CONTAINS[c] 'Bread'"
                )
            ).firstMatch
        }
        XCTAssertTrue(
            breadExtensionCell.waitForExistence(timeout: 8),
            "Bread Red Packet iMessage extension must appear in Messages Send Menu"
        )
        breadExtensionCell.tap()

        let gift = messages.buttons["bread-extension-send-0"]
        XCTAssertTrue(gift.waitForExistence(timeout: 12), "The packet shared in Bread should appear on the Messages shelf")
        Thread.sleep(forTimeInterval: 3)
        gift.tap()
        Thread.sleep(forTimeInterval: 5)
        attachScreenshot(name: "ios-packet-in-messages-composer", app: messages)
    }
}
