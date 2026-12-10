import Messages
import UIKit

@objc(MessagesViewController)
public final class MessagesViewController: MSMessagesAppViewController {
    private let store = AppGroupRedPacketStore()
    private var stagedPackets: [StagedRedPacket] = []
    private var pendingSendPacketId: String?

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

            stackView.topAnchor.constraint(equalTo: scrollView.topAnchor, constant: 16),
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

    private func rebuildUI(for conversation: MSConversation) {
        for sub in stackView.arrangedSubviews {
            stackView.removeArrangedSubview(sub)
            sub.removeFromSuperview()
        }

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

        let header = UILabel()
        header.text = "Bread Red Packets"
        header.font = UIFont.systemFont(ofSize: 20, weight: .bold)
        stackView.addArrangedSubview(header)

        if stagedPackets.isEmpty {
            stackView.addArrangedSubview(makeEmptyStateView())
            return
        }

        for (idx, packet) in stagedPackets.enumerated() {
            stackView.addArrangedSubview(makeStagedPacketButton(packet: packet, index: idx))
        }
    }

    private func makeIncomingCard(parsed: DecodedClaimPayload, url: URL) -> UIView {
        let container = UIView()
        container.backgroundColor = UIColor(red: 0.99, green: 0.94, blue: 0.91, alpha: 1.0)
        container.layer.cornerRadius = 16
        container.layer.borderWidth = 1
        container.layer.borderColor = UIColor(red: 0.96, green: 0.31, blue: 0.11, alpha: 0.35).cgColor

        let headlineLabel = UILabel()
        headlineLabel.text = parsed.formattedHeadline ?? "Sealed Miden Gift"
        headlineLabel.font = UIFont.systemFont(ofSize: 18, weight: .heavy)

        let subLabel = UILabel()
        subLabel.text = parsed.memo.map { "\"\($0)\"" } ?? "Tap below to claim privately inside Bread"
        subLabel.font = UIFont.systemFont(ofSize: 13)
        subLabel.textColor = .secondaryLabel
        subLabel.numberOfLines = 0

        var config = UIButton.Configuration.filled()
        config.title = "Open in Bread"
        config.baseBackgroundColor = UIColor(red: 0.96, green: 0.31, blue: 0.11, alpha: 1.0)
        config.cornerStyle = .capsule

        let openBtn = UIButton(configuration: config, primaryAction: UIAction { [weak self] _ in
            guard let targetUrl = URL(string: parsed.appClaimUrl) ?? URL(string: parsed.canonicalUrl) ?? Optional(url) else {
                return
            }
            self?.extensionContext?.open(targetUrl, completionHandler: nil)
        })
        openBtn.accessibilityIdentifier = "bread-extension-open-claim"

        let inner = UIStackView(arrangedSubviews: [headlineLabel, subLabel, openBtn])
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

    private func makeStagedPacketButton(packet: StagedRedPacket, index: Int) -> UIView {
        let headline: String
        if let amt = packet.amountDisplay, let sym = packet.symbol, !amt.isEmpty, !sym.isEmpty {
            headline = "\(amt) \(sym)"
        } else {
            headline = "Sealed Bread Gift"
        }
        let slotsLabel = packet.mode == "group" && packet.slotCount > 1
            ? "\(packet.slotCount) slots available"
            : "Private gift link"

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

        let preview = UIImageView(image: image)
        preview.contentMode = .scaleAspectFit
        preview.layer.cornerRadius = 12
        preview.clipsToBounds = true
        preview.heightAnchor.constraint(equalToConstant: 140).isActive = true

        var config = UIButton.Configuration.filled()
        config.title = "Send \(headline) in iMessage"
        config.baseBackgroundColor = UIColor(red: 0.96, green: 0.31, blue: 0.11, alpha: 1.0)
        config.cornerStyle = .capsule

        let sendBtn = UIButton(configuration: config, primaryAction: UIAction { [weak self] _ in
            self?.insertRedPacketMessage(packet: packet, image: image, headline: headline, slotsLabel: slotsLabel)
        })
        sendBtn.accessibilityIdentifier = "bread-extension-send-\(index)"

        let stack = UIStackView(arrangedSubviews: [preview, sendBtn])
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
        packet: StagedRedPacket,
        image: UIImage,
        headline: String,
        slotsLabel: String
    ) {
        guard let conversation = activeConversation,
              let shareUrl = URL(string: packet.shareUrl)
        else {
            return
        }

        let session = conversation.selectedMessage?.session ?? MSSession()
        let message = MSMessage(session: session)
        let layout = MSMessageTemplateLayout()
        layout.image = image
        layout.caption = "Bread Red Packet · \(headline)"
        layout.subcaption = packet.memo ?? slotsLabel
        layout.trailingCaption = "Miden"
        message.layout = layout
        message.url = shareUrl
        message.summaryText = "Sent a \(headline) Bread Red Packet"

        conversation.insert(message) { [weak self] error in
            guard error == nil else { return }
            DispatchQueue.main.async {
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
        label.text = "No active Red Packets staged. Create one in Bread to send directly inside iMessage."
        label.font = UIFont.systemFont(ofSize: 14)
        label.textColor = .secondaryLabel
        label.numberOfLines = 0

        var config = UIButton.Configuration.filled()
        config.title = "Create in Bread"
        config.baseBackgroundColor = UIColor(red: 0.96, green: 0.31, blue: 0.11, alpha: 1.0)
        config.cornerStyle = .capsule

        let createBtn = UIButton(configuration: config, primaryAction: UIAction { [weak self] _ in
            guard let url = URL(string: "com.miden.wallet://red-packets/new?source=imessage") else { return }
            self?.extensionContext?.open(url, completionHandler: nil)
        })
        createBtn.accessibilityIdentifier = "bread-extension-create-cta"

        let stack = UIStackView(arrangedSubviews: [label, createBtn])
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
