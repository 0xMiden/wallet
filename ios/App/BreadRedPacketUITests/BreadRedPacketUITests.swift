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
        app.launchArguments.append("--red-packet-demo")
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

        let sealedEnvelopeBadge = webView.staticTexts.matching(
            NSPredicate(format: "label ==[c] %@", "Sealed Red Packet")
        ).firstMatch
        XCTAssertTrue(
            sealedEnvelopeBadge.waitForExistence(timeout: 20),
            "Pre-Onboarding Sealed Envelope must appear for incoming Bread Link claim URL"
        )
        XCTAssertTrue(webView.staticTexts["10 USDCx"].exists, "The envelope must show the group amount")
        let memo = webView.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "iOS Bread Link")).firstMatch
        XCTAssertTrue(memo.exists, "The envelope must show the memo")
        attachScreenshot(name: "ios-sealed-envelope", app: app)
        Thread.sleep(forTimeInterval: 3)
        if #available(iOS 16.4, *) {
            app.open(URL(string: "com.miden.wallet://demo-stage-packet")!)
        }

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

        // The drawer covers the extension shelf. A selected packet message needs a separate Messages fixture.
        let extensionMarker = messages.descendants(matching: .any).matching(
            NSPredicate(
                format: "identifier == 'bread-extension-create-cta' OR label CONTAINS[c] 'Create in Bread' OR label CONTAINS[c] 'Bread Red Packets'"
            )
        ).firstMatch
        XCTAssertTrue(
            extensionMarker.waitForExistence(timeout: 8),
            "BreadMessagesExtension UI must visibly render inside Apple Messages"
        )
        Thread.sleep(forTimeInterval: 2.0)
        attachScreenshot(name: "ios-messages-extension-open", app: messages)

        // Check zero Discord inside Messages extension UI as well
        XCTAssertEqual(
            messages.staticTexts.matching(discordPredicate).count,
            0,
            "Discord must never appear inside BreadMessagesExtension UI"
        )

        let stagedGift = messages.buttons["bread-extension-send-0"]
        XCTAssertTrue(stagedGift.waitForExistence(timeout: 8), "The sample gift should appear on the Messages shelf")
        Thread.sleep(forTimeInterval: 3)
        stagedGift.tap()
        Thread.sleep(forTimeInterval: 5)
        attachScreenshot(name: "ios-red-packet-composer-draft", app: messages)
    }
}
