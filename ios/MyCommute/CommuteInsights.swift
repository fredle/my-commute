import CoreLocation
import Foundation

/// One change the app thinks would fit the user's real commute better.
struct Suggestion: Identifiable {
    /// Stable key: "walkMinutes", "travel", "morningStart", "eveningStart".
    var id: String
    /// Short, e.g. "Walk from work to station: 12 min".
    var title: String
    /// Why, in plain words.
    var detail: String
    /// Applies the change to a config.
    var apply: (inout CommuteConfig) -> Void
}

/// Looks at recorded geofence crossings and suggests settings that match them.
enum CommuteInsights {
    private static let minSamples = 5
    private static let windowDays = 60

    static func daysObserved(_ events: [TripEvent]) -> Int {
        let cal = Calendar.current
        return Set(events.map { cal.startOfDay(for: $0.date) }).count
    }

    static func suggestions(events: [TripEvent], config: CommuteConfig, now: Date = Date()) -> [Suggestion] {
        let cal = Calendar.current
        let cutoff = cal.date(byAdding: .day, value: -windowDays, to: now) ?? .distantPast
        let days = byDay(events.filter { $0.date >= cutoff }.sorted { $0.date < $1.date })
        var result: [Suggestion] = []

        // 1. Walk from work to the station.
        let walks = days.compactMap { gap(in: $0, afternoon: true, from: "work", to: "workStation", maxMinutes: 45) }
        if walks.count >= minSamples {
            let m = Int(median(walks).rounded())
            if abs(m - config.walkMinutes) >= 2 {
                result.append(Suggestion(
                    id: "walkMinutes",
                    title: "Walk from work to station: \(m) min",
                    detail: "\(spread(walks, "evenings")) It is set to \(config.walkMinutes).",
                    apply: { $0.walkMinutes = m }))
            }
        }

        // 2. How you get to the station near home.
        let rides = days.compactMap { gap(in: $0, afternoon: false, from: "home", to: "homeStation", maxMinutes: 90) }
        if rides.count >= minSamples, let home = config.home, let station = config.homeStation {
            let km = haversineKm(home.coordinate, station.coordinate)
            let med = median(rides)
            let kmh = km / (med / 60)
            let mode: TravelMode = kmh < 7 ? .walk : (kmh <= 22 ? .cycle : .drive)
            if mode != config.travelMode {
                result.append(Suggestion(
                    id: "travel",
                    title: "Getting to the station: \(mode.title)",
                    detail: String(format: "It took you about %d minutes to cover %.1f km on %d mornings, which is %.0f km/h. That looks like %@, and it is set to %@.",
                                   Int(med.rounded()), km, rides.count, kmh, mode.rawValue, config.travelMode.rawValue),
                    apply: { $0.travelMode = mode }))
            }
        }

        // 3 and 4. When to start each Live Activity.
        let mornings = days.compactMap { firstExit(in: $0, region: "home", afternoon: false) }
        if let s = startSuggestion(id: "morningStart", label: "morning", samples: mornings, lead: 10,
                                   current: config.week.filter(\.enabled).map(\.toWork),
                                   set: { $0.toWork = $1 }) { result.append(s) }
        let evenings = days.compactMap { lastExit(in: $0, region: "work", afternoon: true) }
        if let s = startSuggestion(id: "eveningStart", label: "evening", samples: evenings, lead: 5,
                                   current: config.week.filter(\.enabled).map(\.toHome),
                                   set: { $0.toHome = $1 }) { result.append(s) }
        return result
    }

    // MARK: - Suggestion builders

