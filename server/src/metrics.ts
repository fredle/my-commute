// What the commute server reports to the admin dashboard (see analytics.ts and README "Analytics").
import type { MetricDef } from "./analytics.ts";

export const COMMUTE_METRICS: MetricDef[] = [
  { key: "devices_new", label: "New devices", kind: "counter", description: "Installs that saved their settings for the first time (PUT /v1/me)." },
  { key: "devices_active", label: "Active devices", kind: "active", description: "Distinct installs with an authenticated API request." },
  { key: "commutes_manual", label: "Commutes started in the app", kind: "counter", description: "Started by the button, a Shortcut or Siri." },
  { key: "commutes_scheduled", label: "Commutes started on schedule", kind: "counter", description: "Scheduled commutes the server started by push-to-start." },
  { key: "advice_requests", label: "AI advice requests", kind: "counter", description: "Calls to the AI one-liner about a new problem." },
  { key: "analyses", label: "AI setup analyses", kind: "counter", description: "POST /v1/setup/analyse requests that reached the analyst." },
  { key: "pushes_sent", label: "Pushes sent", kind: "counter", description: "APNs accepted the push." },
  { key: "pushes_failed", label: "Pushes failed", kind: "counter", description: "APNs refused it, the token was dead, or the send failed." },
  { key: "attest_ok", label: "App Attest successes", kind: "counter", description: "Installs that attested a key." },
  { key: "attest_failures", label: "App Attest failures", kind: "counter", description: "Attestations refused, and (in required mode) requests refused for a missing or bad App Attest proof." },
  { key: "devices_total", label: "Devices", kind: "gauge", description: "Installs with saved settings now." },
  { key: "commutes_running", label: "Running commutes", kind: "gauge" },
];
