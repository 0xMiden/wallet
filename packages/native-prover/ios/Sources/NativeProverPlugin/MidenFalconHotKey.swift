import Foundation
import MidenMobileProver

public enum MidenFalconHotKey {
    public static let secretLength = 1281
    private static let publicLength = 897
    private static let signatureLength = 1524

    public static func generateSecret() -> Data? {
        var output = Data(count: secretLength)
        let success = output.withUnsafeMutableBytes { bytes in
            miden_falcon_generate(bytes.bindMemory(to: UInt8.self).baseAddress)
        }
        return success ? output : nil
    }

    public static func publicKey(for secret: Data) -> Data? {
        guard secret.count == secretLength else { return nil }
        var output = Data(count: publicLength)
        let success = secret.withUnsafeBytes { key in
            output.withUnsafeMutableBytes { bytes in
                miden_falcon_public_key(
                    key.bindMemory(to: UInt8.self).baseAddress,
                    bytes.bindMemory(to: UInt8.self).baseAddress
                )
            }
        }
        return success ? output : nil
    }

    public static func sign(secret: Data, message: Data) -> Data? {
        guard secret.count == secretLength, message.count == 32 else { return nil }
        var output = Data(count: signatureLength)
        let success = secret.withUnsafeBytes { key in
            message.withUnsafeBytes { messageBytes in
                output.withUnsafeMutableBytes { bytes in
                    miden_falcon_sign(
                        key.bindMemory(to: UInt8.self).baseAddress,
                        messageBytes.bindMemory(to: UInt8.self).baseAddress,
                        bytes.bindMemory(to: UInt8.self).baseAddress
                    )
                }
            }
        }
        return success ? output : nil
    }
}
