import Foundation
import notify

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
    static let shelfDidChange = "com.miden.bread.red-packet-shelf-did-change"
    public static let defaultTtlSeconds: TimeInterval = 15 * 60
    public static let maxStagedPackets = 20
    private static let storeFileName = "staged_red_packets.json"
    private static let shelfAuthorizationFileName = "staged_red_packets_active"

    private let baseDirectory: URL?
    private let fileManager: FileManager
    private let makeWriteCoordinator: () -> NSFileCoordinator

    public convenience init(baseDirectory: URL? = nil, fileManager: FileManager = .default) {
        self.init(baseDirectory: baseDirectory, fileManager: fileManager) { NSFileCoordinator(filePresenter: nil) }
    }

    init(
        baseDirectory: URL?, fileManager: FileManager = .default,
        makeWriteCoordinator: @escaping () -> NSFileCoordinator
    ) {
        self.baseDirectory = baseDirectory
        self.fileManager = fileManager
        self.makeWriteCoordinator = makeWriteCoordinator
    }

    private func storeFileURL() throws -> URL {
        guard let dir = baseDirectory ?? fileManager.containerURL(forSecurityApplicationGroupIdentifier: Self.appGroupIdentifier) else {
            throw CocoaError(.fileNoSuchFile)
        }
        return dir.appendingPathComponent(Self.storeFileName, isDirectory: false)
    }

    private func shelfAuthorizationURL(for url: URL) -> URL {
        url.deletingLastPathComponent().appendingPathComponent(Self.shelfAuthorizationFileName)
    }

    private func shelfIsAuthorized(at url: URL) -> Bool {
        (try? Data(contentsOf: shelfAuthorizationURL(for: url))) == Data([1])
    }

    private func writeShelfAuthorization(_ authorized: Bool, at url: URL) throws {
        try Data([authorized ? 1 : 0]).write(to: shelfAuthorizationURL(for: url), options: [.atomic, .completeFileProtection])
    }

    public func stage(_ packet: StagedRedPacket, now: TimeInterval = Date().timeIntervalSince1970) throws {
        let url = try storeFileURL()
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
                if !shelfIsAuthorized(at: coordinatedURL) {
                    try writeShelfAuthorization(true, at: coordinatedURL)
                }
            }
        }
        _ = notify_post(Self.shelfDidChange)
    }

    public func listActive(now: TimeInterval = Date().timeIntervalSince1970) -> [StagedRedPacket] {
        guard let url = try? storeFileURL(), fileManager.fileExists(atPath: url.path) else {
            return []
        }

        var decoded: [StagedRedPacket] = []
        do {
            try coordinateRead(at: url) { coordinatedURL in
                decoded = decodeUnlocked(from: coordinatedURL)
            }
        } catch {
            return []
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

    func withPacketForInsertion(
        _ packet: StagedRedPacket,
        now: TimeInterval? = nil,
        insert: (StagedRedPacket, @escaping (Error?) -> Void) -> Void,
        didInsert: @escaping (String) -> Void
    ) -> Bool {
        guard let url = try? storeFileURL(), fileManager.fileExists(atPath: url.path) else { return false }
        var authorized = false
        do {
            try coordinateRead(at: url) { coordinatedURL in
                let checkedAt = now ?? Date().timeIntervalSince1970
                if let current = readValidUnlocked(from: coordinatedURL, now: checkedAt).first(where: { $0 == packet }) {
                    let packetId = current.id
                    insert(current) { error in
                        guard error == nil else { return }
                        didInsert(packetId)
                    }
                    authorized = true
                }
            }
        } catch {
            return false
        }
        return authorized
    }

    public func remove(id: String, now: TimeInterval = Date().timeIntervalSince1970) throws {
        try removeMatching(now: now) { $0.id == id }
    }

    func removeSentPacket(matching url: URL, now: TimeInterval = Date().timeIntervalSince1970) throws {
        try removeMatching(now: now) { URL(string: $0.shareUrl) == url }
    }

    public func removeByPackId(_ packId: String, now: TimeInterval = Date().timeIntervalSince1970) throws {
        guard !packId.isEmpty else { return }
        try removeMatching(now: now) { $0.packId == packId }
    }

    private func removeMatching(now: TimeInterval, matches: (StagedRedPacket) -> Bool) throws {
        let url = try storeFileURL()
        guard fileManager.fileExists(atPath: url.path) else { return }
        defer { _ = notify_post(Self.shelfDidChange) }
        try coordinateWrite(at: url, options: .forReplacing) { coordinatedURL in
            let remaining = readValidUnlocked(from: coordinatedURL, now: now).filter { !matches($0) }
            if remaining.isEmpty {
                try wipeUnlocked(at: coordinatedURL)
            } else {
                try persistUnlocked(remaining, to: coordinatedURL)
            }
        }
    }

    public func wipeAll() throws {
        let url = try storeFileURL()
        guard fileManager.fileExists(atPath: url.path) || fileManager.fileExists(atPath: shelfAuthorizationURL(for: url).path) else {
            return
        }
        defer { _ = notify_post(Self.shelfDidChange) }
        // Revoke the shelf even if file coordination prevents the payload cleanup.
        let revocation = Result { try writeShelfAuthorization(false, at: url) }
        try coordinateWrite(at: url, options: .forReplacing) { coordinatedURL in
            try wipeUnlocked(at: coordinatedURL)
        }
        try revocation.get()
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
        let coordinator = makeWriteCoordinator()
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
        guard shelfIsAuthorized(at: url),
              fileManager.fileExists(atPath: url.path),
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
            defer { try? handle.close() }
            do {
                try handle.seek(toOffset: 0)
                try handle.write(contentsOf: Data(repeating: 0, count: zeroCount))
                try handle.truncate(atOffset: 0)
                try handle.synchronize()
            } catch {
                // Unlink still invalidates the on-disk entry when zeroing cannot complete.
            }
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
