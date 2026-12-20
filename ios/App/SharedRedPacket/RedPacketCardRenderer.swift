import CoreGraphics
import Foundation
import Messages
import UIKit

public enum RedPacketCardRenderer {
    static func makeMessage(url: URL, layout: MSMessageTemplateLayout, summary: String) -> MSMessage {
        // A new gift must not update an earlier card in the conversation.
        let message = MSMessage(session: MSSession())
        message.url = url
        message.layout = layout
        message.summaryText = summary
        return message
    }

    public static func renderCardImage(
        headline: String,
        slotSummary: String,
        memo: String?,
        network: String?,
        hasFeeDust: Bool,
        size: CGSize = CGSize(width: 300, height: 190)
    ) -> UIImage {
        let format = UIGraphicsImageRendererFormat()
        format.scale = 3.0
        format.opaque = true

        let renderer = UIGraphicsImageRenderer(size: size, format: format)
        return renderer.image { ctx in
            let cg = ctx.cgContext
            let rect = CGRect(origin: .zero, size: size)

            // Deep crimson-orange Bread gradient backdrop
            let colors = [
                UIColor(red: 0.72, green: 0.11, blue: 0.09, alpha: 1.0).cgColor,
                UIColor(red: 0.96, green: 0.31, blue: 0.11, alpha: 1.0).cgColor,
            ] as CFArray
            if let gradient = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: colors, locations: [0.0, 1.0]) {
                cg.drawLinearGradient(gradient, start: .zero, end: CGPoint(x: rect.maxX, y: rect.maxY), options: [])
            } else {
                UIColor(red: 0.85, green: 0.2, blue: 0.1, alpha: 1.0).setFill()
                cg.fill(rect)
            }

            // Soft gold flap curve at top of the envelope
            let flapPath = UIBezierPath()
            flapPath.move(to: CGPoint(x: 0, y: 0))
            flapPath.addLine(to: CGPoint(x: size.width, y: 0))
            flapPath.addLine(to: CGPoint(x: size.width, y: 48))
            flapPath.addQuadCurve(to: CGPoint(x: 0, y: 48), controlPoint: CGPoint(x: size.width * 0.5, y: 84))
            flapPath.close()
            UIColor(red: 0.99, green: 0.78, blue: 0.35, alpha: 0.22).setFill()
            flapPath.fill()

            // Gold circular Bread seal coin
            let sealSize: CGFloat = 42
            let sealRect = CGRect(
                x: (size.width - sealSize) * 0.5,
                y: 44,
                width: sealSize,
                height: sealSize
            )
            UIColor(red: 0.98, green: 0.78, blue: 0.34, alpha: 1.0).setFill()
            cg.fillEllipse(in: sealRect)

            let sealTitle: NSString = "B"
            let sealAttrs: [NSAttributedString.Key: Any] = [
                .font: UIFont.systemFont(ofSize: 20, weight: .black),
                .foregroundColor: UIColor(red: 0.56, green: 0.11, blue: 0.05, alpha: 1.0),
            ]
            let sealTextSize = sealTitle.size(withAttributes: sealAttrs)
            sealTitle.draw(
                at: CGPoint(
                    x: sealRect.midX - sealTextSize.width * 0.5,
                    y: sealRect.midY - sealTextSize.height * 0.5
                ),
                withAttributes: sealAttrs
            )

            // Network badge in top-right if non-mainnet
            if let net = network, !net.isEmpty, net.lowercased() != "mainnet" {
                let badgeText = net.uppercased() as NSString
                let badgeAttrs: [NSAttributedString.Key: Any] = [
                    .font: UIFont.systemFont(ofSize: 10, weight: .bold),
                    .foregroundColor: UIColor.white.withAlphaComponent(0.9),
                ]
                let bSize = badgeText.size(withAttributes: badgeAttrs)
                let bRect = CGRect(x: size.width - bSize.width - 24, y: 12, width: bSize.width + 12, height: 18)
                UIColor.black.withAlphaComponent(0.25).setFill()
                UIBezierPath(roundedRect: bRect, cornerRadius: 9).fill()
                badgeText.draw(at: CGPoint(x: bRect.minX + 6, y: bRect.minY + 3), withAttributes: badgeAttrs)
            }

            let centerParagraph = NSMutableParagraphStyle()
            centerParagraph.alignment = .center
            centerParagraph.lineBreakMode = .byTruncatingTail

            // Amount headline
            let headlineAttrs: [NSAttributedString.Key: Any] = [
                .font: UIFont.systemFont(ofSize: 23, weight: .heavy),
                .foregroundColor: UIColor.white,
                .paragraphStyle: centerParagraph,
            ]
            (headline as NSString).draw(
                in: CGRect(x: 16, y: 96, width: size.width - 32, height: 30),
                withAttributes: headlineAttrs
            )

            // Subtitle: slots + optional claim fee dust indicator
            let metaText = hasFeeDust ? "\(slotSummary) · Includes claim fee dust" : slotSummary
            let metaAttrs: [NSAttributedString.Key: Any] = [
                .font: UIFont.systemFont(ofSize: 12, weight: .semibold),
                .foregroundColor: UIColor(white: 1.0, alpha: 0.88),
                .paragraphStyle: centerParagraph,
            ]
            (metaText as NSString).draw(
                in: CGRect(x: 16, y: 130, width: size.width - 32, height: 18),
                withAttributes: metaAttrs
            )

            if let memo = memo, !memo.isEmpty {
                let memoAttrs: [NSAttributedString.Key: Any] = [
                    .font: UIFont.italicSystemFont(ofSize: 12),
                    .foregroundColor: UIColor(red: 1.0, green: 0.94, blue: 0.78, alpha: 0.95),
                    .paragraphStyle: centerParagraph,
                ]
                ("\"\(memo)\"" as NSString).draw(
                    in: CGRect(x: 20, y: 152, width: size.width - 40, height: 20),
                    withAttributes: memoAttrs
                )
            }
        }
    }
}
