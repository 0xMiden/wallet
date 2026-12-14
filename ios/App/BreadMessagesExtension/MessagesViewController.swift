import Messages
import UIKit
import notify

#if BREAD_MESSAGES_CONTROLLER_TESTS
@testable import App
#endif

#if !BREAD_MESSAGES_CONTROLLER_TESTS
@objc(MessagesViewController)
#endif
public class MessagesViewController: MSMessagesAppViewController {
    private let store: AppGroupRedPacketStore
    private let resourceBundle = Bundle(for: MessagesViewController.self)
    private var stagedPackets: [StagedRedPacket] = []
    private var shelfObserver: Int32?
    private var shelfIsActive = false
    private var shelfExpiryTimer: Timer?
    private var latestDraftAttempt: (id: UUID, packetId: String)?
    private var draftFeedbackNeedsAnnouncement = false

    private lazy var draftFeedback: UILabel = {
        let label = UILabel()
        label.font = scaledFont(.caption1, weight: .regular, size: 12)
        label.adjustsFontForContentSizeCategory = true
        label.textColor = .label
        label.numberOfLines = 0
        label.isAccessibilityElement = true
        label.isHidden = true
        return label
    }()

    init(store: AppGroupRedPacketStore) {
        self.store = store
        super.init(nibName: nil, bundle: nil)
    }

    public override init(nibName nibNameOrNil: String?, bundle nibBundleOrNil: Bundle?) {
        store = AppGroupRedPacketStore()
        super.init(nibName: nibNameOrNil, bundle: nibBundleOrNil)
    }

    public required init?(coder: NSCoder) {
        store = AppGroupRedPacketStore()
        super.init(coder: coder)
    }

    deinit {
        shelfExpiryTimer?.invalidate()
        if let shelfObserver { _ = notify_cancel(shelfObserver) }
    }

