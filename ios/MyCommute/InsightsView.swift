import SwiftUI

/// Settings changes suggested from recorded geofence crossings. Recording stays on this phone.
struct InsightsSection: View {
    @ObservedObject private var telemetry = Telemetry.shared
    @ObservedObject private var store = ConfigStore.shared
    @State private var dismissed: Set<String> = Set(UserDefaults.standard.stringArray(forKey: Self.dismissedKey) ?? [])

    @State private var setupAvailable = false

    private static let dismissedKey = "dismissedSuggestions"

    private func token(_ s: Suggestion) -> String { "\(s.id)|\(s.title)" }

    private var suggestions: [Suggestion] {
        guard telemetry.isEnabled else { return [] }
        return CommuteInsights.suggestions(events: telemetry.events, config: store.config)
            .filter { !dismissed.contains(token($0)) }
    }

    private func dismiss(_ s: Suggestion) {
        dismissed.insert(token(s))
        UserDefaults.standard.set(Array(dismissed), forKey: Self.dismissedKey)
    }

    var body: some View {
        Section {
            Toggle("Learn from my commutes", isOn: $telemetry.isEnabled)

            if telemetry.isEnabled && suggestions.isEmpty {
                Text("Watching your commutes: \(CommuteInsights.daysObserved(telemetry.events)) days so far. Suggestions appear after about a week.")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }

            if telemetry.isEnabled && setupAvailable {
                NavigationLink("Set up with AI analysis") { SetupAssistantView() }
                Text("Sends a summary of your recorded commutes, only if you approve it.")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }

            ForEach(suggestions) { s in
                VStack(alignment: .leading, spacing: 6) {
                    Text(s.title).font(.headline)
                    Text(s.detail).font(.footnote).foregroundStyle(.secondary)
                    HStack {
                        Button("Use this") {
                            s.apply(&store.config)
                            dismiss(s)
                        }
                        .buttonStyle(.borderless)
                        .accessibilityLabel("Use this: \(s.title)")
                        Spacer()
                        Button("Not now") { dismiss(s) }
                            .buttonStyle(.borderless)
                            .foregroundStyle(.secondary)
                            .accessibilityLabel("Not now: \(s.title)")
                    }
                }
                .padding(.vertical, 2)
            }

            if !telemetry.events.isEmpty {
                Button("Delete recorded commute data", role: .destructive) { telemetry.clear() }
                    .buttonStyle(.borderless)
            }
        } header: {
            Text("Learned from your commutes")
                .task { setupAvailable = await Backend.setupAvailable() }
        } footer: {
            Text("Recorded only on this phone: the times you cross your home, work and station areas. Nothing is sent to our server. Turning this off deletes it.")
        }
    }
}
