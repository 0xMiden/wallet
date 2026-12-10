import Messages
import UIKit

@objc(MessagesViewController)
public final class MessagesViewController: MSMessagesAppViewController {
    private let store = AppGroupRedPacketStore()
    private let resourceBundle = Bundle(for: MessagesViewController.self)
    private var stagedPackets: [StagedRedPacket] = []
    private var pendingSendPacketId: String?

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
        stagedPackets = store.listActive()
        rebuildUI(for: conversation)
    }

    public override func didSelect(_ message: MSMessage, conversation: MSConversation) {
        super.didSelect(message, conversation: conversation)
        stagedPackets = store.listActive()
        if message.url != nil, presentationStyle == .compact {
            requestPresentationStyle(.expanded)
        }
        rebuildUI(for: conversation)
    }

    public override func willTransition(to presentationStyle: MSMessagesAppPresentationStyle) {
        super.willTransition(to: presentationStyle)
        if let conversation = activeConversation {
            stagedPackets = store.listActive()
            rebuildUI(for: conversation)
        }
    }

    public override func didStartSending(_ message: MSMessage, conversation: MSConversation) {
        super.didStartSending(message, conversation: conversation)
        if let packetId = pendingSendPacketId {
            pendingSendPacketId = nil
            store.remove(id: packetId)
            stagedPackets = store.listActive()
            rebuildUI(for: conversation)
        }
    }

    public override func didCancelSending(_ message: MSMessage, conversation: MSConversation) {
        super.didCancelSending(message, conversation: conversation)
        pendingSendPacketId = nil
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

    private func rebuildUI(for conversation: MSConversation) {
        clearStackView()

        var hasIncomingCard = false
        if let incomingUrl = conversation.selectedMessage?.url,
           let parsed = ClaimPayloadCodec.parseUrl(incomingUrl.absoluteString)
        {
            hasIncomingCard = true
            stackView.addArrangedSubview(makeIncomingCard(parsed: parsed, url: incomingUrl))
        }

        if hasIncomingCard && stagedPackets.isEmpty {
            return
        }

        if presentationStyle == .compact {
            rebuildCompactShelf()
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

        for (idx, packet) in stagedPackets.enumerated() {
            stackView.addArrangedSubview(makeStagedPacketButton(packet: packet, index: idx))
        }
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

        if stagedPackets.isEmpty {
            stackView.addArrangedSubview(makeEmptyStateView())
            return
        }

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

        var sendConfig = UIButton.Configuration.filled()
        sendConfig.title = String(format: localized("red_packets_send_cta"), headline)
        sendConfig.baseBackgroundColor = Self.accentCrimson
        sendConfig.cornerStyle = .capsule
        sendConfig.buttonSize = .small

        let failureLabel = makeInsertFailureLabel()
        let sendBtn = UIButton(configuration: sendConfig, primaryAction: UIAction { [weak self] _ in
            let image = RedPacketCardRenderer.renderCardImage(
                headline: headline,
                slotSummary: slotsLabel,
                memo: packet.memo,
                network: packet.network,
                hasFeeDust: packet.hasFeeDust
            )
            self?.insertRedPacketMessage(
                packet: packet, image: image, headline: headline, slotsLabel: slotsLabel, failureLabel: failureLabel
            )
        })
        sendBtn.accessibilityIdentifier = "bread-extension-send-\(index)"
        sendBtn.titleLabel?.adjustsFontForContentSizeCategory = true

        let inner = UIStackView(arrangedSubviews: [titleLbl, subLbl, sendBtn, failureLabel])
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
        headlineLabel.text = parsed.formattedHeadline ?? localized("red_packets_sealed_gift_fallback")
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

        let candidateUrls = [
            URL(string: parsed.canonicalUrl),
            URL(string: parsed.appClaimUrl),
            url,
        ].compactMap { $0 }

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
        guard let context = extensionContext else {
            showOpenFallback(fallbackCopyText: fallbackCopyText, into: feedbackStack)
            return
        }
        context.open(nextUrl) { [weak self] opened in
            if opened { return }
            DispatchQueue.main.async {
                self?.openHostApp(urls: Array(urls.dropFirst()), fallbackCopyText: fallbackCopyText, feedbackStack: feedbackStack)
            }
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
                    UIPasteboard.general.string = copyText
                    var updated = copyBtn?.configuration ?? copyConfig
                    updated.title = self?.localized("red_packets_copied_claim_link")
                    copyBtn?.configuration = updated
                },
                for: .touchUpInside
            )
            feedbackStack.addArrangedSubview(copyBtn)
        }
    }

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
        config.title = String(format: localized("red_packets_send_full_cta"), headline)
        config.baseBackgroundColor = Self.accentCrimson
        config.cornerStyle = .capsule

        let failureLabel = makeInsertFailureLabel()
        let sendBtn = UIButton(configuration: config, primaryAction: UIAction { [weak self] _ in
            self?.insertRedPacketMessage(
                packet: packet, image: image, headline: headline, slotsLabel: slotsLabel, failureLabel: failureLabel
            )
        })
        sendBtn.accessibilityIdentifier = "bread-extension-send-\(index)"
        sendBtn.titleLabel?.adjustsFontForContentSizeCategory = true

        let stack = UIStackView(arrangedSubviews: [preview, sendBtn, failureLabel])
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

    private func makeInsertFailureLabel() -> UILabel {
        let label = UILabel()
        label.text = localized("red_packets_insert_failed")
        label.font = scaledFont(.caption1, weight: .regular, size: 12)
        label.adjustsFontForContentSizeCategory = true
        label.textColor = .secondaryLabel
        label.numberOfLines = 0
        label.isHidden = true
        return label
    }

    private func insertRedPacketMessage(
        packet: StagedRedPacket,
        image: UIImage,
        headline: String,
        slotsLabel: String,
        failureLabel: UILabel
    ) {
        guard let conversation = activeConversation,
              let shareUrl = URL(string: packet.shareUrl)
        else {
            failureLabel.isHidden = false
            return
        }
        failureLabel.isHidden = true

        let session = conversation.selectedMessage?.session ?? MSSession()
        let message = MSMessage(session: session)
        let layout = MSMessageTemplateLayout()
        layout.image = image
        layout.caption = String(format: localized("red_packets_caption_prefix"), headline)
        layout.subcaption = packet.memo ?? slotsLabel
        layout.trailingCaption = localized("red_packets_trailing_caption")
        message.layout = layout
        message.url = shareUrl
        message.summaryText = String(format: localized("red_packets_summary_prefix"), headline)

        conversation.insert(message) { [weak self] error in
            DispatchQueue.main.async {
                guard error == nil else {
                    failureLabel.isHidden = false
                    return
                }
                self?.pendingSendPacketId = packet.id
                self?.requestPresentationStyle(.compact)
            }
        }
    }

    private func makeEmptyStateView() -> UIView {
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
            self?.openHostApp(urls: [url], fallbackCopyText: url.absoluteString, feedbackStack: feedbackStack)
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
