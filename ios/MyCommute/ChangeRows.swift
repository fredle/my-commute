import SwiftUI

/// The optional change of train: pick the station and how long you need to get across it.
/// Shared by first-run setup and Settings.
struct ChangeRows: View {
    @Binding var config: CommuteConfig

    var body: some View {
        if config.canChange {
            NavigationLink {
                StationPicker(title: "Change at", near: nil, nationalRailOnly: true, station: $config.changeStation)
            } label: {
                LabeledContent("Change trains at", value: config.changeStation?.name ?? "No change")
            }
            if config.changeStation != nil {
                Stepper("Time to change: \(config.changeTime) min", value: $config.changeTime, in: 0...30)
                Button("Remove change", role: .destructive) { config.changeStation = nil }
            }
        }
    }
}
