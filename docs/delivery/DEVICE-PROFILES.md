# Device profile intents

The Windows companion reports agy occupancy and the state of its own profile to the enrolled Hub every 30 seconds while device enrollment is approved. It uses HTTPS and the existing device bearer on `POST /device/v2/profiles/report`. The report carries `deviceId`, provider `agy`, a locally reviewed version or `unknown`, `processState` and `configState`. Process states are `idle`, `running` and `unknown`. Configuration states are `managed`, `drifted`, `uninitialized` and `unknown`. Other platforms report unknown states. A managed observation does not acknowledge application of a particular Hub revision.

## Preparing the Windows sidecar

The device operator creates `agy-profile-v1` inside the Windows app local data directory for Hespera (`%LOCALAPPDATA%\app.shiloh.desktop` in a standard install) and limits write access to the local operator and desktop account. The app accepts a fixed local drive and rejects reparse points and multiply linked files in the sidecar. The operator places `local-policy.json` in that directory after reviewing the installed agy version and the settings they want to allow on this device.

This is an example local policy. The version is illustrative and should be replaced with the installed version the operator reviewed.

```json
{
  "schema": 1,
  "version": "1.2.3",
  "profiles": [
    { "profileId": "quiet", "notifications": false },
    { "profileId": "standard", "notifications": true }
  ]
}
```

The attestation applies to a single exact version. When the installation changes, the operator reviews it again before updating the local policy. This release only writes the Hespera-owned sidecar. Its `notifications` setting controls whether the Hespera tray tooltip displays local agy occupancy. It never changes the official application's login or settings. The companion observes Windows process names through the system snapshot. An idle snapshot is a point-in-time observation. The companion does not launch, suspend or terminate processes or open official configuration and authentication stores.

## Applying an intent

Choose **Review editor settings / 查看编辑器设置** from the Hespera tray menu. The Hub may return a provider, exact version, profile ID and positive revision. The companion resolves the profile from the local policy and refuses a stale revision. The Windows confirmation names the profile, its revision and the proposed setting, with No selected by default. After choosing Yes, the companion checks the enrolled Hub, device and intent again and rechecks process and file state before applying. The periodic status exchange provides no execution entry point.

The writer prepares and flushes the replacement, preserves a first-write backup in the same directory, and atomically installs the sidecar. Because initial provisioning starts with no sidecar, the first backup records that absence as `{"before":null}`. Hespera writers use an exclusive local lock. Keep other writers out of the dedicated directory while reviewing or applying a profile. The writer then installs a receipt of the exact canonical bytes. If a crash interrupts the two atomic moves or the file changes outside Hespera, a receipt mismatch blocks subsequent application. The device has no automatic retry or repair for drift. A local operator can preserve the sidecar and receipt for inspection and reprovision the dedicated directory if needed. Keep the first-write backup with that archive.

The Hub cannot specify a filesystem path, a free-form setting value, or code. The report omits local paths, process identities, settings, file bytes and receipts. It uses the transport bearer solely for enrollment authentication.
