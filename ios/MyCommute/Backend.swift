import Foundation
import Security

/// The app's server (server/ in this repo). Each install identifies itself with a random
/// secret kept in the Keychain; there are no accounts.
enum Backend {
    struct Failure: LocalizedError {
        let status: Int
        let message: String
        /// Set by the server for refusals the app can act on, e.g. "attest-needed".
        var code: String?
        var errorDescription: String? { message }
    }

    struct Started: Decodable {
        let attributes: Attributes
        let state: CommuteAttributes.ContentState

        struct Attributes: Decodable {
            let commuteId: String
            let direction: CommuteDirection
            let fromName: String
            let toName: String
            let viaName: String?
        }

        var activityAttributes: CommuteAttributes {
            CommuteAttributes(
                commuteId: attributes.commuteId,
                direction: attributes.direction,
                fromName: attributes.fromName,
                toName: attributes.toName,
                viaName: attributes.viaName
            )
        }
    }

    struct EventResult: Decodable {
        let stage: CommuteStage
        let ended: Bool
    }

    private struct Stations: Decodable { let stations: [Station] }
    private struct ErrorBody: Decodable {
        let error: String
        let code: String?
    }
    private struct Empty: Decodable {}

    static var baseURL: URL {
        let configured = Bundle.main.object(forInfoDictionaryKey: "BackendURL") as? String
        return URL(string: configured ?? "")!
    }

    // MARK: Calls

    static func putConfig(_ config: ServerConfig) async throws {
        await AppAttestClient.shared.ensureAttested()
        let _: Empty = try await send("PUT", "/v1/me", body: config, signed: true)
    }

    /// Whether the phone is at work, so the way home starts only from the office.
    static func putPresence(atWork: Bool) async throws {
        let _: Empty = try await send("PUT", "/v1/presence", body: ["atWork": atWork])
    }

    /// A one-time challenge to attest against; nil when the server has App Attest off.
    static func attestChallenge() async throws -> String? {
        struct Challenge: Decodable { let challenge: String }
        do {
            let c: Challenge = try await send("GET", "/v1/attest/challenge")
            return c.challenge
        } catch let failure as Failure where failure.status == 404 {
            return nil
        }
    }

    static func attest(keyId: String, attestation: Data, challenge: String) async throws {
        struct Body: Encodable { let keyId: String; let attestation: String; let challenge: String }
        let _: Empty = try await send(
            "POST", "/v1/attest",
            body: Body(keyId: keyId, attestation: attestation.base64EncodedString(), challenge: challenge)
        )
    }

    static func deleteMe() async throws {
        let _: Empty? = try await sendAllowingEmpty("DELETE", "/v1/me")
    }

    static func searchStations(_ query: String) async throws -> [Station] {
        var items = URLComponents()
        items.queryItems = [URLQueryItem(name: "q", value: query)]
        let result: Stations = try await send("GET", "/v1/stations?\(items.percentEncodedQuery ?? "")")
        return result.stations
    }

    /// Coordinates are rounded to about a kilometre before they leave the phone: enough to list
    /// the nearest stations, not enough to find a front door or a desk.
    static func stationsNear(latitude: Double, longitude: Double) async throws -> [Station] {
        let result: Stations = try await send("GET", String(format: "/v1/stations?near=%.2f,%.2f", latitude, longitude))
        return result.stations
    }

    static func status(_ direction: CommuteDirection) async throws -> CommuteAttributes.ContentState {
        try await send("GET", "/v1/status?direction=\(direction.rawValue)")
    }

    static func startCommute(_ direction: CommuteDirection) async throws -> Started {
        try await send("POST", "/v1/commutes", body: ["direction": direction.rawValue])
    }

    static func setActivityToken(commuteId: String, token: String) async throws {
        let _: Empty = try await send("PUT", "/v1/commutes/\(commuteId)/token", body: ["token": token])
    }

    static func reportRegion(commuteId: String, region: String, entered: Bool) async throws -> EventResult {
        try await send("POST", "/v1/commutes/\(commuteId)/events", body: ["region": region, "kind": entered ? "enter" : "exit"])
    }

