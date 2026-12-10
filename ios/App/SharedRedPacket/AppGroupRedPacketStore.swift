import Foundation

public struct StagedRedPacket: Codable, Equatable {
    public let id: String
    public let packId: String
    public let shareUrl: String
    public let mode: String
    public let network: String
    public let slotCount: Int
    public let slotIndex: Int
    public let amountDisplay: String?
    public let symbol: String?
    public let memo: String?
    public let hasFeeDust: Bool
    public let createdAtEpochSec: TimeInterval
    public let expiresAtEpochSec: TimeInterval

    public init(
        id: String,
        packId: String,
        shareUrl: String,
        mode: String,
        network: String,
        slotCount: Int,
        slotIndex: Int,
        amountDisplay: String?,
        symbol: String?,
        memo: String?,
        hasFeeDust: Bool,
        createdAtEpochSec: TimeInterval,
        expiresAtEpochSec: TimeInterval
    ) {
        self.id = id
        self.packId = packId
        self.shareUrl = shareUrl
        self.mode = mode
        self.network = network
        self.slotCount = slotCount
        self.slotIndex = slotIndex
        self.amountDisplay = amountDisplay
        self.symbol = symbol
        self.memo = memo
        self.hasFeeDust = hasFeeDust
        self.createdAtEpochSec = createdAtEpochSec
        self.expiresAtEpochSec = expiresAtEpochSec
    }
}

/// Encrypted App Group store for Bread <-> BreadMessagesExtension handoff.
/// Files always use `.completeFileProtection` and auto-prune after TTL expiry,
/// while `wipeAll()` clears every staged item on wallet lock or reset.
public final class AppGroupRedPacketStore {
    public static let appGroupIdentifier = "group.com.miden.bread"
    public static let defaultTtlSeconds: TimeInterval = 15 * 60
    public static let maxStagedPackets = 20
    private static let storeFileName = "staged_red_packets.json"

    private let baseDirectory: URL?
    private let fileManager: FileManager

    public init(baseDirectory: URL? = nil, fileManager: FileManager = .default) {
        self.baseDirectory = baseDirectory
        self.fileManager = fileManager
    }

    private func storeFileURL() -> URL? {
        let dir = baseDirectory ?? fileManager.containerURL(forSecurityApplicationGroupIdentifier: Self.appGroupIdentifier)
        return dir?.appendingPathComponent(Self.storeFileName, isDirectory: false)
    }

    public func stage(_ packet: StagedRedPacket, now: TimeInterval = Date().timeIntervalSince1970) throws {
        var existing = listActive(now: now).filter { $0.id != packet.id }
        if packet.expiresAtEpochSec > now {
            existing.insert(packet, at: 0)
        }
        if existing.count > Self.maxStagedPackets {
            existing = Array(existing.prefix(Self.maxStagedPackets))
        }
        try persist(existing)
    }

    public func listActive(now: TimeInterval = Date().timeIntervalSince1970) -> [StagedRedPacket] {
        guard let url = storeFileURL(),
              fileManager.fileExists(atPath: url.path),
              let data = try? Data(contentsOf: url),
              let decoded = try? JSONDecoder().decode([StagedRedPacket].self, from: data)
        else {
            return []
        }
        let valid = decoded.filter { $0.expiresAtEpochSec > now }
        if valid.count != decoded.count {
            if valid.isEmpty {
                try? wipeAll()
            } else {
                try? persist(valid)
            }
        }
        return valid
    }

    public func remove(id: String, now: TimeInterval = Date().timeIntervalSince1970) {
        let remaining = listActive(now: now).filter { $0.id != id }
        if remaining.isEmpty {
            try? wipeAll()
        } else {
            try? persist(remaining)
        }
    }

    public func wipeAll() throws {
        guard let url = storeFileURL(), fileManager.fileExists(atPath: url.path) else {
            return
        }
        // Overwrite existing file blocks in-place (not .atomic temp inode) before unlinking.
        if let handle = try? FileHandle(forUpdating: url) {
            let fileSize = (try? fileManager.attributesOfItem(atPath: url.path)[.size] as? NSNumber)?.intValue ?? 64
            let zeroCount = max(64, min(fileSize, 65_536))
            handle.seek(toFileOffset: 0)
            handle.write(Data(repeating: 0, count: zeroCount))
            handle.truncateFile(atOffset: 0)
            handle.synchronizeFile()
            handle.closeFile()
        }
        try fileManager.removeItem(at: url)
    }

    private func persist(_ items: [StagedRedPacket]) throws {
        guard let url = storeFileURL() else { return }
        let parent = url.deletingLastPathComponent()
        if !fileManager.fileExists(atPath: parent.path) {
            try fileManager.createDirectory(at: parent, withIntermediateDirectories: true)
        }
        let data = try JSONEncoder().encode(items)
        try data.write(to: url, options: [.atomic, .completeFileProtection])
        try? fileManager.setAttributes([.protectionKey: FileProtectionType.complete], ofItemAtPath: url.path)
    }
}
