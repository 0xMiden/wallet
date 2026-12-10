import Foundation
import XCTest

final class BreadRedPacketUITests: XCTestCase {
    override func setUpWithError() throws {
        continueAfterFailure = false
    }

    private func buildSampleClaimUrl() -> URL {
        var bytes = Data()
        // Version 1, flags = testnet(0x20) | previewMeta(0x10) | equalSplit(0x08) | memo(0x04) | feeDust(0x02) = 0x3E
        bytes.append(0x01)
        bytes.append(0x3E)
        bytes.append(0x02) // slotCount = 2
        bytes.append(0x00) // slotIndex = 0
        var createdAt = UInt32(120).bigEndian
        bytes.append(contentsOf: withUnsafeBytes(of: &createdAt) { Array($0) })
        var reclaimAt = UInt32(240).bigEndian
        bytes.append(contentsOf: withUnsafeBytes(of: &reclaimAt) { Array($0) })
        bytes.append(Data(repeating: 0x11, count: 15)) // senderAccountId
        bytes.append(Data(repeating: 0x22, count: 15)) // faucetId
        bytes.append(Data(repeating: 0x33, count: 15)) // feeDustFaucetId
        var dust = UInt64(500).bigEndian
        bytes.append(contentsOf: withUnsafeBytes(of: &dust) { Array($0) })
        var perSlot = UInt64(5_000_000).bigEndian
        bytes.append(contentsOf: withUnsafeBytes(of: &perSlot) { Array($0) })
        bytes.append(Data(1...16)) // keyBytes
        bytes.append(0x06) // previewDecimals = 6
        let symbol = Array("USDCx".utf8)
        bytes.append(UInt8(symbol.count))
        bytes.append(contentsOf: symbol)
        let memo = Array("iOS Bread Link".utf8)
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
    func testDeepLinkSealedEnvelopeAndMessagesExtensionSurface() throws {
        let app = XCUIApplication()
        app.launch()

        // Allow WebView onboarding root to finish hydrating
        let webView = app.webViews.firstMatch
        XCTAssertTrue(webView.waitForExistence(timeout: 25), "Bread Wallet WebView should mount on iOS launch")
        attachScreenshot(name: "ios-wallet-launch", app: app)

        // Open deep link into Bread Wallet and verify Pre-Onboarding Sealed Envelope + zero Discord copy
        let claimUrl = buildSampleClaimUrl()
        if #available(iOS 16.4, *) {
            app.open(claimUrl)
        }

        let sealedEnvelopeText = webView.staticTexts.matching(
            NSPredicate(format: "label CONTAINS[c] %@ OR label CONTAINS[c] %@", "USDCx", "iOS Bread Link")
        ).firstMatch
        XCTAssertTrue(
            sealedEnvelopeText.waitForExistence(timeout: 20),
            "Pre-Onboarding Sealed Envelope must appear for incoming Bread Link claim URL"
        )
        attachScreenshot(name: "ios-sealed-envelope", app: app)

        let discordPredicate = NSPredicate(format: "label CONTAINS[c] 'discord'")
        XCTAssertEqual(
            webView.staticTexts.matching(discordPredicate).count,
            0,
            "Discord must never appear anywhere in Red Packets UI"
        )

        // Launch Apple Messages (com.apple.MobileSMS) and open app drawer / BreadMessagesExtension surface
        let messages = XCUIApplication(bundleIdentifier: "com.apple.MobileSMS")
        messages.launch()
        XCTAssertTrue(messages.wait(for: .runningForeground, timeout: 15), "Messages app should foreground on simulator")

        let continueBtn = messages.buttons["Continue"]
        if continueBtn.waitForExistence(timeout: 3) {
            continueBtn.tap()
        }

        // Open existing thread or start new compose message
        if messages.buttons["Compose"].waitForExistence(timeout: 5) {
            messages.buttons["Compose"].tap()
        } else if messages.cells.firstMatch.waitForExistence(timeout: 5) {
            messages.cells.firstMatch.tap()
        }
        attachScreenshot(name: "ios-messages-conversation", app: messages)

        // Open iMessage Apps drawer via '+' button when available on modern iOS simulators
        let plusButton = messages.buttons.matching(
            NSPredicate(format: "label CONTAINS[c] 'Apps' OR label == 'Add' OR identifier == 'appStripExpandButton'")
        ).firstMatch
        XCTAssertTrue(plusButton.waitForExistence(timeout: 10), "Messages app drawer should be available")
        plusButton.tap()

        let breadExtension = messages.descendants(matching: .any).matching(
            NSPredicate(format: "label == %@", "Bread Red Packet")
        ).firstMatch
        if !breadExtension.waitForExistence(timeout: 5) {
            let more = messages.buttons["More"].firstMatch
            XCTAssertTrue(more.waitForExistence(timeout: 5), "Messages should show more apps")
            more.tap()
        }
        XCTAssertTrue(breadExtension.waitForExistence(timeout: 10), "Bread Red Packet should be available")
        breadExtension.tap()

        let createButtons = messages.buttons.matching(identifier: "bread-extension-create-cta")
        let extensionReady = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            createButtons.allElementsBoundByIndex.contains { $0.isHittable }
        }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [extensionReady], timeout: 15), .completed,
                       "Bread Red Packet should show its Create action in Messages")
        attachScreenshot(name: "ios-messages-drawer", app: messages)

        // Return to Bread Wallet cleanly
        app.activate()
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 10))
    }
}
