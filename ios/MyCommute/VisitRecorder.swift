import CoreLocation
import Foundation

/// A stop at a railway station. Only stops at stations are ever kept.
struct StopEvent: Codable, Equatable, Identifiable {
    var id: UUID
    var arrived: Date
    var departed: Date
    /// CRS code.
    var stationId: String
    var stationName: String
}

/// Stops at railway stations, used to notice a change of train. Lives only on this phone
/// (Application Support, excluded from backups); the last 90 days are kept.
@MainActor
final class StopLog: ObservableObject {
    static let shared = StopLog()

    private static let maxAge: TimeInterval = 90 * 24 * 3600
    private static let maxStops = 1000

    /// Oldest first.
    @Published private(set) var stops: [StopEvent] = []
    private let fileURL: URL?

    private init() {
        fileURL = try? FileManager.default
            .url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
            .appendingPathComponent("stop-events.json")
        if let fileURL, let data = try? Data(contentsOf: fileURL) {
            let decoder = JSONDecoder()
            decoder.dateDecodingStrategy = .iso8601
            if let stored = try? decoder.decode([StopEvent].self, from: data) { stops = Self.pruned(stored) }
        }
    }

    func record(_ stop: StopEvent) {
        if stops.contains(where: { $0.stationId == stop.stationId && $0.arrived == stop.arrived }) { return }
        stops = Self.pruned(stops + [stop])
        save()
    }

    func clear() {
        stops = []
        if let fileURL { try? FileManager.default.removeItem(at: fileURL) }
    }

    private static func pruned(_ list: [StopEvent]) -> [StopEvent] {
        let cutoff = Date().addingTimeInterval(-maxAge)
        let recent = list.filter { $0.departed >= cutoff }.sorted { $0.arrived < $1.arrived }
        return recent.count > maxStops ? Array(recent.suffix(maxStops)) : recent
    }

    private func save() {
        guard let fileURL else { return }
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        guard let data = try? encoder.encode(stops) else { return }
        try? data.write(to: fileURL, options: .atomic)
        var url = fileURL
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? url.setResourceValues(values)
    }
}

/// Listens for iOS "visits" (places you stayed a while). A visit that is not at a railway
/// station is dropped on the spot: no coordinates are ever stored.
@MainActor
final class VisitRecorder: NSObject, CLLocationManagerDelegate {
    static let shared = VisitRecorder()

    private let manager = CLLocationManager()
    private var started = false

    override private init() {
        super.init()
        manager.delegate = self
    }

    /// Starts visit monitoring when allowed. Safe to call repeatedly.
    func start() {
        guard !started, manager.authorizationStatus == .authorizedAlways, Telemetry.shared.isEnabled else { return }
        started = true
        manager.startMonitoringVisits()
    }

    nonisolated func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        Task { @MainActor in self.start() }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didVisit visit: CLVisit) {
        let coordinate = visit.coordinate
        let arrived = visit.arrivalDate, departed = visit.departureDate
        Task { @MainActor in self.handle(coordinate: coordinate, arrived: arrived, departed: departed) }
    }

    private func handle(coordinate: CLLocationCoordinate2D, arrived: Date, departed: Date) {
        guard Telemetry.shared.isEnabled,
              departed != .distantFuture, arrived != .distantPast,
              CLLocationCoordinate2DIsValid(coordinate),
              departed.timeIntervalSince(arrived) >= 120,
              let station = StationIndex.nearest(to: coordinate, within: 300) else { return }
        StopLog.shared.record(StopEvent(id: UUID(), arrived: arrived, departed: departed,
                                        stationId: station.id, stationName: station.name))
    }
}
