import Foundation

public enum ClaimPacketMode: String, Codable, Equatable {
    case group
    case individual
}

public enum ClaimPacketNetwork: String, Codable, Equatable {
    case mainnet
    case testnet
    case devnet
    case local
}

public struct DecodedClaimPayload: Equatable {
    public let canonicalUrl: String
    public let appClaimUrl: String
    public let mode: ClaimPacketMode
    public let network: ClaimPacketNetwork
    public let equalSplit: Bool
    public let slotCount: Int
    public let slotIndex: Int
    public let createdAtBlock: UInt32
    public let reclaimHeight: UInt32
    public let senderAccountIdHex: String
    public let faucetIdHex: String
    public let feeDustFaucetIdHex: String?
    public let feeDustPerSlot: UInt64?
    public let amounts: [UInt64]
    public let totalAmount: UInt64
    public let keyBytes: Data
    public let previewSymbol: String?
    public let previewDecimals: Int?
    public let memo: String?

    func handoffURLs(selectedMessageURL: URL) -> [URL] {
        [URL(string: canonicalUrl), URL(string: appClaimUrl), selectedMessageURL].compactMap { $0 }
    }

    func unverifiedHeadline(format: String) -> String? {
        guard let symbol = previewSymbol, let decimals = previewDecimals else { return nil }
        let amount = ClaimPayloadCodec.formatAmount(totalAmount, decimals: decimals)
        return String(format: format, "\(amount) \(symbol)")
    }
}

public enum ClaimPayloadCodec {
    public static let version: Int = 1
    public static let canonicalBaseUrl = "https://bread.miden.xyz/claim"
    public static let maxPayloadBytes = 512
    public static let maxBase64UrlLength = 684
    public static let maxSlots = 20
    public static let maxMemoUtf8Bytes = 64
    public static let maxSymbolUtf8Bytes = 12
    public static let maxPreviewDecimals = 18

    private static let flagIndividual: UInt8 = 0x01
    private static let flagHasFeeDust: UInt8 = 0x02
    private static let flagHasMemo: UInt8 = 0x04
    private static let flagEqualSplit: UInt8 = 0x08
    private static let flagHasPreviewMeta: UInt8 = 0x10
    private static let networkMask: UInt8 = 0xE0
    private static let networkShift: UInt8 = 5

    public static func decodeBase64Url(_ encoded: String) -> Data? {
        guard !encoded.isEmpty, encoded.count <= maxBase64UrlLength else { return nil }
        for scalar in encoded.unicodeScalars {
            let v = scalar.value
            let valid =
                (v >= 0x41 && v <= 0x5A) ||
                (v >= 0x61 && v <= 0x7A) ||
                (v >= 0x30 && v <= 0x39) ||
                v == 0x2D ||
                v == 0x5F
            if !valid { return nil }
        }
        var b64 = encoded
            .replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/")
        let rem = b64.count % 4
        if rem == 1 { return nil }
        if rem > 0 {
            b64 += String(repeating: "=", count: 4 - rem)
        }
        guard let data = Data(base64Encoded: b64), data.count <= maxPayloadBytes else {
            return nil
        }
        return data
    }

    public static func parseUrl(_ rawUrl: String) -> DecodedClaimPayload? {
        let trimmed = rawUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }

        let fragment: String
        if trimmed.hasPrefix("#") {
            fragment = String(trimmed.dropFirst())
        } else {
            guard let url = URL(string: trimmed),
                  let scheme = url.scheme?.lowercased(),
                  url.user == nil,
                  url.password == nil,
                  url.port == nil,
                  url.query == nil
            else {
                return nil
            }
            if scheme == "https" {
                guard url.host?.lowercased() == "bread.miden.xyz", url.path == "/claim" else {
                    return nil
                }
            } else if scheme == "com.miden.wallet" {
                let validPath = url.path.isEmpty || url.path == "/"
                guard url.host?.lowercased() == "claim", validPath else {
                    return nil
                }
            } else {
                return nil
            }
            guard let frag = url.fragment, !frag.isEmpty else {
                return nil
            }
            fragment = frag
        }

        var items: [String: String] = [:]
        for pair in fragment.split(separator: "&", omittingEmptySubsequences: true) {
            let parts = pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
            guard parts.count == 2 else { continue }
            let key = String(parts[0])
            let value = String(parts[1]).removingPercentEncoding ?? String(parts[1])
            if items[key] == nil {
                items[key] = value
            }
        }

        guard items["v"] == String(version), let rawPayload = items["p"],
              let bytes = decodeBase64Url(rawPayload)
        else {
            return nil
        }

        var appUrlComponents = URLComponents()
        appUrlComponents.scheme = "com.miden.wallet"
        appUrlComponents.host = "claim"
        appUrlComponents.fragment = "v=1&p=\(rawPayload)"
        let appClaimUrl = appUrlComponents.string ?? "com.miden.wallet://claim#v=1&p=\(rawPayload)"