    private static let accentCrimson = UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 0.96, green: 0.36, blue: 0.16, alpha: 1.0)
            : UIColor(red: 0.89, green: 0.25, blue: 0.11, alpha: 1.0)
    }

    private static let envelopeSurfaceColor = UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 0.24, green: 0.08, blue: 0.07, alpha: 1.0)
            : UIColor(red: 0.99, green: 0.94, blue: 0.91, alpha: 1.0)
    }

    private static let envelopeBorderColor = UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 0.98, green: 0.72, blue: 0.30, alpha: 0.42)
            : UIColor(red: 0.89, green: 0.25, blue: 0.11, alpha: 0.35)
    }

    private static let goldBadgeColor = UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 0.99, green: 0.80, blue: 0.38, alpha: 1.0)
            : UIColor(red: 0.72, green: 0.42, blue: 0.04, alpha: 1.0)
    }

    private let stackView: UIStackView = {
        let sv = UIStackView()
        sv.axis = .vertical
        sv.spacing = 12
        sv.translatesAutoresizingMaskIntoConstraints = false
        return sv
    }()

    public override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = UIColor.systemBackground

        let scrollView = UIScrollView()
        scrollView.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(scrollView)
        scrollView.addSubview(stackView)

        NSLayoutConstraint.activate([
            scrollView.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            scrollView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            scrollView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            scrollView.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor),

            stackView.topAnchor.constraint(equalTo: scrollView.topAnchor, constant: 12),
            stackView.leadingAnchor.constraint(equalTo: scrollView.leadingAnchor, constant: 16),
            stackView.trailingAnchor.constraint(equalTo: scrollView.trailingAnchor, constant: -16),
            stackView.bottomAnchor.constraint(equalTo: scrollView.bottomAnchor, constant: -16),
            stackView.widthAnchor.constraint(equalTo: scrollView.widthAnchor, constant: -32),
        ])
    }

    public override func willBecomeActive(with conversation: MSConversation) {
        super.willBecomeActive(with: conversation)
        shelfIsActive = true
        if shelfObserver == nil {
            var token: Int32 = 0
            let status = notify_register_dispatch(AppGroupRedPacketStore.shelfDidChange, &token, .main) { [weak self] token in
                Task { @MainActor [weak self] in
                    guard let self, self.shelfObserver == token else { return }
                    let packets = self.store.listActive()
                    if packets != self.stagedPackets { self.renderShelf(packets, for: nil) }
                }
            }
            if status == UInt32(NOTIFY_STATUS_OK) { shelfObserver = token }
        }
        renderShelf(for: conversation)
    }

    public override func willResignActive(with conversation: MSConversation) {
        super.willResignActive(with: conversation)
        shelfIsActive = false
        shelfExpiryTimer?.invalidate()
        shelfExpiryTimer = nil
        if let shelfObserver { _ = notify_cancel(shelfObserver) }
        shelfObserver = nil
    }

    public override func didSelect(_ message: MSMessage, conversation: MSConversation) {
        super.didSelect(message, conversation: conversation)
        if message.url != nil, showsCompactShelf() {
            requestPresentationStyle(.expanded)
        }
        renderShelf(for: conversation)
    }

    public override func willTransition(to presentationStyle: MSMessagesAppPresentationStyle) {
        super.willTransition(to: presentationStyle)
        if let conversation = activeConversation {
            renderShelf(for: conversation)
        }
    }

    public override func didStartSending(_ message: MSMessage, conversation: MSConversation) {
        super.didStartSending(message, conversation: conversation)
        noteDraftDidStartSending(message, conversation: conversation)
    }

    func noteDraftDidStartSending(_ message: MSMessage, conversation: MSConversation? = nil) {
        guard let sentUrl = message.url else { return }
        do {
            try store.removeSentPacket(matching: sentUrl)
        } catch {
            NSLog("Failed to remove sent Red Packet from Messages shelf")
        }
        renderShelf(for: conversation)
    }

    typealias DraftInsertion = (MSMessage, @escaping (Error?) -> Void) -> Void

    func makeDraftInserter() -> DraftInsertion? {
        guard let conversation = activeConversation else { return nil }
        return { message, completion in
            conversation.insert(message, completionHandler: completion)
        }
    }

    func incomingSelectionURL(for conversation: MSConversation?) -> URL? {
        (conversation ?? activeConversation)?.selectedMessage?.url
    }

    func showsCompactShelf() -> Bool {
        presentationStyle == .compact
    }

    func openHostURL(_ url: URL, completion: @escaping (Bool) -> Void) -> Bool {
        guard let context = extensionContext else { return false }
        context.open(url, completionHandler: completion)
        return true
    }

    private func localized(_ key: String) -> String {
        NSLocalizedString(key, tableName: nil, bundle: resourceBundle, value: key, comment: "")
    }

    private func scaledFont(_ style: UIFont.TextStyle, weight: UIFont.Weight, size: CGFloat) -> UIFont {
        UIFontMetrics(forTextStyle: style).scaledFont(for: .systemFont(ofSize: size, weight: weight))
    }

    private func packetDisplayStrings(_ packet: StagedRedPacket) -> (headline: String, slotsLabel: String) {
        let headline: String
        if let amt = packet.amountDisplay, let sym = packet.symbol, !amt.isEmpty, !sym.isEmpty {
            headline = "\(amt) \(sym)"
        } else {
            headline = localized("red_packets_sealed_bread_gift")
        }
        let slotsLabel = packet.mode == "group" && packet.slotCount > 1
            ? String(format: localized("red_packets_slots_available"), packet.slotCount)
            : localized("red_packets_private_gift_link")
        return (headline, slotsLabel)
    }

    private func clearStackView() {
        for sub in stackView.arrangedSubviews {
            stackView.removeArrangedSubview(sub)
            sub.removeFromSuperview()
        }
    }

    func renderShelf(for conversation: MSConversation? = nil) {
        renderShelf(store.listActive(), for: conversation)
    }

    private func renderShelf(_ packets: [StagedRedPacket], for conversation: MSConversation?) {
        stagedPackets = packets
        scheduleShelfExpiry()
        clearStackView()
        if let attempt = latestDraftAttempt, !packets.contains(where: { $0.id == attempt.packetId }) {
            latestDraftAttempt = nil
            clearDraftFeedback()
        }
        defer { announceDraftFeedbackIfVisible() }

        var hasIncomingCard = false
        if let incomingUrl = incomingSelectionURL(for: conversation),
           let parsed = ClaimPayloadCodec.parseUrl(incomingUrl.absoluteString)
        {
            hasIncomingCard = true
            stackView.addArrangedSubview(makeIncomingCard(parsed: parsed, url: incomingUrl))
        }

        if hasIncomingCard && stagedPackets.isEmpty {
            return
        }

        if showsCompactShelf() {
            if stagedPackets.isEmpty {
                stackView.addArrangedSubview(makeEmptyStateView(copyCreateLinkOnFailure: true))
            } else {
                rebuildCompactShelf()
            }
            return
        }

        let header = UILabel()
        header.text = localized("red_packets_title")
        header.font = scaledFont(.title3, weight: .bold, size: 20)
        header.adjustsFontForContentSizeCategory = true
        header.textColor = .label
        stackView.addArrangedSubview(header)

        if stagedPackets.isEmpty {
            stackView.addArrangedSubview(makeEmptyStateView())
            return
        }

        stackView.addArrangedSubview(draftFeedback)
        for (idx, packet) in stagedPackets.enumerated() {
            stackView.addArrangedSubview(makeStagedPacketButton(packet: packet, index: idx))
        }
    }

    private func scheduleShelfExpiry() {
        shelfExpiryTimer?.invalidate()
        shelfExpiryTimer = nil
        guard shelfIsActive, let nextExpiry = stagedPackets.map(\.expiresAtEpochSec).min() else { return }
        let timer = Timer(fire: Date(timeIntervalSince1970: nextExpiry), interval: 0, repeats: false) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, self.shelfIsActive else { return }
                self.renderShelf()
            }
        }
        shelfExpiryTimer = timer
        RunLoop.main.add(timer, forMode: .common)
    }

    private func rebuildCompactShelf() {
        let titleRow = UIStackView()
        titleRow.axis = .horizontal
        titleRow.alignment = .center
        titleRow.spacing = 8

        let header = UILabel()
        header.text = localized("red_packets_title")
        header.font = scaledFont(.headline, weight: .bold, size: 16)
        header.adjustsFontForContentSizeCategory = true
        header.textColor = .label

        var newConfig = UIButton.Configuration.tinted()
        newConfig.title = localized("red_packets_new_pill")
        newConfig.baseBackgroundColor = Self.accentCrimson
        newConfig.baseForegroundColor = Self.accentCrimson
        newConfig.cornerStyle = .capsule
        newConfig.contentInsets = NSDirectionalEdgeInsets(top: 5, leading: 10, bottom: 5, trailing: 10)

        let feedbackStack = UIStackView()
        feedbackStack.axis = .vertical
        feedbackStack.spacing = 6

        let newBtn = UIButton(configuration: newConfig, primaryAction: UIAction { [weak self] _ in
            guard let createUrl = URL(string: "com.miden.wallet://red-packets/new?source=imessage") else { return }
            self?.openHostApp(urls: [createUrl], fallbackCopyText: createUrl.absoluteString, feedbackStack: feedbackStack)
        })
        newBtn.accessibilityIdentifier = "bread-extension-create-cta"
        newBtn.titleLabel?.adjustsFontForContentSizeCategory = true
        newBtn.setContentHuggingPriority(.required, for: .horizontal)

        titleRow.addArrangedSubview(header)
        titleRow.addArrangedSubview(newBtn)
        stackView.addArrangedSubview(titleRow)
        stackView.addArrangedSubview(feedbackStack)
        stackView.addArrangedSubview(draftFeedback)

        let horizontalScroll = UIScrollView()
        horizontalScroll.showsHorizontalScrollIndicator = false
        horizontalScroll.translatesAutoresizingMaskIntoConstraints = false

        let chipRow = UIStackView()
        chipRow.axis = .horizontal
        chipRow.spacing = 10
        chipRow.translatesAutoresizingMaskIntoConstraints = false
        horizontalScroll.addSubview(chipRow)

        NSLayoutConstraint.activate([
            chipRow.topAnchor.constraint(equalTo: horizontalScroll.topAnchor),
            chipRow.leadingAnchor.constraint(equalTo: horizontalScroll.leadingAnchor),
            chipRow.trailingAnchor.constraint(equalTo: horizontalScroll.trailingAnchor),
            chipRow.bottomAnchor.constraint(equalTo: horizontalScroll.bottomAnchor),
            chipRow.heightAnchor.constraint(equalTo: horizontalScroll.heightAnchor),
            horizontalScroll.heightAnchor.constraint(greaterThanOrEqualToConstant: 86),
        ])

        for (idx, packet) in stagedPackets.enumerated() {
            chipRow.addArrangedSubview(makeCompactChip(packet: packet, index: idx))
        }
        stackView.addArrangedSubview(horizontalScroll)
    }

    private func makeCompactChip(packet: StagedRedPacket, index: Int) -> UIView {
        let (headline, slotsLabel) = packetDisplayStrings(packet)
        let card = UIView()
        card.backgroundColor = Self.envelopeSurfaceColor
        card.layer.cornerRadius = 14
        card.layer.borderWidth = 1
        card.layer.borderColor = Self.envelopeBorderColor.cgColor
        card.widthAnchor.constraint(greaterThanOrEqualToConstant: 175).isActive = true

        let titleLbl = UILabel()
        titleLbl.text = headline
        titleLbl.font = scaledFont(.subheadline, weight: .bold, size: 15)
        titleLbl.adjustsFontForContentSizeCategory = true
        titleLbl.textColor = .label

        let subLbl = UILabel()
        subLbl.text = slotsLabel
        subLbl.font = scaledFont(.caption1, weight: .medium, size: 12)
        subLbl.adjustsFontForContentSizeCategory = true
        subLbl.textColor = Self.goldBadgeColor

        var addConfig = UIButton.Configuration.filled()
        addConfig.title = localized("red_packets_add_to_message")
        addConfig.baseBackgroundColor = Self.accentCrimson
        addConfig.cornerStyle = .capsule
        addConfig.buttonSize = .small

        let addButton = UIButton(configuration: addConfig, primaryAction: UIAction { [weak self] _ in
            guard let self else { return }
            let image = RedPacketCardRenderer.renderCardImage(
                headline: headline,
                slotSummary: slotsLabel,
                memo: packet.memo,
                network: packet.network,
                hasFeeDust: packet.hasFeeDust
            )
            self.insertRedPacketMessage(
                packet: packet, image: image, headline: headline, slotsLabel: slotsLabel
            )
        })
        addButton.accessibilityIdentifier = "bread-extension-send-\(index)"
        addButton.accessibilityLabel = String(format: localized("red_packets_add_gift_to_message"), headline)
        addButton.titleLabel?.adjustsFontForContentSizeCategory = true

        let inner = UIStackView(arrangedSubviews: [titleLbl, subLbl, addButton])
        inner.axis = .vertical
        inner.spacing = 4
        inner.translatesAutoresizingMaskIntoConstraints = false
        card.addSubview(inner)
        NSLayoutConstraint.activate([
            inner.topAnchor.constraint(equalTo: card.topAnchor, constant: 10),
            inner.leadingAnchor.constraint(equalTo: card.leadingAnchor, constant: 12),
            inner.trailingAnchor.constraint(equalTo: card.trailingAnchor, constant: -12),
            inner.bottomAnchor.constraint(equalTo: card.bottomAnchor, constant: -10),
        ])
        return card
    }

    private func makeIncomingCard(parsed: DecodedClaimPayload, url: URL) -> UIView {
        let container = UIView()
        container.backgroundColor = Self.envelopeSurfaceColor
        container.layer.cornerRadius = 16
        container.layer.borderWidth = 1
        container.layer.borderColor = Self.envelopeBorderColor.cgColor

        let headlineLabel = UILabel()
        headlineLabel.text = parsed.unverifiedHeadline(format: localized("red_packets_unverified_preview"))
            ?? localized("red_packets_sealed_gift_fallback")
        headlineLabel.font = scaledFont(.title3, weight: .heavy, size: 18)
        headlineLabel.adjustsFontForContentSizeCategory = true
        headlineLabel.textColor = .label
        headlineLabel.numberOfLines = 0

        let subLabel = UILabel()
        subLabel.text = parsed.memo.map { "\"\($0)\"" } ?? localized("red_packets_incoming_subtitle")
        subLabel.font = scaledFont(.footnote, weight: .regular, size: 13)
        subLabel.adjustsFontForContentSizeCategory = true
        subLabel.textColor = .secondaryLabel
        subLabel.numberOfLines = 0

        let feedbackStack = UIStackView()
        feedbackStack.axis = .vertical
        feedbackStack.spacing = 6

        var config = UIButton.Configuration.filled()
        config.title = localized("red_packets_open_in_bread")
        config.baseBackgroundColor = Self.accentCrimson
        config.cornerStyle = .capsule

        let candidateUrls = parsed.handoffURLs(selectedMessageURL: url)

        let openBtn = UIButton(configuration: config, primaryAction: UIAction { [weak self] _ in
            self?.openHostApp(urls: candidateUrls, fallbackCopyText: parsed.canonicalUrl, feedbackStack: feedbackStack)
        })
        openBtn.accessibilityIdentifier = "bread-extension-open-claim"
        openBtn.titleLabel?.adjustsFontForContentSizeCategory = true

        let inner = UIStackView(arrangedSubviews: [headlineLabel, subLabel, openBtn, feedbackStack])
        inner.axis = .vertical
        inner.spacing = 8
        inner.translatesAutoresizingMaskIntoConstraints = false
        container.addSubview(inner)
        NSLayoutConstraint.activate([
            inner.topAnchor.constraint(equalTo: container.topAnchor, constant: 14),
            inner.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: 14),
            inner.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -14),
            inner.bottomAnchor.constraint(equalTo: container.bottomAnchor, constant: -14),
        ])
        return container
    }

    private func openHostApp(urls: [URL], fallbackCopyText: String?, feedbackStack: UIStackView) {
        guard let nextUrl = urls.first else {
            showOpenFallback(fallbackCopyText: fallbackCopyText, into: feedbackStack)
            return
        }
        let attempted = openHostURL(nextUrl) { [weak self] opened in
            if opened { return }
            DispatchQueue.main.async {
                self?.openHostApp(urls: Array(urls.dropFirst()), fallbackCopyText: fallbackCopyText, feedbackStack: feedbackStack)
            }
        }
        if !attempted {
            showOpenFallback(fallbackCopyText: fallbackCopyText, into: feedbackStack)
        }
    }

    private func showOpenFallback(fallbackCopyText: String?, into feedbackStack: UIStackView) {
        for sub in feedbackStack.arrangedSubviews {
            feedbackStack.removeArrangedSubview(sub)
            sub.removeFromSuperview()
        }

        let notice = UILabel()
        notice.text = localized("red_packets_open_fallback_notice")
        notice.font = scaledFont(.caption1, weight: .regular, size: 12)
        notice.adjustsFontForContentSizeCategory = true
        notice.textColor = .secondaryLabel
        notice.numberOfLines = 0
        feedbackStack.addArrangedSubview(notice)

        if let copyText = fallbackCopyText, !copyText.isEmpty {
            var copyConfig = UIButton.Configuration.tinted()
            copyConfig.title = localized("red_packets_copy_claim_link")
            copyConfig.baseBackgroundColor = Self.accentCrimson
            copyConfig.baseForegroundColor = Self.accentCrimson
            copyConfig.cornerStyle = .capsule
            copyConfig.buttonSize = .small

            let copyBtn = UIButton(configuration: copyConfig)
            copyBtn.accessibilityIdentifier = "bread-extension-copy-fallback"
            copyBtn.titleLabel?.adjustsFontForContentSizeCategory = true
            copyBtn.addAction(
                UIAction { [weak self, weak copyBtn] _ in
                    guard let self else { return }
                    self.writeClaimLinkToPasteboard(copyText, options: [
                        .localOnly: true,
                        .expirationDate: self.pasteboardNow().addingTimeInterval(60),
                    ])
                    var updated = copyBtn?.configuration ?? copyConfig
                    updated.title = self.localized("red_packets_copied_claim_link")
                    copyBtn?.configuration = updated
                },
                for: .touchUpInside
            )
            feedbackStack.addArrangedSubview(copyBtn)
        }
    }

    func writeClaimLinkToPasteboard(_ text: String, options: [UIPasteboard.OptionsKey: Any]) {
        UIPasteboard.general.setItems([["public.utf8-plain-text": text]], options: options)
    }

    func pasteboardNow() -> Date { Date() }

    private func makeStagedPacketButton(packet: StagedRedPacket, index: Int) -> UIView {
        let (headline, slotsLabel) = packetDisplayStrings(packet)

        let image = RedPacketCardRenderer.renderCardImage(
            headline: headline,
            slotSummary: slotsLabel,
            memo: packet.memo,
            network: packet.network,
            hasFeeDust: packet.hasFeeDust
        )

        let card = UIView()
        card.backgroundColor = UIColor.secondarySystemBackground
        card.layer.cornerRadius = 16
        card.layer.borderWidth = 1
        card.layer.borderColor = Self.envelopeBorderColor.cgColor

        let preview = UIImageView(image: image)
        preview.contentMode = .scaleAspectFit
        preview.layer.cornerRadius = 12
        preview.clipsToBounds = true
        preview.heightAnchor.constraint(equalToConstant: 140).isActive = true

        var config = UIButton.Configuration.filled()
        config.title = localized("red_packets_add_to_message")
        config.baseBackgroundColor = Self.accentCrimson
        config.cornerStyle = .capsule

        let addButton = UIButton(configuration: config, primaryAction: UIAction { [weak self] _ in
            guard let self else { return }
            self.insertRedPacketMessage(
                packet: packet, image: image, headline: headline, slotsLabel: slotsLabel
            )
        })
        addButton.accessibilityIdentifier = "bread-extension-send-\(index)"
        addButton.accessibilityLabel = String(format: localized("red_packets_add_gift_to_message"), headline)
        addButton.titleLabel?.adjustsFontForContentSizeCategory = true

        let stack = UIStackView(arrangedSubviews: [preview, addButton])
        stack.axis = .vertical
        stack.spacing = 10
        stack.translatesAutoresizingMaskIntoConstraints = false
        card.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.topAnchor.constraint(equalTo: card.topAnchor, constant: 12),
            stack.leadingAnchor.constraint(equalTo: card.leadingAnchor, constant: 12),
            stack.trailingAnchor.constraint(equalTo: card.trailingAnchor, constant: -12),
            stack.bottomAnchor.constraint(equalTo: card.bottomAnchor, constant: -12),
        ])
        return card
    }

    private func insertRedPacketMessage(
        packet stagedPacket: StagedRedPacket,
        image: UIImage,
        headline: String,
        slotsLabel: String
    ) {
        let attempt = UUID()
        latestDraftAttempt = (attempt, stagedPacket.id)
        clearDraftFeedback()

        guard let insertDraft = makeDraftInserter() else {
            showDraftFeedback("red_packets_add_no_conversation")
            return
        }
        let authorized = store.withPacketForInsertion(stagedPacket) { packet, completion in
            guard let shareUrl = URL(string: packet.shareUrl) else {
                showDraftFeedback("red_packets_add_failed")
                return
            }

            let layout = MSMessageTemplateLayout()
            layout.image = image
            layout.caption = String(format: localized("red_packets_caption_prefix"), headline)
            layout.subcaption = packet.memo ?? slotsLabel
            layout.trailingCaption = localized("red_packets_trailing_caption")
            let message = RedPacketCardRenderer.makeMessage(
                url: shareUrl,
                layout: layout,
                summary: String(format: localized("red_packets_summary_prefix"), headline)
            )

            insertDraft(message) { [weak self] error in
                completion(error)
                guard error != nil else { return }
                DispatchQueue.main.async { [weak self] in
                    guard let self, self.latestDraftAttempt?.id == attempt else { return }
                    self.showDraftFeedback("red_packets_add_failed")
                }
            }
        } didInsert: { [weak self] _ in
            DispatchQueue.main.async {
                self?.requestPresentationStyle(.compact)
            }
        }
        if !authorized {
            renderShelf()
        }
    }

    private func clearDraftFeedback() {
        draftFeedback.text = nil
        draftFeedback.accessibilityIdentifier = nil
        draftFeedback.isHidden = true
        draftFeedbackNeedsAnnouncement = false
    }

    private func showDraftFeedback(_ key: String) {
        draftFeedback.text = localized(key)
        draftFeedback.accessibilityIdentifier = "bread-extension-add-feedback"
        draftFeedback.isHidden = false
        draftFeedbackNeedsAnnouncement = true
        announceDraftFeedbackIfVisible()
    }

    private func announceDraftFeedbackIfVisible() {
        guard shelfIsActive, draftFeedbackNeedsAnnouncement, draftFeedback.isDescendant(of: stackView) else { return }
        draftFeedbackNeedsAnnouncement = false
        UIAccessibility.post(notification: .announcement, argument: draftFeedback.text)
    }

    private func makeEmptyStateView(copyCreateLinkOnFailure: Bool = false) -> UIView {
        let box = UIView()
        box.backgroundColor = UIColor.secondarySystemBackground
        box.layer.cornerRadius = 16

        let label = UILabel()
        label.text = localized("red_packets_empty_state")
        label.font = scaledFont(.subheadline, weight: .regular, size: 14)
        label.adjustsFontForContentSizeCategory = true
        label.textColor = .secondaryLabel
        label.numberOfLines = 0

        let feedbackStack = UIStackView()
        feedbackStack.axis = .vertical
        feedbackStack.spacing = 6

        var config = UIButton.Configuration.filled()
        config.title = localized("red_packets_create_in_bread")
        config.baseBackgroundColor = Self.accentCrimson
        config.cornerStyle = .capsule

        let createBtn = UIButton(configuration: config, primaryAction: UIAction { [weak self] _ in
            guard let url = URL(string: "com.miden.wallet://red-packets/new?source=imessage") else { return }
            self?.openHostApp(
                urls: [url],
                fallbackCopyText: copyCreateLinkOnFailure ? url.absoluteString : nil,
                feedbackStack: feedbackStack
            )
        })
        createBtn.accessibilityIdentifier = "bread-extension-create-cta"
        createBtn.titleLabel?.adjustsFontForContentSizeCategory = true

        let stack = UIStackView(arrangedSubviews: [label, createBtn, feedbackStack])
        stack.axis = .vertical
        stack.spacing = 12
        stack.translatesAutoresizingMaskIntoConstraints = false
        box.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.topAnchor.constraint(equalTo: box.topAnchor, constant: 14),
            stack.leadingAnchor.constraint(equalTo: box.leadingAnchor, constant: 14),
            stack.trailingAnchor.constraint(equalTo: box.trailingAnchor, constant: -14),
            stack.bottomAnchor.constraint(equalTo: box.bottomAnchor, constant: -14),
        ])
        return box
    }
}
