import Foundation

/// A better default commute suggested by the AI analysis. Nothing here changes settings
/// until the user chooses to apply it.
struct SetupProposal: Codable, Equatable {
    var summary: String
    var confidence: String
    var travel: String?
    var changeStation: Change?
    var removeChange: Bool
    var morningStart: String?
    var eveningStart: String?
    var walkMinutes: Int?
    var enabledWeekdays: [Int]?
    var reasons: [String]

    struct Change: Codable, Equatable { var id: String; var name: String; var minutes: Int }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        summary = try c.decodeIfPresent(String.self, forKey: .summary) ?? ""
        confidence = try c.decodeIfPresent(String.self, forKey: .confidence) ?? "low"
        travel = try c.decodeIfPresent(String.self, forKey: .travel)
        changeStation = try c.decodeIfPresent(Change.self, forKey: .changeStation)
        removeChange = try c.decodeIfPresent(Bool.self, forKey: .removeChange) ?? false
        morningStart = try c.decodeIfPresent(String.self, forKey: .morningStart)
        eveningStart = try c.decodeIfPresent(String.self, forKey: .eveningStart)
        walkMinutes = try c.decodeIfPresent(Int.self, forKey: .walkMinutes)
        enabledWeekdays = try c.decodeIfPresent([Int].self, forKey: .enabledWeekdays)
        reasons = try c.decodeIfPresent([String].self, forKey: .reasons) ?? []
    }

    /// "07:45" as minutes after midnight; nil if it isn't a valid time.
    private static func minutes(_ clock: String?) -> Int? {
        guard let clock else { return nil }
        let parts = clock.split(separator: ":")
        guard parts.count == 2, let h = Int(parts[0]), let m = Int(parts[1]),
              (0..<24).contains(h), (0..<60).contains(m) else { return nil }
        return h * 60 + m
    }

    private static func dayList(_ days: [Int]) -> String {
        let symbols = Calendar.current.weekdaySymbols
        return days.sorted().compactMap { (1...7).contains($0) ? String(symbols[$0 % 7].prefix(3)) : nil }.joined(separator: ", ")
    }

    func changes(from config: CommuteConfig) -> [String] {
        var lines: [String] = []
        if let mode = travel.flatMap(TravelMode.init(rawValue:)), mode != config.travelMode {
            lines.append("Get to the station by: \(mode.title) (now \(config.travelMode.title))")
        }
        if let change = changeStation, config.canChange, StationIndex.station(id: change.id) != nil,
           change.id != config.changeStation?.id || change.minutes != config.changeTime {
            lines.append("Change trains at: \(change.name), \(change.minutes) min (now \(config.changeStation?.name ?? "no change"))")
        } else if removeChange, config.changeStation != nil {
            lines.append("Change trains: none (now \(config.changeStation?.name ?? "none"))")
        }
        let weekday = config.week.first(where: \.enabled) ?? config.week.first
        if let m = Self.minutes(morningStart), m != weekday?.toWork {
            lines.append("Morning alert: \(ServerConfig.clock(m)) (now \(ServerConfig.clock(weekday?.toWork ?? 0)))")
        }
        if let m = Self.minutes(eveningStart), m != weekday?.toHome {
            lines.append("Evening alert: \(ServerConfig.clock(m)) (now \(ServerConfig.clock(weekday?.toHome ?? 0)))")
        }
        if let w = walkMinutes, w != config.walkMinutes {
            lines.append("Walk to the station: \(w) min (now \(config.walkMinutes))")
        }
        if let days = enabledWeekdays {
            let current = config.week.filter(\.enabled).map(\.day)
            if Set(days) != Set(current) {
                lines.append("Days: \(Self.dayList(days)) (now \(Self.dayList(current)))")
            }
        }
        return lines
    }

    func apply(to config: inout CommuteConfig) {
        if let mode = travel.flatMap(TravelMode.init(rawValue:)) { config.travelMode = mode }
        if let change = changeStation, config.canChange, let station = StationIndex.station(id: change.id) {
            config.changeStation = station
            config.changeTime = min(max(change.minutes, 0), 30)
        } else if removeChange {
            config.changeStation = nil
        }
        if let w = walkMinutes { config.walkMinutes = min(max(w, 0), 60) }
        let morning = Self.minutes(morningStart)
        let evening = Self.minutes(eveningStart)
        for i in config.week.indices {
            if let morning { config.week[i].toWork = morning }
            if let evening { config.week[i].toHome = evening }
            if let days = enabledWeekdays { config.week[i].enabled = days.contains(config.week[i].day) }
        }
    }
}
