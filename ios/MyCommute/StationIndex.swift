import CoreLocation
import Foundation

/// The bundled list of National Rail stations (StationList.json), used to tell whether a
/// stop was at a station. Nothing here leaves the phone.
enum StationIndex {
    private struct Entry: Decodable {
        var id: String
        var name: String
        var lat: Double
        var lon: Double
    }

    private static let all: [Entry] = {
        guard let url = Bundle.main.url(forResource: "StationList", withExtension: "json"),
              let data = try? Data(contentsOf: url),
              let list = try? JSONDecoder().decode([Entry].self, from: data) else { return [] }
        return list
    }()

    /// The nearest station within `meters`, if any.
    static func nearest(to coordinate: CLLocationCoordinate2D, within meters: Double) -> (id: String, name: String)? {
        // One degree of latitude is about 111 km, so this skips almost every station cheaply.
        let latSpan = meters / 111_000
        var best: (entry: Entry, distance: Double)?
        for entry in all where abs(entry.lat - coordinate.latitude) <= latSpan {
            let d = haversine(coordinate.latitude, coordinate.longitude, entry.lat, entry.lon)
            if d <= meters, d < (best?.distance ?? .infinity) { best = (entry, d) }
        }
        return best.map { ($0.entry.id, $0.entry.name) }
    }

    /// A full Station (network "nr") for a CRS code.
    static func station(id: String) -> Station? {
        all.first { $0.id == id }.map { Station(id: $0.id, name: $0.name, lat: $0.lat, lon: $0.lon, network: "nr") }
    }

    private static func haversine(_ lat1: Double, _ lon1: Double, _ lat2: Double, _ lon2: Double) -> Double {
        let r = 6_371_000.0
        let p1 = lat1 * .pi / 180, p2 = lat2 * .pi / 180
        let dp = p2 - p1, dl = (lon2 - lon1) * .pi / 180
        let a = sin(dp / 2) * sin(dp / 2) + cos(p1) * cos(p2) * sin(dl / 2) * sin(dl / 2)
        return 2 * r * asin(min(1, a.squareRoot()))
    }
}
