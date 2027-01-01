# Pi Workbench

Read [STATUS.md](STATUS.md) first. The old `she-pi` checkout may still serve live sessions. Check the installed unit and extension paths before moving any checkout.

Run `npm test`. For package, SDK or deployment changes, follow the [release checks](docs/releases.md).

1. Keep `bash` as the only main model tool. Do not expose `pstack` or other orchestration tools. See [Issue 001](issues/001-ablation-pstack-tools.md). Sidechat has no tools.
2. Keep the Hub on loopback. External transport belongs outside this repository.
3. Keep `calltrace` redacting inline images by SHA-256. Never log credentials or auth headers.
4. Run `npm test` before touching `she-pi-hub.service`. Do not deploy, restart or push without user authorization.
5. Maintain the Pi extensions and local Session Hub here. Multi-topic Personal Agent work belongs in `../she`. Cross-project experiments belong in `../harness-research`.
6. Overwrite [STATUS.md](STATUS.md) at milestone boundaries. Keep it within 50 lines.
7. For Freehand online E2E, include GLM-5.3-Flash, DeepSeek-Flash, gpt-6.2-sol and gpt-6.3-astra. Report each family separately. See [Gate 2](docs/freehand.md#run-both-gates).
