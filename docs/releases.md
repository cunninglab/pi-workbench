# Build and switch local releases

Use a private directory outside all source checkouts. Pi provides the SDK. Do not run `npm install` inside an artifact. A package needs neither a Git checkout nor the research archive at runtime.

## Build a candidate

Use a committed revision on Linux with Git, tar, Python 3, Node and Chromium. Run the [SDK checks](freehand.md#upgrade-procedure) for each supported Pi version. This example uses an existing Pi 1.12.0 installation.

```sh
sdk="$HOME/.pi/agent/install/releases/1.12.0/node_modules/@earendil-works/pi-coding-agent/dist/index.js"
store="$HOME/.local/share/pi-workbench/releases"
npm ci --ignore-scripts
npm run check:pi -- "$sdk"
lock=$(node scripts/release.mjs build "$store" "$sdk")
printf '%s\n' "$lock"
node scripts/release.mjs verify "$lock" "$sdk"
```

`check:pi` stages the working tree in a temporary home. It checks types, runs `npm test`, and drives Pi and Hub with synthetic loopback requests. `build` packages the committed runtime files and refuses pending changes to those inputs. It neither installs nor activates them. It prints a lock path. Keep that path with your release record.

The lock identifies the source commit, Pi version and SDK entry hash, plus each package's version and SHA-256 digest. The SDK entry hash does not cover the entire SDK. Use a trusted, versioned Pi installation. Keep a trusted copy of the lock name. The hashes detect changes, not a malicious publisher. Read-only permissions protect against accidental writes, not the owner changing permissions.

`verify` checks file contents and permissions. It prints `packages` in Freehand, Sidechat order, plus the `hub` entry and `sdk` paths. Paths change when content changes. An unchanged package keeps its path across builds. If verification fails, do not overwrite a running package. Rebuild into an empty private store and investigate the mismatch.

## Rehearse before activation

Use the paths returned by verification. This check uses disposable homes and real Pi processes. It does not submit anything to a remote provider.

```sh
paths=$(mktemp)
node scripts/release.mjs verify "$lock" "$sdk" > "$paths"
python3 -E scripts/check-tui.py "$(dirname "$sdk")/bundle/cli.js" "$paths"
```

For an upgrade, add `--previous-sidechat /absolute/previous-package` to select the previous, candidate and previous versions with the same Freehand. Add `--previous-freehand /absolute/previous/index.ts` to test the Hub with an older terminal. Run the [recovery matrix](recovery.md) when the main runtime, journal or Pi version changes.

## Select terminal packages

1. Wait for release review and cutover approval. Save side drafts and answers. Finish any pending repair. Stop new launches and reloads while changing discovery.
2. Back up `settings.json` in the Pi agent directory and record any existing Freehand link target. Keep private backups outside the extension discovery directories.
3. Move the old `extensions/she-pi-freehand/index.ts` link out of discovery if present. Remove only the previous Sidechat path from `settings.json`'s `extensions`. Keep third-party packages, other extensions and unrelated settings intact.
4. Add the absolute paths from `packages` to the existing `packages` array, once each. Omit Sidechat for a terminal-only Freehand install. Use the directory paths, not their entry files. Do not install the Hub as a Pi extension.
5. Open a new Pi terminal. Check that the main model has only Bash. With Sidechat selected, press **Alt+/** and check for **Sidechat · No tools**. Old processes retain their old code until reloaded or closed.

A minimal Pi settings fragment looks like this. Substitute the exact verified paths.

```json
{
  "packages": [
    "/absolute/store/pi-freehand-0.1.0-<digest>",
    "/absolute/store/pi-sidechat-0.1.0-<digest>"
  ]
}
```

## Select the optional Hub

Use the `hub` and `sdk` paths returned for the same lock. The Hub uses the included Web client and Freehand factory. Terminal packages are optional. Headless sessions still have access to project instructions and skills.

For a foreground test, set `SHE_PI_PI_DIST` to the verified `sdk` and run `node` on the absolute `hub` file. Without a configured token the foreground process prints a private sign-in URL. Do not redirect that output to a shared log.

For a user service, compare the [unit template](../scripts/she-pi-hub.service) with the installed unit. Preserve local host, port, Node and proxy settings. Keep `SHE_PI_TOKEN` in the existing private `~/.config/she-pi/hub.env`. The template refuses to start without a token. Put the two verified absolute paths in `~/.config/pi-workbench/hub-release.env`:

```ini
PI_WORKBENCH_HUB=/absolute/store/pi-session-hub-0.1.0-<digest>/apps/session-hub/src/cli.ts
SHE_PI_PI_DIST=/absolute/versioned/pi-coding-agent/dist/index.js
```

Keep the service name `she-pi-hub.service`. Back up the old unit and environment files. Run `npm test` before touching the installed unit. Drain headless work before an authorized restart. Check the new PID, Web sign-in, an attached terminal, and a new headless session. Do not move or merge over the old checkout until neither Pi discovery nor the installed unit depends on it.

## Roll back one component

Verify the previous lock against its SDK first. Replace only the affected package path. For Sidechat, leave Freehand, Hub and third-party settings alone. Never restore the old `@zenspc/pi-btw` package. To roll back the Hub, restore its previous release environment and restart only with approval.

For a first-install reversal, remove the candidate entries and restore the recorded legacy link and Sidechat path. Preserve later settings edits, journals and working drafts. Never downgrade Freehand during an unresolved repair. Keep the old checkout available for this reversal until the previous release also has an independent recovery path.
