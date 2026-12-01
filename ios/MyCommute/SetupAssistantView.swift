import SwiftUI

/// "Set up with AI analysis": show exactly what would be sent, send it only on a tap,
/// then let the user review the proposal before anything changes.
struct SetupAssistantView: View {
    private enum Step {
        case review
        case analysing
        case failed(String)
        case proposal(SetupProposal)
        case applied
    }

    @Environment(\.dismiss) private var dismiss
    @State private var step: Step = .review
    @State private var summary: SetupSummary?
    @State private var built = false

    var body: some View {
        List {
            switch step {
            case .review: reviewRows
            case .analysing:
                Section {
                    HStack(spacing: 12) {
                        ProgressView()
                        Text("Analysing your commutes. This can take up to a minute.")
                    }
                    .accessibilityElement(children: .combine)
                }
            case .failed(let message):
                Section {
                    Text(message).foregroundStyle(.red)
                    Button("Try again") { Task { await send() } }
                    Button("Not now") { dismiss() }.foregroundStyle(.secondary)
                }
            case .proposal(let proposal): proposalRows(proposal)
            case .applied:
                Section {
                    Label("Your settings are updated.", systemImage: "checkmark.circle.fill")
                    Button("Done") { dismiss() }
                }
            }
        }
        .navigationTitle("AI analysis")
        .navigationBarTitleDisplayMode(.inline)
        .onAppear {
            guard !built else { return }
            built = true
            summary = SetupSummaryBuilder.build(
                events: Telemetry.shared.events, stops: StopLog.shared.stops, config: ConfigStore.shared.config
            )
        }
    }

    // MARK: Review what would be sent

    @ViewBuilder private var reviewRows: some View {
        if let summary {
            Section("Review what would be sent") {
                bullet("What it contains", "The times you left and arrived, how long it took to reach stations, the stations you stopped at, and your current settings.")
                bullet("What it leaves out", "No coordinates, no addresses, no name or device ID.")
                bullet("Where it goes", "Our server, which passes it to Claude, an AI model from Anthropic, to analyse it. It is not stored and is used only for this answer.")
                bullet("It's optional", "Nothing is sent unless you tap Send. You can use the app as it is.")
            }
            Section("The exact data") {
                DisclosureGroup("Show the data that would be sent") {
                    ScrollView(.horizontal) {
                        Text(Self.json(summary))
                            .font(.system(.caption, design: .monospaced))
                            .textSelection(.enabled)
                    }
                    .accessibilityLabel("The data that would be sent, as JSON")
                }
            }
            Section {
                Button("Send and analyse") { Task { await send() } }
                    .buttonStyle(.borderedProminent)
                    .frame(maxWidth: .infinity)
                    .listRowBackground(Color.clear)
                Button("Not now") { dismiss() }
                    .frame(maxWidth: .infinity)
                    .foregroundStyle(.secondary)
            }
        } else {
            Section {
                Text("Not enough yet: about a week of commutes is needed").font(.headline)
                Text("Keep \"Learn from my commutes\" on and come back later. Nothing has been sent.")
                    .font(.footnote).foregroundStyle(.secondary)
            }
        }
    }

    private func bullet(_ title: String, _ text: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title).font(.subheadline.bold())
            Text(text).font(.footnote).foregroundStyle(.secondary)
        }
        .accessibilityElement(children: .combine)
    }

    private static func json(_ summary: SetupSummary) -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        guard let data = try? encoder.encode(summary), let text = String(data: data, encoding: .utf8) else {
            return "The data could not be shown."
        }
        return text
    }

    // MARK: Analysing

    private func send() async {
        guard let summary else { return }
        step = .analysing
        do {
            step = .proposal(try await Backend.analyse(summary))
        } catch let failure as Backend.Failure {
            switch failure.status {
            case 429: step = .failed("You've reached today's limit, try again tomorrow")
            case 503: step = .failed("AI analysis isn't available right now")
            default: step = .failed("The analysis didn't work: \(failure.message)")
            }
        } catch {
            step = .failed("Couldn't reach the server: \(error.localizedDescription)")
        }
    }

    // MARK: Proposal

    @ViewBuilder private func proposalRows(_ proposal: SetupProposal) -> some View {
        let changes = proposal.changes(from: ConfigStore.shared.config)
        Section {
            Text(proposal.summary).font(.headline)
            Text("Confidence: \(proposal.confidence)").font(.caption).foregroundStyle(.secondary)
        } header: { Text("Suggested set-up") }
        if !proposal.reasons.isEmpty {
            Section("Why") {
                ForEach(Array(proposal.reasons.enumerated()), id: \.offset) { _, reason in Text(reason) }
            }
        }
        Section {
            if changes.isEmpty {
                Text("Nothing to change: your settings already match.")
            } else {
                ForEach(changes, id: \.self) { Text($0) }
            }
        } header: { Text("What would change") } footer: {
            Text("Nothing changes unless you tap Apply.")
        }
        Section {
            if !changes.isEmpty {
                Button("Apply these settings") {
                    var config = ConfigStore.shared.config
                    proposal.apply(to: &config)
                    ConfigStore.shared.config = config
                    step = .applied
                }
                .buttonStyle(.borderedProminent)
                .frame(maxWidth: .infinity)
                .listRowBackground(Color.clear)
            }
            Button("Keep my settings") { dismiss() }
                .frame(maxWidth: .infinity)
                .foregroundStyle(.secondary)
        }
    }
}
