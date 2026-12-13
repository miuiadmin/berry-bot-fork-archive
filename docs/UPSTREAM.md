# Upstream, fork, and what we send back

This repository is **Berry Bot**: one repo holding the whole stack — hub, CLI, relay, shared
protocol, web client, and our own Android client. This document is the charter for how it relates to
upstream and how releases are cut.

## 1. Identity

| | |
|---|---|
| **Upstream (source of truth for the architecture)** | [`tiann/hapi`](https://github.com/tiann/hapi) |
| **This fork** | [`miuiadmin/berry-bot`](https://github.com/miuiadmin/berry-bot) |
| **Default branch** | `stack` |
| **Remote layout** | `origin` = this fork · `upstream` = `tiann/hapi` |
| **Client app name / id** | Berry-HAPI · `com.berry.hapi` |
| **Kotlin package (unchanged from upstream)** | `app.hapi.companion` |

`stack` is the long-lived integration branch. It is what our machines run (`hapi-hub`, runners, CLI)
and what our Android releases are built from. Feature work lands on `stack` directly or on short
`android/*`, `hub/*`, `web/*` branches that merge into it.

## 2. What is ours, and what is upstream's

| Area | Status |
|---|---|
| `hub/`, `cli/`, `shared/`, `relay/`, `deploy/`, `scripts/` | Upstream, with our patches on top. We sync these. |
| `web/`, `website/` | Upstream. Patched only where the fork must differ. |
| `android/` | **Ours.** The upstream Android client is gone from this branch; `android/` is the Berry-HAPI client (`com.berry.hapi`, Berry Design). Upstream's `run.hapi.companion` app is not built here and is not tracked. |
| `android-web/` | The fork-only WebView shell APK line, unchanged in purpose. |
| `ios/` | Upstream. |

The Android client's visual and interaction language is specified in
[`android/docs/BERRY_DESIGN_SPEC.md`](../android/docs/BERRY_DESIGN_SPEC.md). That document is the
design authority for anything we build in `android/`.

## 3. Syncing from upstream

```bash
git remote add upstream https://github.com/tiann/hapi.git   # once
git fetch upstream
git switch stack
git merge upstream/<branch>        # or: git rebase upstream/<branch>
```

Rules that keep this cheap:

1. **`android/` is never merged from upstream.** It is a full replacement, not a diff. When a sync
   would touch `android/`, take our side (`git checkout --ours android`) and re-apply anything
   upstream actually needs at the `shared/` protocol level by hand.
2. **Conflicts in `shared/` and `docs/api/client-contract/` are resolved in favour of upstream's
   wire contract**, then our client is fixed to match. The contract is the interface; our client is
   one implementation of it.
3. **Record the merge base.** A sync that has to be redone later is only cheap if the last synced
   upstream commit is written down — put it in the merge commit message (`sync: upstream @ <sha>`).
4. `.github/workflows/` follow the fork's needs, not upstream's. Upstream workflow edits are noise;
   take ours.

## 4. What we send back upstream

Selective, never wholesale.

**Send:** hub/CLI/server-side bug fixes, protocol and client-contract clarifications, web client
fixes, test-infrastructure repairs, and Android fixes that are genuinely about upstream's client
(kept as separate, self-contained PRs against `run.hapi.companion` where the code still exists
upstream).

**Do not send:** Berry Design (the visual language, `BerrySurfaceSpec`, the About/Settings/Pending
sheets we rebuilt), our app identity (`com.berry.hapi`, the Berry-HAPI release feed and signing
identity), our deployment specifics (hostnames, hub topology, machine fleet), and any Android code
that only exists because we replaced the client.

PRs go from a branch here to `tiann/hapi`, one topic per PR, with the fork's context stripped out
(no Berry-specific paths, no internal hostnames). A PR that only makes sense inside this fork is not
a PR — it stays in `stack`.

## 5. Releases

- **Android (Berry-HAPI).** Tagged `v<app-version>-v<stack-version>`, e.g.
  `v0.0.13-v29.270-stack`. Assets: `berry-hapi-android-<app-version>-v<stack-version>-<versionCode>.apk`
  and `checksums.sha256`. The trailing integer in the APK name **is** the Android `versionCode`, which
  is how the in-app updater decides "is this newer" without downloading anything
  (`android/core/data/.../update/UpdateReleaseNames.kt`). The app reads
  `GET /repos/miuiadmin/berry-bot/releases/latest`.
- **Hub / CLI.** Versions are upstream's `v<major>.<minor>.<patch>-stack`; built by
  `.github/workflows/build.yml` and rolled out with `deploy/scripts/swap-hub.sh`.

### Signing identity is permanent

Android releases are signed with the fork upload key:

```
certificate SHA-256  dc202da560c233bfe0338d877877feedd9a67dcca4152b33721c201978f57905
```

Every published APK since `0.0.6` carries it. Losing or rotating it means every installed Berry-HAPI
can no longer take an in-place upgrade — it becomes an uninstall/reinstall for users. CI reads it
from the `HAPI_UPLOAD_KEYSTORE_BASE64` / `HAPI_UPLOAD_KEYSTORE_PASSWORD` / `HAPI_UPLOAD_KEY_ALIAS`
secrets; the keystore itself is never committed.

## 6. Retired repositories

`miuiadmin/berry-hapi-android` — the standalone Android repository this project was developed in —
is **archived**. It is superseded by `android/` in this repo. Its release history stays published so
installs that predate the move can still finish an upgrade; no further work happens there.
