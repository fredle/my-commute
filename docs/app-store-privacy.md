# App Store privacy answers and review notes

What to enter in App Store Connect so the labels match what the app does (2026-12-01). Re-check against the
code before each submission. Apple's rules referred to are from the App Review Guidelines as understood at the
time; read the current text before submitting.

## App Privacy ("nutrition labels")

Tracking: **No**. We do not link data with third-party data for advertising and do not share it with data brokers.

| Data type | Collected | Linked to the user | Purpose |
|---|---|---|---|
| **Location: Coarse Location** | Yes: home area rounded to about 100 m; nearby-station lookups rounded to about 1 km; "at work" is derived from location on the phone but only the true/false result is sent | Yes (install identifier) | App Functionality |
| **Identifiers: Device ID** | Yes: the random install secret (stored hashed) and the push tokens | Yes | App Functionality |
| **Usage Data: Product Interaction** | Optional: only if the AI setup assistant is used, a summary of commute times and stations is sent (not stored) | No (not stored; not linked to the identifier) | App Functionality |
| **Other Data** | Yes: schedule, stations, alert preferences, whether the phone is at work | Yes | App Functionality |

Notes: work location, exact home location, the geofence travel log and station stops are processed **on the device
only** and are not "collected" under Apple's definition. If we ever send precise coordinates, change Coarse to
**Precise Location** and update the policy first.

## Consent and disclosure (Guideline 5.1.1 and 5.1.2)

- Sharing personal data with a third-party AI needs clear disclosure and **explicit permission**. The setup
  assistant shows the exact payload and asks every time ("Send and analyse"). Nothing is sent before that.
- Declining must not stop the app working: the assistant is optional.
- The privacy policy (`docs/privacy-policy.md`) must name Anthropic and the purposes. Link it in App Store
  Connect and in the app (Settings → Privacy policy).
- Data minimisation: the summary has no coordinates, addresses, names or device identifiers.

## Review notes (paste into App Review Information)

> My Commute starts a Live Activity on the Lock Screen at the times the user chooses, with their trains and
> travel time, and ends it when they arrive. There is no account: the app generates a random identifier.
>
> **Location "Always"** is used only for geofences around the user's home, work and two stations, so the app is
> woken when they cross one and can move the commute on and end it. There is no continuous tracking and no
> background location mode. The location itself stays on the phone; only the resulting place (such as "at work")
> is sent. If the user declines Always, the app still works but the user stops each commute themselves.
>
> **Setup with AI analysis (optional)**: Settings → Learned from your commutes → Set up with AI analysis shows the
> exact data and asks permission before each send. Test accounts are not needed.
>
> To try it: set home and work, then choose Reading as the station you travel from and London Paddington as
> where you travel to; trains show a few minutes after a scheduled start. Use Start commute in the app to start
> one at any time.

## Before submitting

- [ ] Fill the placeholders in `privacy-policy.md` (contact email, hosting region, backup retention, Anthropic terms).
- [ ] Publish the policy and a support page; set `PrivacyPolicyURL` and `SupportURL` in `ios/project.yml`.
- [ ] Check the labels above against `server/README.md` "What's stored".
- [ ] `NSLocationAlwaysAndWhenInUseUsageDescription` (in `project.yml`) matches the review notes.
