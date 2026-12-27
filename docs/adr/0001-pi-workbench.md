# Release Pi components independently from one repository

Freehand, Sidechat and Session Hub share a maintainer and need the same Pi compatibility checks. Sidechat must be replaceable without changing the terminal's Freehand or restarting the Hub. Pi identifies a Git package by repository URL without the ref. We therefore build separate local packages from one history and use Pi's native `packages` setting to select them.

Freehand alone confirms the main context. Sidechat asks for a fresh view through `she-pi.read-context.v1` and never reconstructs it from an archive. Hub and Web move together. The Hub includes a fixed Freehand factory for its own sessions. It does not load the terminal's extensions. The bridge protocol ships inside both artifacts that use it. Existing journal markers, paths, environment variables and event names survive the repository rename.

The Sidechat implementation and MIT license came from `cunninglab/harness-research@08a8b23133a16a8f48b4e9150584ebf323a8ab4b`, `bridge/theory/sidechat-wide/app`, matching the `769d8ec2796e` installation. This repository owns future changes and product tests. Research keeps its historical copies and experiments. Neither that repository nor the independent She agent is a runtime dependency.