        return decodeBytes(bytes, canonicalUrl: "\(canonicalBaseUrl)#v=1&p=\(rawPayload)", appClaimUrl: appClaimUrl)
    }

    public static func crc16CcittFalse(_ bytes: [UInt8]) -> UInt16 {
        var crc: UInt16 = 0xFFFF
        for b in bytes {
            crc ^= UInt16(b) << 8
            for _ in 0..<8 {
                if (crc & 0x8000) != 0 {
                    crc = (crc << 1) ^ 0x1021
                } else {
                    crc <<= 1
                }
            }
        }
        return crc
    }

    public static func decodeBytes(
        _ data: Data,
        canonicalUrl: String,
        appClaimUrl: String = ""
    ) -> DecodedClaimPayload? {
        let rawBytes = [UInt8](data)
        guard rawBytes.count >= 46, rawBytes.count <= maxPayloadBytes else { return nil }
        let bodyEnd = rawBytes.count - 2
        let bytes = Array(rawBytes[0..<bodyEnd])
        let expectedCrc = (UInt16(rawBytes[bodyEnd]) << 8) | UInt16(rawBytes[bodyEnd + 1])
        guard crc16CcittFalse(bytes) == expectedCrc else { return nil }

        var offset = 0
        func readU8() -> UInt8? {
            guard offset < bytes.count else { return nil }
            let val = bytes[offset]
            offset += 1
            return val
        }
        func readU32BE() -> UInt32? {
            guard offset + 4 <= bytes.count else { return nil }
            let val =
                (UInt32(bytes[offset]) << 24) |
                (UInt32(bytes[offset + 1]) << 16) |
                (UInt32(bytes[offset + 2]) << 8) |
                UInt32(bytes[offset + 3])
            offset += 4
            return val
        }
        func readU64BE() -> UInt64? {
            guard offset + 8 <= bytes.count else { return nil }
            var val: UInt64 = 0
            for i in 0..<8 {
                val = (val << 8) | UInt64(bytes[offset + i])
            }
            offset += 8
            return val
        }
        func readData(_ count: Int) -> Data? {
            guard count >= 0, offset + count <= bytes.count else { return nil }
            let slice = Data(bytes[offset..<(offset + count)])
            offset += count
            return slice
        }

        guard let ver = readU8(), Int(ver) == version,
              let flags = readU8(),
              let rawSlotCount = readU8(),
              let rawSlotIndex = readU8()
        else {
            return nil
        }

        let individual = (flags & flagIndividual) != 0
        let hasFeeDust = (flags & flagHasFeeDust) != 0
        let hasMemo = (flags & flagHasMemo) != 0
        let equalSplit = (flags & flagEqualSplit) != 0
        let hasPreviewMeta = (flags & flagHasPreviewMeta) != 0

        let networkCode = (flags & networkMask) >> networkShift
        let network: ClaimPacketNetwork
        switch networkCode {
        case 0: network = .mainnet
        case 1: network = .testnet
        case 2: network = .devnet
        case 3: network = .local
        default: return nil
        }

        let slotCount = Int(rawSlotCount)
        let slotIndex = Int(rawSlotIndex)
        guard slotCount >= 1, slotCount <= maxSlots, slotIndex >= 0, slotIndex < slotCount else {
            return nil
        }
        if individual, slotCount != 1 || slotIndex != 0 { return nil }
        if !individual, slotIndex != 0 { return nil }

        guard let createdAtBlock = readU32BE(),
              let reclaimHeight = readU32BE(),
              let senderData = readData(15),
              let faucetData = readData(15)
        else {
            return nil
        }

        var feeDustFaucetHex: String?
        var feeDustPerSlot: UInt64?
        if hasFeeDust {
            guard let dustFaucet = readData(15),
                  let dustAmount = readU64BE(),
                  dustAmount >= 1
            else {
                return nil
            }
            feeDustFaucetHex = toHex15(dustFaucet)
            feeDustPerSlot = dustAmount
        }

        let amountCount = equalSplit ? 1 : slotCount
        var decodedAmounts: [UInt64] = []
        decodedAmounts.reserveCapacity(slotCount)
        for _ in 0..<amountCount {
            guard let amount = readU64BE(), amount >= 1 else {
                return nil
            }
            decodedAmounts.append(amount)
        }
        let amounts = equalSplit ? Array(repeating: decodedAmounts[0], count: slotCount) : decodedAmounts
        var totalAmount: UInt64 = 0
        for amount in amounts {
            let (sum, overflow) = totalAmount.addingReportingOverflow(amount)
            if overflow { return nil }
            totalAmount = sum
        }

        guard let keyBytes = readData(16) else { return nil }

        var previewDecimals: Int?
        var previewSymbol: String?
        if hasPreviewMeta {
            guard let decByte = readU8() else { return nil }
            let dec = Int(decByte)
            guard dec >= 0, dec <= maxPreviewDecimals,
                  let symLenByte = readU8()
            else {
                return nil
            }
            let symLen = Int(symLenByte)
            guard symLen > 0, symLen <= maxSymbolUtf8Bytes,
                  let symData = readData(symLen),
                  let symStr = String(data: symData, encoding: .utf8)
            else {
                return nil
            }
            let cleanSym = sanitizeDisplayText(symStr)
            guard !cleanSym.isEmpty else { return nil }
            previewDecimals = dec
            previewSymbol = cleanSym
        }

        var memo: String?
        if hasMemo {
            guard let memoLenByte = readU8() else { return nil }
            let memoLen = Int(memoLenByte)
            guard memoLen > 0, memoLen <= maxMemoUtf8Bytes,
                  let memoData = readData(memoLen),
                  let memoStr = String(data: memoData, encoding: .utf8)
            else {
                return nil
            }
            let cleanMemo = sanitizeDisplayText(memoStr)
            if !cleanMemo.isEmpty {
                memo = cleanMemo
            }
        }

        guard offset == bytes.count else { return nil }

        let resolvedAppClaimUrl = appClaimUrl.isEmpty
            ? canonicalUrl.replacingOccurrences(of: canonicalBaseUrl, with: "com.miden.wallet://claim")
            : appClaimUrl

        return DecodedClaimPayload(
            canonicalUrl: canonicalUrl,
            appClaimUrl: resolvedAppClaimUrl,
            mode: individual ? .individual : .group,
            network: network,
            equalSplit: equalSplit,
            slotCount: slotCount,
            slotIndex: slotIndex,
            createdAtBlock: createdAtBlock,
            reclaimHeight: reclaimHeight,
            senderAccountIdHex: toHex15(senderData),
            faucetIdHex: toHex15(faucetData),
            feeDustFaucetIdHex: feeDustFaucetHex,
            feeDustPerSlot: feeDustPerSlot,
            amounts: amounts,
            totalAmount: totalAmount,
            keyBytes: keyBytes,
            previewSymbol: previewSymbol,
            previewDecimals: previewDecimals,
            memo: memo
        )
    }

    public static func formatAmount(_ baseUnits: UInt64, decimals: Int) -> String {
        if baseUnits == 0 { return "0" }
        if decimals <= 0 { return String(baseUnits) }
        var factor: UInt64 = 1
        var overflow = false
        for _ in 0..<decimals {
            let (next, ov) = factor.multipliedReportingOverflow(by: 10)
            if ov {
                overflow = true
                break
            }
            factor = next
        }
        if overflow {
            let raw = String(baseUnits)
            if raw.count <= decimals {
                let padded = String(repeating: "0", count: decimals - raw.count) + raw
                let trimmed = padded.replacingOccurrences(of: "0+$", with: "", options: .regularExpression)
                return trimmed.isEmpty ? "0" : "0.\(trimmed)"
            }
            let splitIdx = raw.index(raw.endIndex, offsetBy: -decimals)
            let whole = raw[..<splitIdx]
            let frac = String(raw[splitIdx...]).replacingOccurrences(of: "0+$", with: "", options: .regularExpression)
            return frac.isEmpty ? String(whole) : "\(whole).\(frac)"
        }
        let whole = baseUnits / factor
        let frac = baseUnits % factor
        if frac == 0 { return String(whole) }
        let rawFrac = String(frac)
        let padded = String(repeating: "0", count: max(0, decimals - rawFrac.count)) + rawFrac
        let trimmed = padded.replacingOccurrences(of: "0+$", with: "", options: .regularExpression)
        return trimmed.isEmpty ? String(whole) : "\(whole).\(trimmed)"
    }

    private static func sanitizeDisplayText(_ value: String) -> String {
        let filtered = value.unicodeScalars.filter { scalar in
            let v = scalar.value
            if v <= 0x1F || (v >= 0x7F && v <= 0x9F) { return false }
            if v == 0x200E || v == 0x200F || v == 0x061C { return false }
            if (v >= 0x202A && v <= 0x202E) || (v >= 0x2066 && v <= 0x2069) { return false }
            if v == 0x3C || v == 0x3E { return false }
            return true
        }
        var cleaned = String(String.UnicodeScalarView(filtered))
        let patterns = [
            "https?://\\S+",
            "www\\.\\S+",
            "(?i)\\b[a-z0-9-]{1,63}\\.(?:com|org|net|xyz|io|app|gg|me|co|link|site|top|click|ly)\\b"
        ]
        for pattern in patterns {
            cleaned = cleaned.replacingOccurrences(of: pattern, with: " ", options: .regularExpression)
        }
        cleaned = cleaned.replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
        return cleaned.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func toHex15(_ data: Data) -> String {
        "0x" + data.map { String(format: "%02x", $0) }.joined()
    }
}
