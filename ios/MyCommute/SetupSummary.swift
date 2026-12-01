import Foundation

/// A small, coordinate-free summary of your commutes. It is built on the phone, shown to
/// you, and sent to the server only after you approve it.
struct SetupSummary: Codable, Equatable {
    var version: Int
    var daysObserved: Int
    var current: Current
    var days: [Day]
    var stations: [StationRef]

    struct Current: Codable, Equatable {
        var travel: String
        var homeStation: String?
        var workStation: String?
        var changeStation: String?
        var walkMinutes: Int
        var changeMinutes: Int
        var enabledWeekdays: [Int]
        var morningStart: String?
        var eveningStart: String?
    }

    struct Day: Codable, Equatable {
        var date: String
        var weekday: Int
        var atWork: Bool
        var morning: Leg?
        var evening: Leg?
    }

    struct Leg: Codable, Equatable {
        var leftStart: String?
        var minutesToStation: Int?
        var stops: [Stop]
        var arrived: String?
    }

    struct Stop: Codable, Equatable { var id: String; var name: String; var minutes: Int }
    struct StationRef: Codable, Equatable { var id: String; var name: String; var role: String }
}

enum SetupSummaryBuilder {
    /// Nil when fewer than 5 distinct days have commute events.
    static func build(events: [TripEvent], stops: [StopEvent], config: CommuteConfig, now: Date = Date()) -> SetupSummary? {
        let cal = Calendar.current
        let byDay = Dictionary(grouping: events) { cal.startOfDay(for: $0.date) }
        guard let sixty = cal.date(byAdding: .day, value: -60, to: now) else { return nil }
        let observed = byDay.keys.filter { $0 >= sixty && $0 <= now }.count
        guard byDay.count >= 5 else { return nil }

        let homeId = config.homeStation?.id, workId = config.workStation?.id
        var days: [SetupSummary.Day] = []
        for day in byDay.keys.sorted().suffix(28) {
            let list = (byDay[day] ?? []).sorted { $0.date < $1.date }
            guard let noon = cal.date(bySettingHour: 12, minute: 0, second: 0, of: day),
                  let next = cal.date(byAdding: .day, value: 1, to: day) else { continue }
            let todays = stops.filter {
                $0.arrived >= day && $0.arrived < next && $0.stationId != homeId && $0.stationId != workId
            }
            func clock(_ d: Date?) -> String? {
                d.map { String(format: "%02d:%02d", cal.component(.hour, from: $0), cal.component(.minute, from: $0)) }
            }
            func minutes(_ a: Date, _ b: Date) -> Int? {
                let m = Int(b.timeIntervalSince(a) / 60)
                return (1...90).contains(m) ? m : nil
            }
            func leg(_ events: [TripEvent], leaving: String, station: String, arriving: String,
                     pick: ([TripEvent]) -> TripEvent?, from: Date, to: Date) -> SetupSummary.Leg? {
                let left = pick(events.filter { $0.region == leaving && !$0.entered })
                let start = left?.date ?? from
                let atStation = left.flatMap { l in
                    events.first { $0.region == station && $0.entered && $0.date > l.date && $0.date < to }
                }
                let arrived = events.first { $0.region == arriving && $0.entered && $0.date > start && $0.date < to }
                let legStops = todays.filter { $0.arrived >= start && $0.arrived < (arrived?.date ?? to) }.map { s in
                    SetupSummary.Stop(id: s.stationId, name: String(s.stationName.prefix(60)),
                                      minutes: min(120, max(0, Int(s.departed.timeIntervalSince(s.arrived) / 60))))
                }
                if left == nil, legStops.isEmpty, arrived == nil { return nil }
                return SetupSummary.Leg(
                    leftStart: clock(left?.date),
                    minutesToStation: left.flatMap { l in atStation.flatMap { minutes(l.date, $0.date) } },
                    stops: legStops, arrived: clock(arrived?.date))
            }
            let am = list.filter { $0.date < noon }, pm = list.filter { $0.date >= noon }
            let morning = leg(am, leaving: "home", station: "homeStation", arriving: "work",
                              pick: { $0.first }, from: day, to: noon)
            let evening = leg(pm, leaving: "work", station: "workStation", arriving: "home",
                              pick: { $0.last }, from: noon, to: next)
            days.append(.init(date: ServerConfig.isoDay(day), weekday: (cal.component(.weekday, from: day) + 5) % 7 + 1,
                              atWork: list.contains { $0.region == "work" && $0.entered },
                              morning: morning, evening: evening))
        }

        var refs: [SetupSummary.StationRef] = []
        func add(_ s: Station?, _ role: String) {
            if let s, !refs.contains(where: { $0.id == s.id }) { refs.append(.init(id: s.id, name: String(s.name.prefix(60)), role: role)) }
        }
        add(config.homeStation, "homeStation"); add(config.workStation, "workStation"); add(config.changeStation, "changeStation")
        var others = 0
        for s in stops.reversed() where others < 20 && !refs.contains(where: { $0.id == s.stationId }) {
            refs.append(.init(id: s.stationId, name: String(s.stationName.prefix(60)), role: "other"))
            others += 1
        }

        let enabled = config.week.filter(\.enabled)
        func common(_ values: [Int]) -> String? {
            Dictionary(grouping: values, by: { $0 }).max { $0.value.count < $1.value.count }
                .map { ServerConfig.clock($0.key) }
        }
        let current = SetupSummary.Current(
            travel: config.travelMode.rawValue,
            homeStation: config.homeStation?.name, workStation: config.workStation?.name,
            changeStation: config.changeStation?.name,
            walkMinutes: config.walkMinutes, changeMinutes: config.changeTime,
            enabledWeekdays: enabled.map(\.day).sorted(),
            morningStart: common(enabled.map(\.toWork)), eveningStart: common(enabled.map(\.toHome)))
        return SetupSummary(version: 1, daysObserved: observed, current: current,
                            days: days, stations: Array(refs.prefix(40)))
    }
}
