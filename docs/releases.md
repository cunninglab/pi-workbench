# Install and release Pi Workbench

## Update or roll back the terminal

Pi manages Freehand and Sidechat as one [Git package](https://docs.earendil.com/pi/latest/packages). Run `pi list` to check your source. Save side drafts and answers before changing versions. Finish any [repair](repair.md) before switching. Never downgrade with a pending repair.

**Before crossing the v0.2.0 format boundary**, follow the [backup and restore procedure](freehand-release.md#upgrade-and-rollback). Keep journals, sibling vaults and work files together. Switching a package pin alone cannot undo a migration.

For an unpinned install, update just this package.

```sh
pi update git:github.com/cunninglab/pi-workbench
```

For a pinned install, repeat `pi install` with the desired release tag or full commit. Use the same command with the previous compatible tag to roll back both extensions. Updating a pinned package keeps its selected ref.

```sh
pi install git:github.com/cunninglab/pi-workbench@v0.2.0
```

Open a fresh terminal. Check that the main model has only Bash and **Alt+/** opens Sidechat with **No tools**. Existing sessions keep their loaded code until closed or reloaded. A package entry alone does not prove that both extensions loaded.

To uninstall, run `pi remove git:github.com/cunninglab/pi-workbench`. This also removes Freehand's tool restriction from new sessions. Terminal changes leave the separate Hub service running.

## Move from local packages

1. Save side drafts and answers. Finish pending repairs. Pause new launches and reloads.
2. Back up the Pi agent directory's `settings.json` privately. Record the two local package paths and any old Freehand link.
3. Remove only the old Freehand and Sidechat entries from `packages` and any earlier direct entries in `extensions`. Move an old `extensions/she-pi-freehand/index.ts` link outside discovery. Keep the local releases for rollback and the Hub.
4. Run the [install command](../README.md#install). Check `pi list` for one Workbench source. Verify both extensions in a new terminal before resuming work.

If installation fails, remove any new Workbench entry and restore only the previous extension references. Preserve other settings, drafts, and journals. Never restore `@zenspc/pi-btw`.

## Publish a terminal release

The root `package.json` sets the terminal version and lists the two extension entry points. Keep the version in `package-lock.json` in sync. Run the checks below for each supported Pi SDK. Rehearse the Git package in a disposable Pi agent directory at the reviewed commit. Verify both extensions together before tagging the corresponding commit on `main` as `v<version>`. Never move an existing release tag.

## Build local artifacts for verification and the Hub

Use a private directory outside all source checkouts. Pi provides the SDK. Do not run `npm install` inside an artifact. The local artifacts run independently of Pi's Git checkout.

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

## Select the optional Hub

Use the `hub` and `sdk` paths returned for the same lock. The Hub uses the included Web client and Freehand factory. Terminal packages are optional. Headless sessions still have access to project instructions and skills.

For a foreground test, set `SHE_PI_PI_DIST` to the verified `sdk` and run `node` on the absolute `hub` file. Without a configured token the foreground process prints a private sign-in URL. Do not redirect that output to a shared log.

For a user service, compare the [unit template](../scripts/she-pi-hub.service) with the installed unit. Preserve local host, port, Node and proxy settings. Keep `SHE_PI_TOKEN` in the existing private `~/.config/she-pi/hub.env`. The template refuses to start without a token. Put the two verified absolute paths in `~/.config/pi-workbench/hub-release.env`:

```ini
PI_WORKBENCH_HUB=/absolute/store/pi-session-hub-0.1.0-<digest>/apps/session-hub/src/cli.ts
SHE_PI_PI_DIST=/absolute/versioned/pi-coding-agent/dist/index.js
```

Keep the service name `she-pi-hub.service`. Back up the old unit and environment files. Run `npm test` before touching the installed unit. Drain headless work before an authorized restart. Check the new PID, Web sign-in, an attached terminal, and a new headless session. Do not move or merge over the old checkout until neither Pi discovery nor the installed unit depends on it.

## Roll back the Hub

Verify the previous lock against its SDK. Restore the previous Hub release environment and restart only with approval. Repeat the service checks above. Leave the terminal Git package and unrelated settings in place.