    static func endCommute(commuteId: String) async throws {
        let _: Empty? = try await sendAllowingEmpty("DELETE", "/v1/commutes/\(commuteId)")
    }

    /// Whether the server's AI set-up analysis is switched on. False on any error.
    static func setupAvailable() async -> Bool {
        struct Status: Decodable { let enabled: Bool }
        let status: Status? = try? await send("GET", "/v1/setup/status")
        return status?.enabled ?? false
    }

    /// Sends the summary the user approved; returns a proposal for them to review.
    static func analyse(_ summary: SetupSummary) async throws -> SetupProposal {
        struct Request: Encodable { let summary: SetupSummary }
        struct Response: Decodable { let proposal: SetupProposal }
        let response: Response = try await send("POST", "/v1/setup/analyse", body: Request(summary: summary), timeout: 90)
        return response.proposal
    }

    // MARK: Plumbing

    private static func send<T: Decodable>(
        _ method: String, _ path: String, body: (any Encodable)? = nil, signed: Bool = false, timeout: TimeInterval = 20
    ) async throws -> T {
        guard let value: T = try await sendAllowingEmpty(method, path, body: body, signed: signed, timeout: timeout) else {
            throw Failure(status: 0, message: "The server sent nothing back.")
        }
        return value
    }

    /// `signed` sends an App Attest assertion over the body. If the server says the install
    /// needs attesting (a new one, or it lost our key), attest again and retry once.
    private static func sendAllowingEmpty<T: Decodable>(
        _ method: String, _ path: String, body: (any Encodable)? = nil, signed: Bool = false, timeout: TimeInterval = 20
    ) async throws -> T? {
        guard let url = URL(string: path, relativeTo: baseURL) else { throw URLError(.badURL) }
        let encoded = try body.map { try JSONEncoder().encode($0) }
        for attempt in 0..<2 {
            var request = URLRequest(url: url)
            request.httpMethod = method
            request.timeoutInterval = timeout
            request.setValue("Bearer \(identity())", forHTTPHeaderField: "Authorization")
            request.setValue("application/json", forHTTPHeaderField: "Accept")
            if let encoded {
                request.setValue("application/json", forHTTPHeaderField: "Content-Type")
                request.httpBody = encoded
                if signed, let assertion = await AppAttestClient.shared.assertion(for: encoded) {
                    request.setValue(assertion, forHTTPHeaderField: "X-App-Assertion")
                }
            }
            let (data, response) = try await URLSession.shared.data(for: request)
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            guard (200..<300).contains(status) else {
                let failure = try? JSONDecoder().decode(ErrorBody.self, from: data)
                if attempt == 0, status == 403, failure?.code == "attest-needed",
                   await AppAttestClient.shared.ensureAttested(force: true) {
                    continue
                }
                throw Failure(status: status, message: failure?.error ?? "Server error (\(status)).", code: failure?.code)
            }
            if status == 204 || data.isEmpty { return nil }
            return try JSONDecoder().decode(T.self, from: data)
        }
        throw Failure(status: 0, message: "The server sent nothing back.")
    }

    // MARK: Identity

    private static let account = "install-secret"

    /// The install's secret, made on first use. Readable after first unlock so that
    /// geofence wake-ups with the phone locked can still reach the server.
    static func identity() -> String {
        if let existing = readSecret() { return existing }
        var bytes = [UInt8](repeating: 0, count: 32)
        _ = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        let secret = Data(bytes).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
        let add: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrAccount as String: account,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
            kSecValueData as String: Data(secret.utf8),
        ]
        SecItemAdd(add as CFDictionary, nil)
        return secret
    }

    static func forgetIdentity() {
        SecItemDelete([kSecClass as String: kSecClassGenericPassword, kSecAttrAccount as String: account] as CFDictionary)
    }

    private static func readSecret() -> String? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var item: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess, let data = item as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }
}

extension Data {
    var hex: String { map { String(format: "%02x", $0) }.joined() }
}
