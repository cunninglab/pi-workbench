# Distribute both terminal extensions as one Pi package

Freehand and Sidechat share a repository and a release tag. One pinned `pi install` command selects the same pair on every computer. Pi owns the checkout and records one source in `packages`. The root manifest explicitly lists both entry points so a new directory cannot silently add another extension.

Pi identifies a Git package by repository URL without the ref. We accept joint upgrades and rollbacks for the terminal. Users can disable Sidechat with `pi config`. Personal preferences stay outside this repository.

This replaces the original requirement for independent terminal rollbacks. We still build [local artifacts](../releases.md#build-local-artifacts-for-verification-and-the-hub) to test each extension separately and deploy the optional Hub independently.

Freehand alone confirms the main context. Sidechat asks for a fresh view through `she-pi.read-context.v1` and never reconstructs it from an archive. Hub and Web move together. The Hub includes a fixed Freehand factory for its own sessions. It does not load the terminal's extensions. The bridge protocol ships inside both artifacts that use it. Existing journal markers, paths, environment variables and event names survive the repository rename.

The Sidechat implementation and MIT license came from `cunninglab/harness-research@08a8b23133a16a8f48b4e9150584ebf323a8ab4b`, `bridge/theory/sidechat-wide/app`, matching the `769d8ec2796e` installation. This repository owns future changes and product tests. Research keeps its historical copies and experiments. Neither that repository nor the independent She agent is a runtime dependency.
