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
/// Coordinates cross-process access with `NSFileCoordinator`, enforces `.completeFileProtection`,
/// prunes expired entries, and clears all staged items on lock or reset.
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
        guard let url = storeFileURL() else { return }
        try ensureParentDirectoryExists(for: url)
        try coordinateWrite(at: url, options: .forReplacing) { coordinatedURL in
            var existing = readValidUnlocked(from: coordinatedURL, now: now).filter { $0.id != packet.id }
            if packet.expiresAtEpochSec > now {
                existing.insert(packet, at: 0)
            }
            if existing.count > Self.maxStagedPackets {
                existing = Array(existing.prefix(Self.maxStagedPackets))
            }
            if existing.isEmpty {
                try wipeUnlocked(at: coordinatedURL)
            } else {
                try persistUnlocked(existing, to: coordinatedURL)
            }
        }
    }

    public func listActive(now: TimeInterval = Date().timeIntervalSince1970) -> [StagedRedPacket] {
        guard let url = storeFileURL(), fileManager.fileExists(atPath: url.path) else {
            return []
        }

        var decoded: [StagedRedPacket] = []
        do {
            try coordinateRead(at: url) { coordinatedURL in
                decoded = decodeUnlocked(from: coordinatedURL)
            }
        } catch {
            decoded = decodeUnlocked(from: url)
        }

        let valid = decoded.filter { $0.expiresAtEpochSec > now }
        if valid.count != decoded.count {
            try? coordinateWrite(at: url, options: .forReplacing) { coordinatedURL in
                let latestValid = readValidUnlocked(from: coordinatedURL, now: now)
                if latestValid.isEmpty {
                    try wipeUnlocked(at: coordinatedURL)
                } else {
                    try persistUnlocked(latestValid, to: coordinatedURL)
                }
            }
        }
        return valid
    }

    func packetForInsertion(
        _ packet: StagedRedPacket,
        now: TimeInterval = Date().timeIntervalSince1970
    ) -> StagedRedPacket? {
        listActive(now: now).first { $0 == packet }
    }

    public func remove(id: String, now: TimeInterval = Date().timeIntervalSince1970) {
        guard let url = storeFileURL(), fileManager.fileExists(atPath: url.path) else { return }
        try? coordinateWrite(at: url, options: .forReplacing) { coordinatedURL in
            let remaining = readValidUnlocked(from: coordinatedURL, now: now).filter { $0.id != id }
            if remaining.isEmpty {
                try wipeUnlocked(at: coordinatedURL)
            } else {
                try persistUnlocked(remaining, to: coordinatedURL)
            }
        }
    }

    public func removeByPackId(_ packId: String, now: TimeInterval = Date().timeIntervalSince1970) {
        guard !packId.isEmpty, let url = storeFileURL(), fileManager.fileExists(atPath: url.path) else { return }
        try? coordinateWrite(at: url, options: .forReplacing) { coordinatedURL in
            let remaining = readValidUnlocked(from: coordinatedURL, now: now).filter { $0.packId != packId }
            if remaining.isEmpty {
                try wipeUnlocked(at: coordinatedURL)
            } else {
                try persistUnlocked(remaining, to: coordinatedURL)
            }
        }
    }

    public func wipeAll() throws {
        guard let url = storeFileURL(), fileManager.fileExists(atPath: url.path) else {
            return
        }
        try coordinateWrite(at: url, options: .forDeleting) { coordinatedURL in
            try wipeUnlocked(at: coordinatedURL)
        }
    }

    private func ensureParentDirectoryExists(for url: URL) throws {
        let parent = url.deletingLastPathComponent()
        if !fileManager.fileExists(atPath: parent.path) {
            try fileManager.createDirectory(at: parent, withIntermediateDirectories: true)
        }
    }

    private func coordinateRead(at url: URL, block: (URL) throws -> Void) throws {
        let coordinator = NSFileCoordinator(filePresenter: nil)
        var coordinationError: NSError?
        var blockError: Error?
        coordinator.coordinate(readingItemAt: url, options: .withoutChanges, error: &coordinationError) { coordinatedURL in
            do {
                try block(coordinatedURL)
            } catch {
                blockError = error
            }
        }
        if let coordinationError {
            throw coordinationError
        }
        if let blockError {
            throw blockError
        }
    }

    private func coordinateWrite(at url: URL, options: NSFileCoordinator.WritingOptions, block: (URL) throws -> Void) throws {
        let coordinator = NSFileCoordinator(filePresenter: nil)
        var coordinationError: NSError?
        var blockError: Error?
        coordinator.coordinate(writingItemAt: url, options: options, error: &coordinationError) { coordinatedURL in
            do {
                try block(coordinatedURL)
            } catch {
                blockError = error
            }
        }
        if let coordinationError {
            throw coordinationError
        }
        if let blockError {
            throw blockError
        }
    }

    private func decodeUnlocked(from url: URL) -> [StagedRedPacket] {
        guard fileManager.fileExists(atPath: url.path),
              let data = try? Data(contentsOf: url),
              let decoded = try? JSONDecoder().decode([StagedRedPacket].self, from: data)
        else {
            return []
        }
        return decoded
    }

    private func readValidUnlocked(from url: URL, now: TimeInterval) -> [StagedRedPacket] {
        decodeUnlocked(from: url).filter { $0.expiresAtEpochSec > now }
    }

    private func wipeUnlocked(at url: URL) throws {
        guard fileManager.fileExists(atPath: url.path) else {
            return
        }
        // Overwrite existing file blocks in-place before unlinking so secret fragments do not linger on disk.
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

    private func persistUnlocked(_ items: [StagedRedPacket], to url: URL) throws {
        try ensureParentDirectoryExists(for: url)
        let data = try JSONEncoder().encode(items)
        try data.write(to: url, options: [.atomic, .completeFileProtection])
        try? fileManager.setAttributes([.protectionKey: FileProtectionType.complete], ofItemAtPath: url.path)
    }
}
