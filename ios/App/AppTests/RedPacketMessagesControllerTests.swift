import Messages
import UIKit
import XCTest
@testable import App

final class RedPacketMessagesControllerTests: XCTestCase {
    private static let tsGoldenGroupFragment =
        "#v=1&p=AT4DAAAAAGQAAAH0ERERERERERERERERERERIiIiIiIiIiIiIiIiIiIiMzMzMzMzMzMzMzMzMzMzAAAAAAAAAMgAAAAAAA9CQEREREREREREREREREREREQGBVVTREN4BEdpZnRtvg"

    private final class RefusingUnlinkFileManager: FileManager, @unchecked Sendable {
        override func removeItem(at URL: URL) throws {
            throw CocoaError(.fileWriteNoPermission)
        }
    }

    @MainActor
    func testActiveShelfReflectsStoredPacketChanges() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = AppGroupRedPacketStore(baseDirectory: directory)
        let controller = ControllerProbe(store: AppGroupRedPacketStore(baseDirectory: directory))
        let conversation = MSConversation()
        controller.loadViewIfNeeded()
        controller.willBecomeActive(with: conversation)
        defer { controller.willResignActive(with: conversation) }
        XCTAssertNil(button("bread-extension-send-0", in: controller.view))

        let packet = try stagePacket("new", in: store)
        let visible = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            self.button("bread-extension-send-0", in: controller.view) != nil
        }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [visible], timeout: 2), .completed, "The active shelf should show a new card")
        guard button("bread-extension-send-0", in: controller.view) != nil else { return }

        let removingStore = AppGroupRedPacketStore(baseDirectory: directory, fileManager: RefusingUnlinkFileManager())
        XCTAssertThrowsError(try removingStore.remove(id: packet.id))
        XCTAssertTrue(store.listActive().isEmpty)
        let removed = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            self.button("bread-extension-send-0", in: controller.view) == nil
        }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [removed], timeout: 2), .completed, "The active shelf should remove old cards")
    }

    @MainActor
    func testActiveShelfRemovesExpiredCardWithoutAnotherStoreWrite() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = AppGroupRedPacketStore(baseDirectory: directory)
        let controller = ControllerProbe(store: store)
        let conversation = MSConversation()
        controller.loadViewIfNeeded()
        try stagePacket("short-lived", in: store, ttl: 2)
        controller.willBecomeActive(with: conversation)
        defer { controller.willResignActive(with: conversation) }
        XCTAssertNotNil(button("bread-extension-send-0", in: controller.view))

        let expired = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            self.button("bread-extension-send-0", in: controller.view) == nil
        }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [expired], timeout: 4), .completed,
                       "The shelf should remove an expired card without another store write")
    }

    @MainActor
    func testEmptyCompactShelfShowsOneCreateAction() {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let controller = ControllerProbe(store: AppGroupRedPacketStore(baseDirectory: directory))
        controller.compact = true
        controller.loadViewIfNeeded()
        controller.renderShelf()

        let actions = identifiedViews("bread-extension-create-cta", in: controller.view)
        XCTAssertEqual(actions.count, 1)
    }

    @MainActor
    func testAddToMessageOffersFeedbackWithoutAnActiveConversation() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = AppGroupRedPacketStore(baseDirectory: directory)
        let packet = try stagePacket("keep-for-retry", in: store)
        let controller = ControllerProbe(store: store)
        controller.canInsertDraft = false
        controller.loadViewIfNeeded()
        controller.renderShelf()

        let add = try XCTUnwrap(button("bread-extension-send-0", in: controller.view))
        add.sendActions(for: .primaryActionTriggered)

        XCTAssertNotNil(identifiedViews("bread-extension-add-feedback", in: controller.view).first as? UILabel)
        XCTAssertTrue(controller.drafts.isEmpty)
        XCTAssertTrue(controller.requestedStyles.isEmpty)
        XCTAssertEqual(store.listActive(), [packet])
    }

    @MainActor
    func testShelfButtonsInsertTheSelectedDraftAndSendingRemovesOnlyThatPacket() throws {
        for compact in [true, false] {
            let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
            defer { try? FileManager.default.removeItem(at: directory) }
            let store = AppGroupRedPacketStore(baseDirectory: directory)
            let other = try stagePacket("other", in: store)
            let selected = try stagePacket("selected", in: store)
            let controller = ControllerProbe(store: store)
            controller.compact = compact
            controller.loadViewIfNeeded()
            controller.renderShelf()

            let send = try XCTUnwrap(button("bread-extension-send-0", in: controller.view))
            send.sendActions(for: .primaryActionTriggered)
            XCTAssertEqual(controller.drafts.map { $0.url?.absoluteString }, [selected.shareUrl])
            let rejectInsert = try XCTUnwrap(controller.completeInsertion)
            rejectInsert(CocoaError(.fileWriteNoPermission))
            drainMainQueue()
            XCTAssertEqual(store.listActive(), [selected, other])
            XCTAssertTrue(controller.requestedStyles.isEmpty)
            XCTAssertNotNil(identifiedViews("bread-extension-add-feedback", in: controller.view).first as? UILabel)

            send.sendActions(for: .primaryActionTriggered)
            XCTAssertTrue(identifiedViews("bread-extension-add-feedback", in: controller.view).isEmpty)
            let draft = try XCTUnwrap(controller.drafts.last)
            XCTAssertEqual(controller.drafts.count, 2)
            XCTAssertEqual(draft.url?.absoluteString, selected.shareUrl)
            let finishInsert = try XCTUnwrap(controller.completeInsertion)
            finishInsert(nil)
            drainMainQueue()
            XCTAssertEqual(controller.requestedStyles, [.compact])
            XCTAssertEqual(store.listActive(), [selected, other])

            let conversation = MSConversation()
            controller.didStartSending(draft, conversation: conversation)
            XCTAssertEqual(store.listActive(), [other])
            XCTAssertNotNil(button("bread-extension-send-0", in: controller.view))
            XCTAssertNil(button("bread-extension-send-1", in: controller.view))
            controller.didStartSending(draft, conversation: conversation)
            XCTAssertEqual(store.listActive(), [other])
        }
    }

    @MainActor
    func testDraftInsertionFailureRemainsVisibleAfterShelfReactivation() throws {
        for compact in [true, false] {
            for completesWhileInactive in [true, false] {
                let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
                defer { try? FileManager.default.removeItem(at: directory) }
                let store = AppGroupRedPacketStore(baseDirectory: directory)
                let packet = try stagePacket("keep-for-retry", in: store)
                let controller = ControllerProbe(store: store)
                controller.compact = compact
                controller.loadViewIfNeeded()
                let conversation = MSConversation()
                controller.willBecomeActive(with: conversation)

                let add = try XCTUnwrap(button("bread-extension-send-0", in: controller.view))
                add.sendActions(for: .primaryActionTriggered)
                let rejectInsert = try XCTUnwrap(controller.completeInsertion)
                controller.willResignActive(with: conversation)

                if completesWhileInactive {
                    rejectInsert(CocoaError(.fileWriteNoPermission))
                    drainMainQueue()
                }
                controller.willBecomeActive(with: conversation)
                if !completesWhileInactive {
                    rejectInsert(CocoaError(.fileWriteNoPermission))
                    drainMainQueue()
                }

                XCTAssertNotNil(identifiedViews("bread-extension-add-feedback", in: controller.view).first)
                XCTAssertEqual(store.listActive(), [packet])
                XCTAssertTrue(controller.requestedStyles.isEmpty)

                let retry = try XCTUnwrap(button("bread-extension-send-0", in: controller.view))
                retry.sendActions(for: .primaryActionTriggered)
                XCTAssertTrue(identifiedViews("bread-extension-add-feedback", in: controller.view).isEmpty)
                XCTAssertEqual(controller.drafts.count, 2)
                controller.willResignActive(with: conversation)
            }
        }
    }

    @MainActor
    func testOpenClaimTriesNormalizedLinksThenOffersCopy() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let controller = ControllerProbe(store: AppGroupRedPacketStore(baseDirectory: directory))
        let fragment = Self.tsGoldenGroupFragment
        let selected = try XCTUnwrap(URL(string: "com.miden.wallet://claim/\(fragment)"))
        controller.selection = selected
        let openAttempts = expectation(description: "Open all three candidate URLs")
        openAttempts.expectedFulfillmentCount = 3
        controller.didAttemptOpen = { openAttempts.fulfill() }
        controller.loadViewIfNeeded()
        controller.renderShelf()

        let open = try XCTUnwrap(button("bread-extension-open-claim", in: controller.view))
        open.sendActions(for: .primaryActionTriggered)
        wait(for: [openAttempts], timeout: 2)
        drainMainQueue()

        XCTAssertEqual(controller.openedURLs.map(\.absoluteString), [
            "https://bread.miden.xyz/claim\(fragment)",
            "com.miden.wallet://claim\(fragment)",
            selected.absoluteString,
        ])
        let copy = try XCTUnwrap(button("bread-extension-copy-fallback", in: controller.view))
        copy.sendActions(for: .touchUpInside)
        let write = try XCTUnwrap(controller.pasteboardWrites.first)
        XCTAssertEqual(controller.pasteboardWrites.count, 1)
        XCTAssertEqual(write.text, "https://bread.miden.xyz/claim\(fragment)")
        XCTAssertEqual(write.options[.localOnly] as? Bool, true)
        XCTAssertEqual(write.options[.expirationDate] as? Date, controller.copyTime.addingTimeInterval(60))
    }

    @discardableResult
    private func stagePacket(_ id: String, in store: AppGroupRedPacketStore, ttl: TimeInterval = 60) throws -> StagedRedPacket {
        let now = Date().timeIntervalSince1970
        let packet = StagedRedPacket(
            id: id, packId: id, shareUrl: "https://example.invalid/claim#synthetic-\(id)", mode: "individual",
            network: "testnet", slotCount: 1, slotIndex: 0, amountDisplay: nil, symbol: nil, memo: nil,
            hasFeeDust: false, createdAtEpochSec: now, expiresAtEpochSec: now + ttl
        )
        try store.stage(packet, now: now)
        return packet
    }

    @MainActor
    private func button(_ identifier: String, in view: UIView) -> UIButton? {
        identifiedViews(identifier, in: view).compactMap { $0 as? UIButton }.first
    }

    @MainActor
    private func identifiedViews(_ identifier: String, in view: UIView) -> [UIView] {
        let matches = view.accessibilityIdentifier == identifier ? [view] : []
        return matches + view.subviews.flatMap { identifiedViews(identifier, in: $0) }
    }

    @MainActor
    private func drainMainQueue() {
        let drained = expectation(description: "Run pending main queue work")
        DispatchQueue.main.async { drained.fulfill() }
        wait(for: [drained], timeout: 2)
    }

    private final class ControllerProbe: MessagesViewController {
        var compact = false
        var canInsertDraft = true
        var selection: URL?
        var drafts: [MSMessage] = []
        var completeInsertion: ((Error?) -> Void)?
        var requestedStyles: [MSMessagesAppPresentationStyle] = []
        var openedURLs: [URL] = []
        var didAttemptOpen: (() -> Void)?
        let copyTime = Date(timeIntervalSince1970: 1_700_000_000)
        var pasteboardWrites: [(text: String, options: [UIPasteboard.OptionsKey: Any])] = []

        override func incomingSelectionURL(for conversation: MSConversation?) -> URL? { selection }
        override func showsCompactShelf() -> Bool { compact }
        override func pasteboardNow() -> Date { copyTime }

        override func writeClaimLinkToPasteboard(_ text: String, options: [UIPasteboard.OptionsKey: Any]) {
            pasteboardWrites.append((text, options))
        }

        override func makeDraftInserter() -> DraftInsertion? {
            guard canInsertDraft else { return nil }
            return { message, completion in
                self.drafts.append(message)
                self.completeInsertion = completion
            }
        }

        override func requestPresentationStyle(_ presentationStyle: MSMessagesAppPresentationStyle) {
            requestedStyles.append(presentationStyle)
        }

        override func openHostURL(_ url: URL, completion: @escaping (Bool) -> Void) -> Bool {
            openedURLs.append(url)
            completion(false)
            didAttemptOpen?()
            return true
        }
    }
}