    private static func startSuggestion(
        id: String, label: String, samples: [Double], lead: Int, current: [Int],
        set: @escaping (inout DayPlan, Int) -> Void
    ) -> Suggestion? {
        guard samples.count >= minSamples, !current.isEmpty else { return nil }
        let med = median(samples)
        let target = max(0, Int(((med - Double(lead)) / 5).rounded()) * 5)
        let setTo = Int(median(current.map(Double.init)).rounded())
        guard abs(target - setTo) >= 10 else { return nil }
        let isMorning = id == "morningStart"
        let what = isMorning ? "leave home" : "leave work"
        return Suggestion(
            id: id,
            title: "Start the \(label) commute at \(SuggestionClock.text(target))",
            detail: "You usually \(what) around \(SuggestionClock.text(Int(med.rounded()))) (\(samples.count) \(label)s). It starts at \(SuggestionClock.text(setTo)) now.",
            apply: { config in
                for i in config.week.indices where config.week[i].enabled { set(&config.week[i], target) }
            })
    }

    /// "Between 11 and 13 minutes on 9 of 10 evenings" style text.
    private static func spread(_ values: [Double], _ noun: String) -> String {
        let med = median(values)
        let near = values.filter { abs($0 - med) <= 1.5 }
        let lo = Int((near.min() ?? med).rounded()), hi = Int((near.max() ?? med).rounded())
        let range = lo == hi ? "\(lo) minutes" : "\(lo) to \(hi) minutes"
        return "You took \(range) on \(near.count) of your last \(values.count) \(noun)."
    }

    // MARK: - Event helpers

    /// A day's events, oldest first, with the day's calendar.
    private static func byDay(_ events: [TripEvent]) -> [[TripEvent]] {
        let cal = Calendar.current
        let groups = Dictionary(grouping: events) { cal.startOfDay(for: $0.date) }
        return groups.keys.sorted().map { groups[$0] ?? [] }
    }

    private static func isAfternoon(_ date: Date) -> Bool { Calendar.current.component(.hour, from: date) >= 12 }

    private static func minutesAfterMidnight(_ date: Date) -> Double {
        let c = Calendar.current.dateComponents([.hour, .minute], from: date)
        return Double((c.hour ?? 0) * 60 + (c.minute ?? 0))
    }

    private static func exits(_ day: [TripEvent], region: String, afternoon: Bool) -> [TripEvent] {
        day.filter { $0.region == region && !$0.entered && isAfternoon($0.date) == afternoon }
    }

    private static func firstExit(in day: [TripEvent], region: String, afternoon: Bool) -> Double? {
        exits(day, region: region, afternoon: afternoon).first.map { minutesAfterMidnight($0.date) }
    }

    private static func lastExit(in day: [TripEvent], region: String, afternoon: Bool) -> Double? {
        exits(day, region: region, afternoon: afternoon).last.map { minutesAfterMidnight($0.date) }
    }

    /// Minutes from the last exit of `from` to the next entry into `to`, if 1...maxMinutes.
    private static func gap(in day: [TripEvent], afternoon: Bool, from: String, to: String, maxMinutes: Double) -> Double? {
        guard let left = exits(day, region: from, afternoon: afternoon).last,
              let arrived = day.first(where: { $0.region == to && $0.entered && $0.date > left.date })
        else { return nil }
        let minutes = arrived.date.timeIntervalSince(left.date) / 60
        return (1...maxMinutes).contains(minutes) ? minutes : nil
    }

    // MARK: - Maths

    private static func median(_ values: [Double]) -> Double {
        let s = values.sorted()
        guard !s.isEmpty else { return 0 }
        return s.count % 2 == 1 ? s[s.count / 2] : (s[s.count / 2 - 1] + s[s.count / 2]) / 2
    }

    private static func haversineKm(_ a: CLLocationCoordinate2D, _ b: CLLocationCoordinate2D) -> Double {
        let r = 6371.0
        let dLat = (b.latitude - a.latitude) * .pi / 180
        let dLon = (b.longitude - a.longitude) * .pi / 180
        let h = sin(dLat / 2) * sin(dLat / 2)
            + cos(a.latitude * .pi / 180) * cos(b.latitude * .pi / 180) * sin(dLon / 2) * sin(dLon / 2)
        return 2 * r * asin(min(1, sqrt(h)))
    }
}

private enum SuggestionClock {
    static func text(_ minutes: Int) -> String { String(format: "%02d:%02d", max(0, minutes) / 60 % 24, max(0, minutes) % 60) }
}
