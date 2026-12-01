import Foundation

struct TripEvent: Codable, Equatable, Identifiable {
    var id: UUID
    var date: Date
    /// Geofences.Region raw value: "home", "work", "homeStation" or "workStation".
    var region: String
    /// true = entered the region, false = left it.
    var entered: Bool
}

/// A private log of when you cross your home/work/station geofences, used to learn your
/// commute. It lives only on this phone (Application Support, excluded from backups) and
/// is NEVER sent to the server or anywhere else. Only the last 90 days are kept.
@MainActor
final class Telemetry: ObservableObject {
    static let shared = Telemetry()

    private static let enabledKey = "telemetryEnabled"
    private static let maxAge: TimeInterval = 90 * 24 * 3600
    private static let maxEvents = 2000

    /// Oldest first, only the last 90 days.
    @Published private(set) var events: [TripEvent] = []

    /// "Learn from my commutes". Turning it off also deletes what was recorded.
    @Published var isEnabled: Bool {
        didSet {
            UserDefaults.standard.set(isEnabled, forKey: Self.enabledKey)
            if isEnabled { VisitRecorder.shared.start() } else { clear() }
        }
    }

    private let fileURL: URL?

    private init() {
        let defaults = UserDefaults.standard
        isEnabled = defaults.object(forKey: Self.enabledKey) == nil ? true : defaults.bool(forKey: Self.enabledKey)
        fileURL = try? FileManager.default
            .url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
            .appendingPathComponent("trip-events.json")
        load()
    }

    func record(region: String, entered: Bool, at date: Date = Date()) {
        guard isEnabled else { return }
        // iOS reports a region's current state when monitoring starts; only real changes count.
        if let last = events.last(where: { $0.region == region }), last.entered == entered { return }
        var updated = events
        updated.append(TripEvent(id: UUID(), date: date, region: region, entered: entered))
        events = Self.pruned(updated)
        save()
    }

    func clear() {
        events = []
        StopLog.shared.clear()
        if let fileURL { try? FileManager.default.removeItem(at: fileURL) }
    }

    private static func pruned(_ list: [TripEvent]) -> [TripEvent] {
        let cutoff = Date().addingTimeInterval(-maxAge)
        let recent = list.filter { $0.date >= cutoff }
        return recent.count > maxEvents ? Array(recent.suffix(maxEvents)) : recent
    }

    private func load() {
        guard let fileURL, let data = try? Data(contentsOf: fileURL) else { return }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        guard let stored = try? decoder.decode([TripEvent].self, from: data) else { return }
        events = Self.pruned(stored)
    }

    private func save() {
        guard let fileURL else { return }
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        guard let data = try? encoder.encode(events) else { return }
        try? data.write(to: fileURL, options: .atomic)
        var url = fileURL
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? url.setResourceValues(values)
    }
}
