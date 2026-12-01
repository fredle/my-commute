import ActivityKit
import SwiftUI
import WidgetKit

struct CommuteLiveActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: CommuteAttributes.self) { context in
            CommuteLockScreenView(attributes: context.attributes, state: context.state, stale: context.isStale)
                .padding(16)
                .activityBackgroundTint(Color.black.opacity(0.35))
        } dynamicIsland: { context in
            let state = context.state
            return DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    StatusIcon(state: state)
                }
                DynamicIslandExpandedRegion(.center) {
                    Text(context.attributes.routeTitle)
                        .font(.caption.weight(.semibold))
                        .lineLimit(1)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    CommuteDetails(direction: context.attributes.direction, state: state)
                }
            } compactLeading: {
                StatusIcon(state: state)
            } compactTrailing: {
                if let next = state.departures.first {
                    Text(next.date, style: .time).monospacedDigit().frame(maxWidth: 52)
                } else if let drive = state.driveMinutes {
                    Text("\(drive)m").monospacedDigit()
                } else {
                    Image(systemName: "checkmark")
                }
            } minimal: {
                StatusIcon(state: state)
            }
        }
    }
}

private struct StatusIcon: View {
    let state: CommuteAttributes.ContentState

    var body: some View {
        let symbol: String = {
            if state.hasProblems { return "exclamationmark.triangle.fill" }
            switch state.stage {
            case .driving: return state.travelMode.symbol
            default: return "tram.fill"
            }
        }()
        Image(systemName: symbol).foregroundStyle(state.hasProblems ? Color.orange : Color.accentColor)
    }
}

struct CommuteLockScreenView: View {
    let attributes: CommuteAttributes
    let state: CommuteAttributes.ContentState
    let stale: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text(attributes.routeTitle)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                Spacer()
                Group {
                    if stale {
                        Text("Not updating").foregroundStyle(.orange)
                    } else {
                        Text(state.updatedDate, style: .time).foregroundStyle(.secondary)
                    }
                }
                .font(.caption2)
            }
            CommuteDetails(direction: attributes.direction, state: state)
        }
    }
}

/// Problems first, then each leg in travel order: the drive then the trains in the
/// morning, the trains then the drive on the way home.
struct CommuteDetails: View {
    let direction: CommuteDirection
    let state: CommuteAttributes.ContentState

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Label(state.headline, systemImage: state.hasProblems ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
                .font(.headline)
                .foregroundStyle(state.hasProblems ? Color.orange : Color.green)
            if let plan = state.plan { Text(plan).font(.subheadline.weight(.semibold)).lineLimit(3) }
            ForEach(state.problems.prefix(3), id: \.self) { Text($0).font(.subheadline).lineLimit(2) }
            if let advice = state.advice {
                Label(advice, systemImage: "lightbulb.fill").font(.footnote).lineLimit(2)
            }
            HStack(spacing: 16) {
                if direction == .toWork {
                    drive
                    trains
                } else {
                    trains
                    drive
                }
            }
            .font(.subheadline.monospacedDigit())
        }
    }

    @ViewBuilder private var drive: some View {
        if let minutes = state.driveMinutes {
            Label("\(minutes) min", systemImage: state.travelMode.symbol)
        }
    }

    /// "Leaves in 12:03", counting down by itself, for the next train.
    @ViewBuilder private var countdown: some View {
        if let first = state.departures.first, first.date > Date() {
            (Text("Leaves in ") + Text(first.date, style: .timer))
                .font(.caption.monospacedDigit()).foregroundStyle(.secondary)
        }
    }

    @ViewBuilder private var trains: some View {
        VStack(alignment: .leading, spacing: 2) {
            trainRows
            countdown
        }
    }

    @ViewBuilder private var trainRows: some View {
        if state.departures.contains(where: { $0.onward != nil }) {
            // With a change, each row is a train and the one you'd change onto: 07:32 P3 → 08:12 P4.
            VStack(alignment: .leading, spacing: 2) {
                ForEach(state.departures.prefix(2), id: \.self) { d in
                    HStack(spacing: 6) {
                        Image(systemName: "tram.fill")
                        Text(d.date, style: .time)
                        PlatformLabel(platform: d.platform, expected: d.expectedPlatform)
                        if let onward = d.onward {
                            Image(systemName: "arrow.right").font(.caption2).foregroundStyle(.secondary)
                            Text(onward.date, style: .time)
                            PlatformLabel(platform: onward.platform, expected: onward.expectedPlatform)
                        }
                    }
                }
            }
        } else if !state.departures.isEmpty {
            HStack(spacing: 8) {
                Image(systemName: "tram.fill")
                ForEach(state.departures.prefix(3), id: \.self) { d in
                    HStack(spacing: 2) {
                        Text(d.date, style: .time)
                        PlatformLabel(platform: d.platform, expected: d.expectedPlatform)
                        if let m = d.journeyMinutes {
                            Text("\(m) min").font(.caption2).foregroundStyle(.secondary)
                        }
                        if d.slower == true {
                            Text("slower").font(.caption2).foregroundStyle(.orange)
                                .accessibilityLabel("Slower, stops more")
                        }
                    }
                }
            }
        }
    }
}

/// "P4" once the platform is announced; "P4?" in a lighter italic when it's only the
/// platform this train has usually used.
struct PlatformLabel: View {
    let platform: String?
    let expected: String?

    var body: some View {
        if let p = platform {
            Text("P\(p)").font(.caption2).foregroundStyle(.secondary)
        } else if let p = expected {
            Text("P\(p)?").font(.caption2).italic().foregroundStyle(.tertiary)
                .accessibilityLabel("Expected platform \(p)")
        }
    }
}
