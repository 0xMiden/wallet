import XCTest
@testable import App

final class RedPacketExtensionTests: XCTestCase {
    // Parity vector matching TS encodeClaimLinkUrl: group, testnet, 3 slots equal split,
    // 1_000_000 each (total 3_000_000 = 3 USDCx, decimals 6), fee dust 200, memo "Gift 🧧"
    private func buildSampleFragment(
        modeByte: UInt8 = 0x00,
        networkCode: UInt8 = 1,
        slotCount: UInt8 = 3,
        slotIndex: UInt8 = 0,
        equalSplit: Bool = true,
        includeFeeDust: Bool = true,
        decimals: UInt8 = 6,
        symbol: String = "USDCx",
        memo: String? = "Gift"
    ) -> String {
        var bytes = Data()
        bytes.append(1) // version
        var flags: UInt8 = modeByte
        if includeFeeDust { flags |= 0x02 }
        if memo != nil { flags |= 0x04 }
        if equalSplit { flags |= 0x08 }
        flags |= 0x10 // preview meta
        flags |= (networkCode & 0x07) << 5
        bytes.append(flags)
        bytes.append(slotCount)
        bytes.append(slotIndex)

        var createdBE = UInt32(100).bigEndian
        var reclaimBE = UInt32(500).bigEndian
        bytes.append(Data(bytes: &createdBE, count: 4))
        bytes.append(Data(bytes: &reclaimBE, count: 4))
        bytes.append(Data(repeating: 0x11, count: 15))
        bytes.append(Data(repeating: 0x22, count: 15))
        if includeFeeDust {
            bytes.append(Data(repeating: 0x33, count: 15))
            var dustBE = UInt64(200).bigEndian
            bytes.append(Data(bytes: &dustBE, count: 8))
        }
        let amountCount = equalSplit ? 1 : Int(slotCount)
        for _ in 0..<amountCount {
            var amtBE = UInt64(1_000_000).bigEndian
            bytes.append(Data(bytes: &amtBE, count: 8))
        }
        bytes.append(Data(repeating: 0x44, count: 16))
        bytes.append(decimals)
        let symData = Data(symbol.utf8)
        bytes.append(UInt8(symData.count))
        bytes.append(symData)
        if let memo {
            let memoData = Data(memo.utf8)
            bytes.append(UInt8(memoData.count))
            bytes.append(memoData)
        }
        let crc = ClaimPayloadCodec.crc16CcittFalse([UInt8](bytes))
        bytes.append(UInt8((crc >> 8) & 0xFF))
        bytes.append(UInt8(crc & 0xFF))
        let b64 = bytes.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
        return "#v=1&p=\(b64)"
    }

    func testCodecParsesGroupAndIndividualLinksAndRejectsTamperedInputs() throws {
        let frag = buildSampleFragment()
        let parsed = try XCTUnwrap(ClaimPayloadCodec.parseUrl("https://bread.miden.xyz/claim\(frag)"))
        XCTAssertEqual(parsed.mode, .group)
        XCTAssertEqual(parsed.network, .testnet)
        XCTAssertEqual(parsed.slotCount, 3)
        XCTAssertEqual(parsed.totalAmount, 3_000_000)
        XCTAssertEqual(parsed.formattedHeadline, "3 USDCx")
        XCTAssertEqual(parsed.feeDustPerSlot, 200)
        XCTAssertEqual(parsed.memo, "Gift")
        XCTAssertEqual(parsed.canonicalUrl, "https://bread.miden.xyz/claim\(frag)")

        let schemeParsed = try XCTUnwrap(ClaimPayloadCodec.parseUrl("com.miden.wallet://claim\(frag)"))
        XCTAssertEqual(schemeParsed.canonicalUrl, parsed.canonicalUrl)
        XCTAssertEqual(schemeParsed.appClaimUrl, "com.miden.wallet://claim\(frag)")

        let badDecimals = buildSampleFragment(decimals: 19)
        XCTAssertNil(ClaimPayloadCodec.parseUrl("https://bread.miden.xyz/claim\(badDecimals)"))
        XCTAssertNil(ClaimPayloadCodec.parseUrl("https://evil.example/claim\(frag)"))
        XCTAssertNil(ClaimPayloadCodec.parseUrl("https://attacker@bread.miden.xyz/claim\(frag)"))
        XCTAssertNil(ClaimPayloadCodec.parseUrl("https://bread.miden.xyz:8443/claim\(frag)"))
        XCTAssertNil(ClaimPayloadCodec.parseUrl("https://bread.miden.xyz/claim?leak=1\(frag)"))
        XCTAssertNil(ClaimPayloadCodec.parseUrl("com.miden.wallet://claim?leak=1\(frag)"))
        XCTAssertNil(ClaimPayloadCodec.parseUrl("https://bread.miden.xyz/claim#v=1&p=AQID"))

        // Duplicate fragment keys take first-value-wins; trailing CRC bit flip is rejected
        XCTAssertEqual(
            ClaimPayloadCodec.parseUrl("https://bread.miden.xyz/claim\(frag)&p=corrupted")?.canonicalUrl,
            parsed.canonicalUrl
        )
        let badCrcFrag = frag.replacingOccurrences(of: String(frag.suffix(1)), with: frag.hasSuffix("A") ? "B" : "A")
        XCTAssertNil(ClaimPayloadCodec.parseUrl("https://bread.miden.xyz/claim\(badCrcFrag)"))

        let sanitizedFrag = buildSampleFragment(symbol: "US\u{202E}DCx", memo: "Hi\u{0007}\u{202A}There https://evil.com <b>now</b>")
        let sanitizedParsed = try XCTUnwrap(ClaimPayloadCodec.parseUrl("https://bread.miden.xyz/claim\(sanitizedFrag)"))
        XCTAssertEqual(sanitizedParsed.previewSymbol, "USDCx")
        XCTAssertEqual(sanitizedParsed.memo, "HiThere bnow/b")

        // Verify UInt64 sum overflow rejection (two slots of UInt64.max - 1)
        var overflowData = Data([1, 0x20, 2, 0])
        overflowData.append(Data(repeating: 0, count: 8))
        overflowData.append(Data(repeating: 0x11, count: 15))
        overflowData.append(Data(repeating: 0x22, count: 15))
        var almostMax = (UInt64.max - 1).bigEndian
        overflowData.append(Data(bytes: &almostMax, count: 8))
        overflowData.append(Data(bytes: &almostMax, count: 8))
        overflowData.append(Data(repeating: 0x44, count: 16))
        let overflowCrc = ClaimPayloadCodec.crc16CcittFalse([UInt8](overflowData))
        overflowData.append(UInt8((overflowCrc >> 8) & 0xFF))
        overflowData.append(UInt8(overflowCrc & 0xFF))
        XCTAssertNil(ClaimPayloadCodec.decodeBytes(overflowData, canonicalUrl: "https://bread.miden.xyz/claim#v=1&p=overflow"))
    }

