import CryptoKit
import DeviceCheck
import Foundation

/// Apple App Attest: proves to our server that requests come from a genuine copy of this
/// app on a real iPhone, so scripts can't register fake installs. The server checks the
/// proof (server/src/attest.ts). Nothing here is visible to the user, and a phone that
/// can't do it (or a server that has it switched off) simply carries on.
actor AppAttestClient {
    static let shared = AppAttestClient()

    private static let keyIdKey = "appAttestKeyId"
    private var attesting: Task<Bool, Never>?

    private var keyId: String? { UserDefaults.standard.string(forKey: Self.keyIdKey) }

    /// Makes sure the server holds an attested key for this install; `force` makes a new
    /// one, for when the server has lost track of ours. False means no attestation
    /// (unsupported, switched off on the server, or it failed), not an error to show.
    @discardableResult
    func ensureAttested(force: Bool = false) async -> Bool {
        if let attesting { return await attesting.value }
        let task = Task { await attest(force: force) }
        attesting = task
        let result = await task.value
        attesting = nil
        return result
    }

    private func attest(force: Bool) async -> Bool {
        let service = DCAppAttestService.shared
        guard service.isSupported else { return false }
        if !force, keyId != nil { return true }
        do {
            guard let challenge = try await Backend.attestChallenge() else { return false }
            let id = try await service.generateKey()
            // The server hashes the challenge string's UTF-8 bytes the same way.
            let hash = Data(SHA256.hash(data: Data(challenge.utf8)))
            let attestation = try await service.attestKey(id, clientDataHash: hash)
            try await Backend.attest(keyId: id, attestation: attestation, challenge: challenge)
            UserDefaults.standard.set(id, forKey: Self.keyIdKey)
            return true
        } catch {
            return false
        }
    }

    /// A signature over the request body, which the server checks on registration.
    func assertion(for body: Data) async -> String? {
        let service = DCAppAttestService.shared
        guard service.isSupported, let id = keyId else { return nil }
        let hash = Data(SHA256.hash(data: body))
        return try? await service.generateAssertion(id, clientDataHash: hash).base64EncodedString()
    }

    func forget() {
        UserDefaults.standard.removeObject(forKey: Self.keyIdKey)
    }
}
