# Privacy policy: My Commute

> **Draft for the owner to review before publishing.** It describes what the app and server do as of
> 2026-12-01. Items in [square brackets] need a fact only the owner has. Publish it at the
> `PrivacyPolicyURL` set in `ios/project.yml` (under `*.highbough.org`), and keep it in step with the code:
> see "Keeping this true" at the end.

**My Commute** is made by Highbough, a trading name of FBL Consulting Ltd ("we", "us"). You can contact us at
[contact email].

## The short version

- There are **no accounts**. We never ask for your name, email address or phone number.
- Your **work location, your travel log and the places you stop stay on your phone.**
- Our server gets only what it needs to run your Live Activity: your stations, your schedule, a home area about
  100 m across, and whether your phone is at work.
- An **optional** setup assistant can send a summary of your commutes to an AI model, but only after you have
  seen exactly what it contains and tapped Send.
- You can delete everything from **Settings → Delete my data**.
- No advertising, no analytics, no tracking, and we never sell data.

## What stays on your phone

- Your **work location** and your exact home location.
- A **travel log**: the times you cross the edges of the home, work and station areas you chose, and the
  times you stop at a railway station. This is used only to suggest better settings. It is kept for 90 days, is
  excluded from backups, and is deleted when you turn off "Learn from my commutes" or delete your data. A stop
  anywhere that isn't a railway station is discarded as soon as it is noticed and never stored.
- Your settings, and which suggestions you dismissed.

## What our server receives and stores

The app identifies your install with a random secret it makes itself. We store only a one-way hash of it, so we
can tell installs apart without knowing who you are. Under that we keep:

| What | Why |
|---|---|
| Time zone, your schedule, alert preferences, how you travel to the station | To start your Live Activity at the right time |
| Your home area, **rounded to about 100 m** | To work out drive, walk or cycle times |
| Your home, change and work **stations** | To look up trains |
| Live Activity tokens (a start token and an update token) | To send your Live Activity updates through Apple |
| Whether your phone is **at work**, and when that last changed | So the way home starts only when you are at the office |
| The stage of a running commute (for example "on the train") and the last information sent | To keep the Live Activity up to date |
| A public key your phone proved it holds (Apple App Attest) | To stop fake installs |

Finished commutes are deleted after 7 days. Everything else is kept until you delete it.

When you search for stations near you, the app sends a location **rounded to about 1 km**. The server uses it
to answer and does not store it.

## Location

My Commute asks for location "Always" so that iOS can wake the app when you cross the edge of home, work or a
station, with no continuous tracking. This moves your commute on (left home, at the station, on the train,
arrived) and ends it by itself. Your location itself does not leave your phone. What the server learns is which
place you have reached, such as "at work".

## Optional AI setup assistant

If you choose **Set up with AI analysis**, the app first shows you a summary and the exact data it would send. It
contains times of day, how long you took to reach stations, the railway stations you stopped at, and your
current settings. It contains **no coordinates, addresses, name or device identifier**. Nothing is sent until you
tap **Send and analyse**, and we ask you each time.

The summary goes to our server, which passes it to **Claude, an AI model from Anthropic**, to produce a suggested
setup. We do not store the summary or the answer. Anthropic processes it under its terms for commercial API use
[check Anthropic's current retention and training terms before publishing, and state them here]. You can use the
app fully without this feature.

If we switch on AI advice about disruption, the server may send the names of your stations, train times and
the wording of disruption notices to the same service to produce a one-line suggestion. It never includes
anything that identifies you.

## Who else handles data

- **Apple**: push notifications and Live Activities, Apple Maps travel times (the rounded home area), App Attest.
- **Cloudflare**: carries traffic to our server and may log requests for security.
- **[Google Cloud, London region]**: hosts the server.
- **Rail Data Marketplace (National Rail)** and **Transport for London**: we send station codes to get train
  times. They don't receive anything about you.
- **Anthropic**: only for the optional features above.

## Deleting your data and your rights

**Settings → Delete my data** removes your settings, running commutes, "at work" status and attestation key from our
server, and your settings, travel log and stored preferences from your phone. [Encrypted server backups may keep a
copy for up to N days before they are overwritten.] Under UK data protection law you can also ask us to show you,
correct or delete what we hold, or complain to the Information Commissioner's Office (ico.org.uk). We keep nothing
that would let us find you by name, so for requests we will ask you to send the request from the app's support
screen.

## Children

My Commute is not aimed at children and we don't knowingly collect their data.

## Changes

If this policy changes in a way that matters, the app will tell you before it starts using data differently.

## Keeping this true

This policy is only right while the code matches it. Before a release, check: `server/README.md` ("What's
stored"), `docs/app-store-privacy.md` (the App Store labels), the consent screen in `SetupAssistantView.swift`,
and the location strings in `ios/project.yml` and `OnboardingView.swift`.