    func testAppGroupStorePersistsPrunesByTtlAndWipesCleanly() throws {
        let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("rp-store-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: tempDir) }
        let store = AppGroupRedPacketStore(baseDirectory: tempDir)
        let frag = buildSampleFragment()
        let url = "https://bread.miden.xyz/claim\(frag)"

        let p1 = StagedRedPacket(
            id: "pack-1:0",
            packId: "pack-1",
            shareUrl: url,
            mode: "group",
            network: "testnet",
            slotCount: 3,
            slotIndex: 0,
            amountDisplay: "3",
            symbol: "USDCx",
            memo: "Gift",
            hasFeeDust: true,
            createdAtEpochSec: 1_000,
            expiresAtEpochSec: 1_600
        )
        let expired = StagedRedPacket(
            id: "pack-2:0",
            packId: "pack-2",
            shareUrl: url,
            mode: "group",
            network: "testnet",
            slotCount: 1,
            slotIndex: 0,
            amountDisplay: "1",
            symbol: "MIDEN",
            memo: nil,
            hasFeeDust: false,
            createdAtEpochSec: 1_000,
            expiresAtEpochSec: 1_100
        )

        try store.stage(expired, now: 1_000)
        try store.stage(p1, now: 1_000)
        XCTAssertEqual(store.listActive(now: 1_050).count, 2)
        XCTAssertEqual(store.listActive(now: 1_200).map(\.id), ["pack-1:0"])

        store.removeByPackId("pack-1", now: 1_200)
        XCTAssertTrue(store.listActive(now: 1_200).isEmpty)

        try store.stage(p1, now: 1_000)
        try store.wipeAll()
        XCTAssertTrue(store.listActive(now: 1_200).isEmpty)

        // Verify max 20 packet cap
        for i in 0..<25 {
            let item = StagedRedPacket(
                id: "cap-\(i):0",
                packId: "cap-\(i)",
                shareUrl: url,
                mode: "group",
                network: "testnet",
                slotCount: 1,
                slotIndex: 0,
                amountDisplay: "1",
                symbol: "MIDEN",
                memo: nil,
                hasFeeDust: false,
                createdAtEpochSec: 1_000 + Double(i),
                expiresAtEpochSec: 2_000
            )
            try store.stage(item, now: 1_050)
        }
        XCTAssertEqual(store.listActive(now: 1_050).count, AppGroupRedPacketStore.maxStagedPackets)
        XCTAssertEqual(store.listActive(now: 1_050).first?.id, "cap-24:0")
    }

    func testCoreGraphicsRendererProducesValidPngCard() throws {
        let image = RedPacketCardRenderer.renderCardImage(
            headline: "5 USDCx",
            slotSummary: "3 slots available",
            memo: "Lunar Gift",
            network: "testnet",
            hasFeeDust: true
        )
        let png = try XCTUnwrap(image.pngData())
        XCTAssertGreaterThan(png.count, 1_000)
        XCTAssertEqual(image.scale, 3.0)
    }

    func testSmsFallbackUrlPercentEncodesClaimFragmentAndDelimiters() throws {
        let body = "Bread Red Packet: 3 USDCx\nhttps://bread.miden.xyz/claim#v=1&p=AQID+abc="
        let smsUrl = try XCTUnwrap(MessengerSharePlugin.buildSmsFallbackUrl(body: body))
        let abs = smsUrl.absoluteString
        XCTAssertTrue(abs.hasPrefix("sms:&body="))
        let queryValue = String(abs.dropFirst("sms:&body=".count))
        XCTAssertFalse(queryValue.contains("&"))
        XCTAssertFalse(queryValue.contains("#"))
        XCTAssertFalse(queryValue.contains("+"))
        XCTAssertTrue(queryValue.contains("%23v%3D1%26p%3DAQID%2Babc%3D"))
        let components = try XCTUnwrap(URLComponents(string: "https://example.com/?\(abs.dropFirst("sms:&".count))"))
        XCTAssertEqual(components.queryItems?.first(where: { $0.name == "body" })?.value, body)
    }
}
