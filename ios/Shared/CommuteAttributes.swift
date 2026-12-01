import ActivityKit
import Foundation

// Shared by the app and the Live Activity extension. The server builds these as JSON
// (server/src/types.ts), so field names and raw values must stay in step with it.

enum CommuteDirection: String, Codable, Hashable, CaseIterable, Sendable {
    case toWork
    case toHome

    var title: String {
        switch self {
        case .toWork: return "To work"
        case .toHome: return "Home"
        }
    }

    var symbol: String {
        switch self {
        case .toWork: return "briefcase.fill"
        case .toHome: return "house.fill"
        }
    }
}

/// How you get between home and the station near it.
enum TravelMode: String, Codable, Hashable, CaseIterable, Identifiable, Sendable {
    case drive
    case cycle
    case walk

    var id: String { rawValue }

    var title: String {
        switch self {
        case .drive: return "Drive"
        case .cycle: return "Cycle"
        case .walk: return "Walk"
        }
    }

    var symbol: String {
        switch self {
        case .drive: return "car.fill"
        case .cycle: return "bicycle"
        case .walk: return "figure.walk"
        }
    }

    /// "Driving", for the headline while you're on your way to the station.
    var progressive: String {
        switch self {
        case .drive: return "Driving"
        case .cycle: return "Cycling"
        case .walk: return "Walking"
        }
    }

    /// "drive" in "12 min drive".
    var noun: String {
        switch self {
        case .drive: return "drive"
        case .cycle: return "ride"
        case .walk: return "walk"
        }
    }
}

/// Where you are on the journey, worked out by the server from geofences the phone crosses.
enum CommuteStage: String, Codable, Hashable, Sendable {
    case beforeLeaving
    case driving
    case atStation
    case onTrain
    case arrived
}

struct CommuteAttributes: ActivityAttributes {
    /// The train you change onto at the change station.
    struct Onward: Codable, Hashable, Sendable {
        var time: Double
        var late: Int?
        var platform: String?
        var expectedPlatform: String?
        var destination: String

        var date: Date { Date(timeIntervalSince1970: time) }
    }

    struct Departure: Codable, Hashable, Sendable {
        /// Unix seconds, expected departure.
        var time: Double
        /// Unix seconds you reach the change station on this train, when the journey has one.
        var arrive: Double?
        /// The first train from the change station you can still catch after this one.
        var onward: Onward?
        /// Minutes late against the timetable, when known.
        var late: Int?
        var platform: String?
        /// Until `platform` is announced: the one this train has usually used on recent days.
        var expectedPlatform: String?
        var destination: String
        /// A later train reaches the end sooner (this one stops more). Only for journeys with no change.
        var slower: Bool?

        var date: Date { Date(timeIntervalSince1970: time) }

        /// Minutes on the train to the end of the journey (or to the change station), when known.
        var journeyMinutes: Int? {
            guard let arrive, arrive > time else { return nil }
            return Int(((arrive - time) / 60).rounded())
        }
    }

    struct ContentState: Codable, Hashable, Sendable {
        /// Things that are wrong, worst first, e.g. "🚆 07:32 cancelled: shortage of train crew".
        var problems: [String]
        /// The next trains you can still catch (at most three).
        var departures: [Departure]
        /// Minutes for the leg between home and the station, however you make it.
        var driveMinutes: Int?
        /// Nil from an older server, which only knew driving.
        var travel: TravelMode?
        var travelMode: TravelMode { travel ?? .drive }
        /// What to do and what you'll catch, e.g. "Leave now: 10 min walk, you'll make the 17:33 or 17:44."
        var plan: String?
        /// The plan says go now.
        var leaveNow: Bool?
        /// One line from the server's AI layer about a problem, when it has something useful to add.
        var advice: String?
        var stage: CommuteStage
        /// Unix seconds you reach the change station, if the journey has one.
        var changeAt: Double?
        /// Unix seconds.
        var updated: Double

        var updatedDate: Date { Date(timeIntervalSince1970: updated) }
        var hasProblems: Bool { !problems.isEmpty }

        var headline: String {
            switch stage {
            case .driving: return travelMode.progressive
            case .atStation: return hasProblems ? "Problem" : "At the station"
            case .onTrain: return "On the train"
            case .arrived: return "Arrived"
            case .beforeLeaving: return hasProblems ? "Problem" : (leaveNow == true ? "Leave now" : "All clear")
            }
        }
    }

    var commuteId: String
    var direction: CommuteDirection
    var fromName: String
    var toName: String
    /// Where you change trains, if you do.
    var viaName: String?

    /// "Hayes → Liverpool Street", or "… via Paddington" when the journey changes.
    var routeTitle: String {
        let base = "\(fromName) → \(toName)"
        guard let viaName else { return base }
        return "\(base) via \(viaName)"
    }
}
