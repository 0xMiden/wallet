import Capacitor
import Foundation

@objc(RedPacketBridgePlugin)
public class RedPacketBridgePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "RedPacketBridgePlugin"
    public let jsName = "RedPacketBridge"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "stagePacket", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clearStagedPackets", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "unstagePacket", returnType: CAPPluginReturnPromise),
    ]

    private let store = AppGroupRedPacketStore()

    @objc func stagePacket(_ call: CAPPluginCall) {
        guard let shareUrl = call.getString("shareUrl"),
              let parsed = ClaimPayloadCodec.parseUrl(shareUrl)
        else {
            call.reject("Invalid Red Packet shareUrl")
            return
        }

        let packId = call.getString("packId") ?? UUID().uuidString
        let slotIndex = call.getInt("slotIndex") ?? parsed.slotIndex
        let id = "\(packId):\(slotIndex)"
        let now = Date().timeIntervalSince1970
        let ttl = Double(call.getInt("ttlSeconds") ?? Int(AppGroupRedPacketStore.defaultTtlSeconds))

        let packet = StagedRedPacket(
            id: id,
            packId: packId,
            shareUrl: parsed.canonicalUrl,
            mode: parsed.mode.rawValue,
            network: parsed.network.rawValue,
            slotCount: parsed.slotCount,
            slotIndex: slotIndex,
            amountDisplay: call.getString("amountDisplay"),
            symbol: call.getString("symbol") ?? parsed.previewSymbol,
            memo: call.getString("memo") ?? parsed.memo,
            hasFeeDust: parsed.feeDustPerSlot != nil,
            createdAtEpochSec: now,
            expiresAtEpochSec: now + max(30, ttl)
        )

        do {
            try store.stage(packet, now: now)
            call.resolve(["staged": true, "id": id])
        } catch {
            call.reject("Failed to stage Red Packet for iMessage extension")
        }
    }

    @objc func clearStagedPackets(_ call: CAPPluginCall) {
        do {
            try store.wipeAll()
            call.resolve(["cleared": true])
        } catch {
            call.reject("Failed to clear staged Red Packets")
        }
    }

    @objc func unstagePacket(_ call: CAPPluginCall) {
        guard let packId = call.getString("packId"), !packId.isEmpty else {
            call.reject("Missing packId")
            return
        }
        do {
            try store.removeByPackId(packId)
            call.resolve(["unstaged": true])
        } catch {
            call.reject("Failed to remove staged Red Packet")
        }
    }
}
